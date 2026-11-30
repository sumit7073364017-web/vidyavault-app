import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import {
  isPasscodeConfigured,
  issueMediaTicket,
  issueSessionToken,
  requireAuth,
  setupInitialPasscode,
  verifyMediaTicket,
  verifyPasscode,
} from './server/auth.ts';
import { db } from './server/db.ts';
import type { BatchRow, FileRow, FolderRow } from './server/db.ts';
import {
  commitUploadedFileToTelegram,
  createPrivateStorageChannel,
  deleteTelegramMessage,
  disconnectTelegram,
  fetchMessagesBatchFromTelegram,
  getTelegramStatus,
  listTelegramDialogs,
  setTargetStorageChat,
  startTelegramLogin,
  streamTelegramMedia,
  uploadPartToTelegram,
  verifyTelegram2FA,
  verifyTelegramOtp,
} from './server/telegram.ts';

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception (kept server alive):', err);
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection (kept server alive):', reason);
});

const app = express();
const PORT = Number(process.env.PORT) || 3000;

// Raw binary parser ONLY for 512 KB chunked Telegram uploads (must be registered before express.json)
app.post(
  '/api/telegram/upload-part',
  requireAuth,
  express.raw({ type: 'application/octet-stream', limit: '2mb' }),
  async (req, res) => {
    try {
      const fileId = String(req.headers['x-file-id'] || '').trim();
      const partIndex = Number(req.headers['x-part-index']);
      const totalParts = Number(req.headers['x-total-parts']);
      const isBig = req.headers['x-is-big'] === '1';

      if (!/^\d{1,20}$/.test(fileId)) {
        res.status(400).json({ error: 'अमान्य fileId।' });
        return;
      }
      if (!Number.isInteger(partIndex) || partIndex < 0 || !Number.isInteger(totalParts) || totalParts < 1 || totalParts > 4500) {
        res.status(400).json({ error: 'अमान्य chunk इंडेक्स।' });
        return;
      }
      if (!Buffer.isBuffer(req.body) || req.body.length === 0 || req.body.length > 524288) {
        res.status(400).json({ error: 'फाइल भाग का आकार अमान्य है (अधिकतम 512 KB)।' });
        return;
      }

      await uploadPartToTelegram(fileId, partIndex, totalParts, isBig, req.body);
      res.json({ ok: true, partIndex });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Telegram पर फाइल भाग अपलोड करने में त्रुटि हुई।',
      });
    }
  },
);

app.use(express.json({ limit: '2mb' }));

// -------------------- Auth Routes --------------------

app.get('/api/auth/status', (_req, res) => {
  res.json(isPasscodeConfigured());
});

app.post('/api/auth/setup', (req, res) => {
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (passcode.length < 4 || passcode.length > 64) {
    res.status(400).json({ error: 'पासकोड कम से कम 4 और अधिकतम 64 अक्षरों का होना चाहिए।' });
    return;
  }
  const ok = setupInitialPasscode(passcode);
  if (!ok) {
    res.status(409).json({ error: 'पासकोड पहले से सेट है। कृपया लॉगिन करें।' });
    return;
  }
  const token = issueSessionToken();
  res.json({ token });
});

app.post('/api/auth/login', (req, res) => {
  const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
  if (!passcode) {
    res.status(400).json({ error: 'कृपया अपना पासकोड दर्ज करें।' });
    return;
  }
  if (!verifyPasscode(passcode)) {
    res.status(401).json({ error: 'गलत पासकोड। कृपया सही पासकोड डालें।' });
    return;
  }
  const token = issueSessionToken();
  res.json({ token });
});

// -------------------- Media Stream Route (Signed Single-File Ticket) --------------------

app.get('/api/media/stream/:id', async (req, res) => {
  const id = Number(req.params.id);
  const ticket = typeof req.query.ticket === 'string' ? req.query.ticket : '';
  if (!Number.isInteger(id) || id <= 0 || !verifyMediaTicket(ticket, id)) {
    res.status(401).json({ error: 'अमान्य या समाप्त मीडिया टिकट। कृपया पेज रीफ़्रेश करें।' });
    return;
  }
  const fileRow = db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
  if (!fileRow) {
    res.status(404).json({ error: 'फाइल नहीं मिली।' });
    return;
  }
  const forceDownload = req.query.download === '1';
  await streamTelegramMedia(req, res, fileRow, forceDownload);
});

// -------------------- Protected API Routes --------------------

app.use('/api', requireAuth);

app.get('/api/stats', (_req, res) => {
  const totals = db
    .prepare(
      `SELECT
        COUNT(*) AS totalFiles,
        COALESCE(SUM(size_bytes), 0) AS totalBytes,
        COALESCE(SUM(CASE WHEN file_type = 'video' THEN 1 ELSE 0 END), 0) AS videoCount,
        COALESCE(SUM(CASE WHEN file_type = 'pdf' THEN 1 ELSE 0 END), 0) AS pdfCount,
        COALESCE(SUM(CASE WHEN is_completed = 1 AND file_type = 'video' THEN 1 ELSE 0 END), 0) AS completedVideos
      FROM files`,
    )
    .get() as {
    totalFiles: number;
    totalBytes: number;
    videoCount: number;
    pdfCount: number;
    completedVideos: number;
  };

  const batchCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM batches').get() as { cnt: number };
  res.json({
    ...totals,
    batchCount: batchCountRow.cnt,
  });
});

// -------------------- Batches (PW-Style Courses) --------------------

app.get('/api/batches', (_req, res) => {
  const rows = db
    .prepare(
      `SELECT
        b.*,
        COUNT(f.id) AS file_count,
        COALESCE(SUM(CASE WHEN f.file_type = 'video' THEN 1 ELSE 0 END), 0) AS video_count,
        COALESCE(SUM(CASE WHEN f.file_type = 'pdf' THEN 1 ELSE 0 END), 0) AS pdf_count,
        COALESCE(SUM(f.size_bytes), 0) AS total_bytes
      FROM batches b
      LEFT JOIN files f ON f.batch_id = b.id
      GROUP BY b.id
      ORDER BY b.created_at DESC`,
    )
    .all();
  res.json(rows);
});

app.post('/api/batches', (req, res) => {
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  const subtitle = typeof req.body?.subtitle === 'string' ? req.body.subtitle.trim() : '';
  const coverKeyRaw = typeof req.body?.coverKey === 'string' ? req.body.coverKey : 'lecture';
  const coverKey = ['lecture', 'notes', 'archive'].includes(coverKeyRaw) ? coverKeyRaw : 'lecture';
  const telegramChatId = typeof req.body?.telegramChatId === 'string' ? req.body.telegramChatId.trim() : '';

  if (!title || title.length > 120) {
    res.status(400).json({ error: 'बैच का नाम 1 से 120 अक्षरों के बीच होना चाहिए।' });
    return;
  }

  const now = Date.now();
  const info = db
    .prepare(
      'INSERT INTO batches (title, subtitle, cover_key, telegram_chat_id, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    .run(title, subtitle.slice(0, 200), coverKey, telegramChatId.slice(0, 64), now);

  const created = db
    .prepare('SELECT * FROM batches WHERE id = ?')
    .get(Number(info.lastInsertRowid)) as unknown as BatchRow;
  res.status(201).json(created);
});

app.patch('/api/batches/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य बैच ID।' });
    return;
  }
  const existing = db.prepare('SELECT * FROM batches WHERE id = ?').get(id) as BatchRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'बैच नहीं मिला।' });
    return;
  }
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : existing.title;
  const subtitle = typeof req.body?.subtitle === 'string' ? req.body.subtitle.trim() : existing.subtitle;
  const coverKeyRaw = typeof req.body?.coverKey === 'string' ? req.body.coverKey : existing.cover_key;
  const coverKey = ['lecture', 'notes', 'archive'].includes(coverKeyRaw) ? coverKeyRaw : existing.cover_key;

  if (!title || title.length > 120) {
    res.status(400).json({ error: 'बैच का नाम अमान्य है।' });
    return;
  }

  db.prepare('UPDATE batches SET title = ?, subtitle = ?, cover_key = ? WHERE id = ?').run(
    title,
    subtitle.slice(0, 200),
    coverKey,
    id,
  );
  const updated = db.prepare('SELECT * FROM batches WHERE id = ?').get(id);
  res.json(updated);
});

app.delete('/api/batches/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य बैच ID।' });
    return;
  }
  db.prepare('DELETE FROM batches WHERE id = ?').run(id);
  res.json({ ok: true });
});

// -------------------- Folders (Nested Subjects / Chapters) --------------------

app.get('/api/folders', (req, res) => {
  const batchIdParam = req.query.batchId;
  let rows: FolderRow[];
  if (batchIdParam === 'null' || batchIdParam === 'general') {
    rows = db
      .prepare('SELECT * FROM folders WHERE batch_id IS NULL ORDER BY sort_order ASC, name ASC')
      .all() as unknown as FolderRow[];
  } else if (typeof batchIdParam === 'string' && batchIdParam.length > 0) {
    const batchId = Number(batchIdParam);
    if (!Number.isInteger(batchId) || batchId <= 0) {
      res.status(400).json({ error: 'अमान्य batchId।' });
      return;
    }
    rows = db
      .prepare('SELECT * FROM folders WHERE batch_id = ? ORDER BY sort_order ASC, name ASC')
      .all(batchId) as unknown as FolderRow[];
  } else {
    rows = db.prepare('SELECT * FROM folders ORDER BY sort_order ASC, name ASC').all() as unknown as FolderRow[];
  }
  res.json(rows);
});

app.post('/api/folders', (req, res) => {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const batchId = req.body?.batchId === null || req.body?.batchId === undefined ? null : Number(req.body.batchId);
  const parentId = req.body?.parentId === null || req.body?.parentId === undefined ? null : Number(req.body.parentId);

  if (!name || name.length > 100) {
    res.status(400).json({ error: 'फोल्डर का नाम 1 से 100 अक्षरों का होना चाहिए।' });
    return;
  }
  if (batchId !== null && (!Number.isInteger(batchId) || batchId <= 0)) {
    res.status(400).json({ error: 'अमान्य batchId।' });
    return;
  }
  if (parentId !== null && (!Number.isInteger(parentId) || parentId <= 0)) {
    res.status(400).json({ error: 'अमान्य parentId।' });
    return;
  }

  const now = Date.now();
  const info = db
    .prepare('INSERT INTO folders (batch_id, parent_id, name, created_at) VALUES (?, ?, ?, ?)')
    .run(batchId, parentId, name, now);

  const created = db.prepare('SELECT * FROM folders WHERE id = ?').get(Number(info.lastInsertRowid));
  res.status(201).json(created);
});

app.patch('/api/folders/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य folderId।' });
    return;
  }
  const existing = db.prepare('SELECT * FROM folders WHERE id = ?').get(id) as FolderRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'फोल्डर नहीं मिला।' });
    return;
  }
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : existing.name;
  if (!name || name.length > 100) {
    res.status(400).json({ error: 'फोल्डर का नाम अमान्य है।' });
    return;
  }
  const parentId =
    req.body?.parentId === undefined
      ? existing.parent_id
      : req.body.parentId === null
        ? null
        : Number(req.body.parentId);

  if (parentId === id) {
    res.status(400).json({ error: 'फोल्डर को उसी के अंदर नहीं रखा जा सकता।' });
    return;
  }

  db.prepare('UPDATE folders SET name = ?, parent_id = ? WHERE id = ?').run(name, parentId, id);
  const updated = db.prepare('SELECT * FROM folders WHERE id = ?').get(id);
  res.json(updated);
});

app.delete('/api/folders/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य folderId।' });
    return;
  }
  db.prepare('DELETE FROM folders WHERE id = ?').run(id);
  res.json({ ok: true });
});

// -------------------- Files (Paginated 500 GB+ Scale Queries) --------------------

app.get('/api/files', (req, res) => {
  const whereClauses: string[] = [];
  const params: (string | number | null)[] = [];

  if (typeof req.query.batchId === 'string' && req.query.batchId.length > 0) {
    if (req.query.batchId === 'null' || req.query.batchId === 'general') {
      whereClauses.push('batch_id IS NULL');
    } else {
      const bId = Number(req.query.batchId);
      if (Number.isInteger(bId) && bId > 0) {
        whereClauses.push('batch_id = ?');
        params.push(bId);
      }
    }
  }

  if (typeof req.query.folderId === 'string' && req.query.folderId.length > 0) {
    if (req.query.folderId === 'root' || req.query.folderId === 'null') {
      whereClauses.push('folder_id IS NULL');
    } else if (req.query.folderId !== 'all') {
      const fId = Number(req.query.folderId);
      if (Number.isInteger(fId) && fId > 0) {
        whereClauses.push('folder_id = ?');
        params.push(fId);
      }
    }
  }

  if (typeof req.query.type === 'string' && ['video', 'pdf', 'audio', 'document'].includes(req.query.type)) {
    whereClauses.push('file_type = ?');
    params.push(req.query.type);
  }

  if (req.query.starred === '1') {
    whereClauses.push('is_starred = 1');
  }

  if (typeof req.query.search === 'string' && req.query.search.trim().length > 0) {
    const term = `%${req.query.search.trim()}%`;
    whereClauses.push('(title LIKE ? OR original_name LIKE ? OR notes LIKE ?)');
    params.push(term, term, term);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const sortMap: Record<string, string> = {
    newest: 'created_at DESC, id DESC',
    oldest: 'created_at ASC, id ASC',
    name: 'title COLLATE NOCASE ASC',
    size_desc: 'size_bytes DESC',
  };
  const sortParam = typeof req.query.sort === 'string' ? req.query.sort : 'newest';
  const orderBy = sortMap[sortParam] || sortMap.newest;

  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 40));
  const offset = (page - 1) * limit;

  const countRow = db
    .prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS bytes FROM files ${whereSql}`)
    .get(...params) as { cnt: number; bytes: number };

  const items = db
    .prepare(`SELECT * FROM files ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as unknown as FileRow[];

  res.json({
    items,
    total: countRow.cnt,
    totalBytes: countRow.bytes,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(countRow.cnt / limit)),
  });
});

app.patch('/api/files/:id', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य fileId।' });
    return;
  }
  const existing = db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
  if (!existing) {
    res.status(404).json({ error: 'फाइल नहीं मिली।' });
    return;
  }

  const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 180) : existing.title;
  const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 5000) : existing.notes;
  const batchId =
    req.body?.batchId === undefined
      ? existing.batch_id
      : req.body.batchId === null
        ? null
        : Number(req.body.batchId);
  const folderId =
    req.body?.folderId === undefined
      ? existing.folder_id
      : req.body.folderId === null
        ? null
        : Number(req.body.folderId);
  const watchedSec =
    typeof req.body?.watchedSec === 'number' && req.body.watchedSec >= 0
      ? Math.round(req.body.watchedSec)
      : existing.watched_sec;
  const isCompleted =
    typeof req.body?.isCompleted === 'boolean' ? (req.body.isCompleted ? 1 : 0) : existing.is_completed;
  const isStarred =
    typeof req.body?.isStarred === 'boolean' ? (req.body.isStarred ? 1 : 0) : existing.is_starred;

  db.prepare(
    `UPDATE files
     SET title = ?, notes = ?, batch_id = ?, folder_id = ?, watched_sec = ?, is_completed = ?, is_starred = ?
     WHERE id = ?`,
  ).run(title || existing.title, notes, batchId, folderId, watchedSec, isCompleted, isStarred, id);

  const updated = db.prepare('SELECT * FROM files WHERE id = ?').get(id);
  res.json(updated);
});

app.post('/api/files/bulk-move', (req, res) => {
  const fileIds: unknown[] = Array.isArray(req.body?.fileIds) ? req.body.fileIds : [];
  const validIds = fileIds.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  if (validIds.length === 0) {
    res.status(400).json({ error: 'कोई फाइल चुनी नहीं गई।' });
    return;
  }
  const batchId = req.body?.batchId === null || req.body?.batchId === undefined ? null : Number(req.body.batchId);
  const folderId = req.body?.folderId === null || req.body?.folderId === undefined ? null : Number(req.body.folderId);

  const updateStmt = db.prepare('UPDATE files SET batch_id = ?, folder_id = ? WHERE id = ?');
  db.exec('BEGIN');
  try {
    for (const fid of validIds) {
      updateStmt.run(batchId, folderId, fid);
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  res.json({ ok: true, moved: validIds.length });
});

app.post('/api/files/bulk-delete', async (req, res) => {
  const fileIds: unknown[] = Array.isArray(req.body?.fileIds) ? req.body.fileIds : [];
  const validIds = fileIds.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200);
  const alsoDeleteTelegram = req.body?.alsoDeleteTelegram === true;

  if (validIds.length === 0) {
    res.status(400).json({ error: 'कोई फाइल चुनी नहीं गई।' });
    return;
  }

  const selectStmt = db.prepare('SELECT * FROM files WHERE id = ?');
  const deleteStmt = db.prepare('DELETE FROM files WHERE id = ?');

  for (const fid of validIds) {
    const row = selectStmt.get(fid) as FileRow | undefined;
    if (row) {
      if (alsoDeleteTelegram) {
        await deleteTelegramMessage(row.telegram_chat_id, row.telegram_message_id);
      }
      deleteStmt.run(fid);
    }
  }
  res.json({ ok: true, deleted: validIds.length });
});

app.delete('/api/files/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य fileId।' });
    return;
  }
  const row = db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
  if (!row) {
    res.status(404).json({ error: 'फाइल नहीं मिली।' });
    return;
  }
  if (req.query.telegram === '1') {
    await deleteTelegramMessage(row.telegram_chat_id, row.telegram_message_id);
  }
  db.prepare('DELETE FROM files WHERE id = ?').run(id);
  res.json({ ok: true });
});

app.post('/api/files/:id/media-ticket', (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) {
    res.status(400).json({ error: 'अमान्य fileId।' });
    return;
  }
  const row = db.prepare('SELECT id FROM files WHERE id = ?').get(id);
  if (!row) {
    res.status(404).json({ error: 'फाइल नहीं मिली।' });
    return;
  }
  const ticket = issueMediaTicket(id);
  res.json({ ticket });
});

// -------------------- Telegram Auth, Upload & Sync Routes --------------------

app.get('/api/telegram/status', async (_req, res) => {
  const status = await getTelegramStatus();
  res.json(status);
});

app.post('/api/telegram/send-code', async (req, res) => {
  try {
    const apiId = Number(req.body?.apiId);
    const apiHash = typeof req.body?.apiHash === 'string' ? req.body.apiHash.trim() : '';
    const phoneNumber = typeof req.body?.phoneNumber === 'string' ? req.body.phoneNumber.trim() : '';

    if (!Number.isInteger(apiId) || apiId <= 0) {
      res.status(400).json({ error: 'सही Telegram API ID (संख्या) दर्ज करें।' });
      return;
    }
    if (!/^[a-fA-F0-9]{16,64}$/.test(apiHash)) {
      res.status(400).json({ error: 'सही Telegram API Hash दर्ज करें।' });
      return;
    }
    if (!/^\+?[0-9]{7,18}$/.test(phoneNumber.replace(/\s+/g, ''))) {
      res.status(400).json({ error: 'देश कोड के साथ फ़ोन नंबर लिखें (जैसे +9198XXXXXXXX)।' });
      return;
    }

    const result = await startTelegramLogin(apiId, apiHash, phoneNumber.replace(/\s+/g, ''));
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'OTP भेजने में समस्या आई। कृपया API ID, Hash और फ़ोन नंबर जाँचें।',
    });
  }
});

app.post('/api/telegram/verify-code', async (req, res) => {
  try {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      res.status(400).json({ error: 'कृपया Telegram पर आया OTP कोड दर्ज करें।' });
      return;
    }
    const result = await verifyTelegramOtp(code);
    res.json(result);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : 'OTP सत्यापित करने में त्रुटि हुई।',
    });
  }
});

app.post('/api/telegram/verify-2fa', async (req, res) => {
  try {
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password) {
      res.status(400).json({ error: 'कृपया अपना Telegram 2FA पासवर्ड दर्ज करें।' });
      return;
    }
    const user = await verifyTelegram2FA(password);
    res.json({ connected: true, user });
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : '2FA पासवर्ड गलत है।',
    });
  }
});

app.post('/api/telegram/disconnect', async (_req, res) => {
  await disconnectTelegram();
  res.json({ ok: true });
});

app.get('/api/telegram/chats', async (_req, res) => {
  try {
    const chats = await listTelegramDialogs();
    res.json({ chats });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'चैनल सूची लाने में त्रुटि हुई।' });
  }
});

app.post('/api/telegram/target-chat', (req, res) => {
  const chatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
  const chatTitle = typeof req.body?.chatTitle === 'string' ? req.body.chatTitle.trim() : '';
  if (!chatId) {
    res.status(400).json({ error: 'कृपया एक चैनल या Saved Messages चुनें।' });
    return;
  }
  setTargetStorageChat(chatId, chatTitle || chatId);
  res.json({ ok: true, chatId, chatTitle: chatTitle || chatId });
});

app.post('/api/telegram/create-channel', async (req, res) => {
  try {
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
    const about = typeof req.body?.about === 'string' ? req.body.about.trim() : '';
    if (!title || title.length > 100) {
      res.status(400).json({ error: 'चैनल का नाम 1 से 100 अक्षरों का होना चाहिए।' });
      return;
    }
    const channel = await createPrivateStorageChannel(title, about);
    res.status(201).json({ channel });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'प्राइवेट चैनल बनाने में त्रुटि हुई।' });
  }
});

app.post('/api/telegram/commit-upload', async (req, res) => {
  try {
    const fileId = typeof req.body?.fileId === 'string' ? req.body.fileId.trim() : '';
    const totalParts = Number(req.body?.totalParts);
    const isBig = Boolean(req.body?.isBig);
    const fileName = typeof req.body?.fileName === 'string' ? req.body.fileName.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim() : fileName;
    const mimeType = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim() : 'application/octet-stream';
    const fileSize = Number(req.body?.fileSize) || 0;
    const durationSec = Number(req.body?.durationSec) || 0;
    const targetChatId = typeof req.body?.targetChatId === 'string' ? req.body.targetChatId.trim() : undefined;
    const batchId = req.body?.batchId === null || req.body?.batchId === undefined ? null : Number(req.body.batchId);
    const folderId = req.body?.folderId === null || req.body?.folderId === undefined ? null : Number(req.body.folderId);
    const notes = typeof req.body?.notes === 'string' ? req.body.notes.slice(0, 5000) : '';

    if (!/^\d{1,20}$/.test(fileId) || !fileName || !Number.isInteger(totalParts) || totalParts < 1) {
      res.status(400).json({ error: 'अपलोड डेटा अधूरा है।' });
      return;
    }

    const { telegramChatId, telegramMessageId } = await commitUploadedFileToTelegram({
      fileId,
      totalParts,
      isBig,
      fileName,
      title,
      mimeType,
      durationSec,
      targetChatId,
    });

    const lowerName = fileName.toLowerCase();
    const fileType: 'video' | 'pdf' | 'audio' | 'document' =
      mimeType.startsWith('video/') || /\.(mp4|mkv|webm|mov|avi|m4v)$/.test(lowerName)
        ? 'video'
        : mimeType === 'application/pdf' || lowerName.endsWith('.pdf')
          ? 'pdf'
          : mimeType.startsWith('audio/') || /\.(mp3|m4a|aac|ogg|wav)$/.test(lowerName)
            ? 'audio'
            : 'document';

    const now = Date.now();
    const info = db
      .prepare(
        `INSERT INTO files (
          batch_id, folder_id, title, original_name, file_type, mime_type,
          size_bytes, duration_sec, telegram_chat_id, telegram_message_id, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        batchId,
        folderId,
        title.slice(0, 180),
        fileName.slice(0, 220),
        fileType,
        mimeType,
        fileSize,
        Math.round(durationSec),
        telegramChatId,
        telegramMessageId,
        notes,
        now,
      );

    const saved = db.prepare('SELECT * FROM files WHERE id = ?').get(Number(info.lastInsertRowid));
    res.status(201).json(saved);
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Telegram चैनल में फाइल सहेजने में त्रुटि हुई।',
    });
  }
});

app.post('/api/telegram/sync', async (req, res) => {
  try {
    const chatId = typeof req.body?.chatId === 'string' ? req.body.chatId.trim() : '';
    const batchId = req.body?.batchId === null || req.body?.batchId === undefined ? null : Number(req.body.batchId);
    const folderId = req.body?.folderId === null || req.body?.folderId === undefined ? null : Number(req.body.folderId);
    const offsetId = Number(req.body?.offsetId) || 0;
    const limit = Math.min(100, Math.max(10, Number(req.body?.limit) || 100));

    if (!chatId) {
      res.status(400).json({ error: 'सिंक करने के लिए चैनल चुनें।' });
      return;
    }

    const { items, nextOffsetId, hasMore } = await fetchMessagesBatchFromTelegram(chatId, offsetId, limit);

    const insertStmt = db.prepare(
      `INSERT OR IGNORE INTO files (
        batch_id, folder_id, title, original_name, file_type, mime_type,
        size_bytes, duration_sec, telegram_chat_id, telegram_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    let importedCount = 0;
    let skippedCount = 0;

    db.exec('BEGIN');
    try {
      for (const item of items) {
        const result = insertStmt.run(
          batchId,
          folderId,
          item.title,
          item.originalName,
          item.fileType,
          item.mimeType,
          item.sizeBytes,
          item.durationSec,
          item.telegramChatId,
          item.telegramMessageId,
          item.createdAt,
        );
        if (result.changes > 0) {
          importedCount++;
        } else {
          skippedCount++;
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }

    res.json({ importedCount, skippedCount, scannedCount: items.length, nextOffsetId, hasMore });
  } catch (err) {
    res.status(502).json({
      error: err instanceof Error ? err.message : 'Telegram चैनल सिंक करने में समस्या आई।',
    });
  }
});

// -------------------- Vite / Static SPA Serving --------------------

async function startServer() {
  const distDir = path.resolve(process.cwd(), 'dist');
  const isDevLifecycle = process.env.npm_lifecycle_event === 'dev';
  const isProd =
    process.env.NODE_ENV === 'production' ||
    Boolean(process.env.K_SERVICE) ||
    (!isDevLifecycle && fs.existsSync(path.join(distDir, 'index.html')));

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`VidyaVault server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer();
