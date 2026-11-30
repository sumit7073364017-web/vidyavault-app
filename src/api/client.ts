import type {
  Batch,
  FileItem,
  Folder,
  TelegramDialog,
  TelegramStatus,
  VaultStats,
} from '../types.ts';

let memoryToken: string | null = null;
let onUnauthorizedCallback: (() => void) | null = null;

export function setAuthToken(token: string | null): void {
  memoryToken = token;
}

export function getAuthToken(): string | null {
  return memoryToken;
}

export function setUnauthorizedHandler(cb: () => void): void {
  onUnauthorizedCallback = cb;
}

async function requestJson<T>(url: string, options: RequestInit = {}): Promise<T> {
  const headers = new Headers(options.headers || {});
  if (memoryToken) {
    headers.set('Authorization', `Bearer ${memoryToken}`);
  }
  if (options.body && !(options.body instanceof ArrayBuffer) && !(options.body instanceof Blob)) {
    if (!headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
  }

  const res = await fetch(url, { ...options, headers });
  if (res.status === 401 && url !== '/api/auth/login' && url !== '/api/auth/setup') {
    memoryToken = null;
    if (onUnauthorizedCallback) onUnauthorizedCallback();
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(typeof data?.error === 'string' ? data.error : 'सर्वर से अनुरोध पूरा नहीं हो सका।');
  }
  return data as T;
}

export const api = {
  getAuthStatus: () => requestJson<{ configured: boolean; envLocked: boolean }>('/api/auth/status'),
  setupPasscode: (passcode: string) =>
    requestJson<{ token: string }>('/api/auth/setup', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),
  login: (passcode: string) =>
    requestJson<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ passcode }),
    }),

  getStats: () => requestJson<VaultStats>('/api/stats'),

  listBatches: () => requestJson<Batch[]>('/api/batches'),
  createBatch: (payload: {
    title: string;
    subtitle: string;
    coverKey: 'lecture' | 'notes' | 'archive';
    telegramChatId?: string;
  }) =>
    requestJson<Batch>('/api/batches', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateBatch: (id: number, payload: { title?: string; subtitle?: string; coverKey?: string }) =>
    requestJson<Batch>(`/api/batches/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteBatch: (id: number) =>
    requestJson<{ ok: boolean }>(`/api/batches/${id}`, {
      method: 'DELETE',
    }),

  listFolders: (batchId: number | 'general' | null) => {
    const query = batchId === 'general' ? '?batchId=general' : batchId !== null ? `?batchId=${batchId}` : '';
    return requestJson<Folder[]>(`/api/folders${query}`);
  },
  createFolder: (payload: { name: string; batchId: number | null; parentId: number | null }) =>
    requestJson<Folder>('/api/folders', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  updateFolder: (id: number, payload: { name?: string; parentId?: number | null }) =>
    requestJson<Folder>(`/api/folders/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),
  deleteFolder: (id: number) =>
    requestJson<{ ok: boolean }>(`/api/folders/${id}`, {
      method: 'DELETE',
    }),

  listFiles: (params: {
    batchId?: number | 'general' | null;
    folderId?: number | 'root' | 'all';
    type?: string;
    starred?: boolean;
    search?: string;
    sort?: string;
    page?: number;
    limit?: number;
  }) => {
    const sp = new URLSearchParams();
    if (params.batchId === 'general') sp.set('batchId', 'general');
    else if (typeof params.batchId === 'number') sp.set('batchId', String(params.batchId));
    if (params.folderId !== undefined) sp.set('folderId', String(params.folderId));
    if (params.type && params.type !== 'all') sp.set('type', params.type);
    if (params.starred) sp.set('starred', '1');
    if (params.search) sp.set('search', params.search);
    if (params.sort) sp.set('sort', params.sort);
    if (params.page) sp.set('page', String(params.page));
    if (params.limit) sp.set('limit', String(params.limit));
    return requestJson<{
      items: FileItem[];
      total: number;
      totalBytes: number;
      page: number;
      limit: number;
      totalPages: number;
    }>(`/api/files?${sp.toString()}`);
  },

  updateFile: (
    id: number,
    payload: {
      title?: string;
      notes?: string;
      batchId?: number | null;
      folderId?: number | null;
      watchedSec?: number;
      isCompleted?: boolean;
      isStarred?: boolean;
    },
  ) =>
    requestJson<FileItem>(`/api/files/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  bulkMoveFiles: (fileIds: number[], batchId: number | null, folderId: number | null) =>
    requestJson<{ ok: boolean; moved: number }>('/api/files/bulk-move', {
      method: 'POST',
      body: JSON.stringify({ fileIds, batchId, folderId }),
    }),

  bulkDeleteFiles: (fileIds: number[], alsoDeleteTelegram: boolean) =>
    requestJson<{ ok: boolean; deleted: number }>('/api/files/bulk-delete', {
      method: 'POST',
      body: JSON.stringify({ fileIds, alsoDeleteTelegram }),
    }),

  deleteFile: (id: number, alsoDeleteTelegram: boolean) =>
    requestJson<{ ok: boolean }>(`/api/files/${id}?telegram=${alsoDeleteTelegram ? '1' : '0'}`, {
      method: 'DELETE',
    }),

  getMediaTicket: (id: number) =>
    requestJson<{ ticket: string }>(`/api/files/${id}/media-ticket`, {
      method: 'POST',
    }),

  getTelegramStatus: () => requestJson<TelegramStatus>('/api/telegram/status'),
  sendTelegramCode: (apiId: number, apiHash: string, phoneNumber: string) =>
    requestJson<{ phoneCodeHash: string; isCodeViaApp: boolean }>('/api/telegram/send-code', {
      method: 'POST',
      body: JSON.stringify({ apiId, apiHash, phoneNumber }),
    }),
  verifyTelegramCode: (code: string) =>
    requestJson<{ needs2FA: boolean; user?: TelegramStatus['user'] }>('/api/telegram/verify-code', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  verifyTelegram2FA: (password: string) =>
    requestJson<{ connected: boolean; user: TelegramStatus['user'] }>('/api/telegram/verify-2fa', {
      method: 'POST',
      body: JSON.stringify({ password }),
    }),
  disconnectTelegram: () =>
    requestJson<{ ok: boolean }>('/api/telegram/disconnect', {
      method: 'POST',
    }),
  listTelegramChats: () => requestJson<{ chats: TelegramDialog[] }>('/api/telegram/chats'),
  setTargetChat: (chatId: string, chatTitle: string) =>
    requestJson<{ ok: boolean }>('/api/telegram/target-chat', {
      method: 'POST',
      body: JSON.stringify({ chatId, chatTitle }),
    }),
  createPrivateChannel: (title: string, about: string) =>
    requestJson<{ channel: TelegramDialog }>('/api/telegram/create-channel', {
      method: 'POST',
      body: JSON.stringify({ title, about }),
    }),

  syncTelegramBatch: (payload: {
    chatId: string;
    batchId: number | null;
    folderId: number | null;
    offsetId: number;
    limit?: number;
  }) =>
    requestJson<{
      importedCount: number;
      skippedCount: number;
      scannedCount: number;
      nextOffsetId: number;
      hasMore: boolean;
    }>('/api/telegram/sync', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  uploadPartRaw: async (
    fileId: string,
    partIndex: number,
    totalParts: number,
    isBig: boolean,
    chunk: ArrayBuffer,
    signal?: AbortSignal,
  ): Promise<void> => {
    const headers = new Headers();
    if (memoryToken) {
      headers.set('Authorization', `Bearer ${memoryToken}`);
    }
    headers.set('Content-Type', 'application/octet-stream');
    headers.set('x-file-id', fileId);
    headers.set('x-part-index', String(partIndex));
    headers.set('x-total-parts', String(totalParts));
    headers.set('x-is-big', isBig ? '1' : '0');

    const res = await fetch('/api/telegram/upload-part', {
      method: 'POST',
      headers,
      body: chunk,
      signal,
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(typeof errData?.error === 'string' ? errData.error : 'फाइल भाग अपलोड विफल');
    }
  },

  commitUpload: (payload: {
    fileId: string;
    totalParts: number;
    isBig: boolean;
    fileName: string;
    title: string;
    mimeType: string;
    fileSize: number;
    durationSec: number;
    targetChatId: string;
    batchId: number | null;
    folderId: number | null;
    notes?: string;
  }) =>
    requestJson<FileItem>('/api/telegram/commit-upload', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
};
