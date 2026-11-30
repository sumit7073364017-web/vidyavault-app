import React, { useEffect, useState } from 'react';
import { X, RefreshCw, Plus, CheckCircle2, AlertCircle, Send, LogOut, FolderSync } from 'lucide-react';
import { api } from '../api/client.ts';
import type { Batch, Folder, TelegramDialog, TelegramStatus } from '../types.ts';

interface TelegramSetupModalProps {
  open: boolean;
  status: TelegramStatus;
  batches: Batch[];
  activeBatchId: number | null;
  activeFolderId: number | null;
  folders: Folder[];
  initialTab?: 'connect' | 'sync';
  onClose: () => void;
  onStatusChange: () => Promise<void>;
  onSyncedFiles: () => Promise<void>;
}

export const TelegramSetupModal: React.FC<TelegramSetupModalProps> = ({
  open,
  status,
  batches,
  activeBatchId,
  activeFolderId,
  folders,
  initialTab = 'connect',
  onClose,
  onStatusChange,
  onSyncedFiles,
}) => {
  const [tab, setTab] = useState<'connect' | 'sync'>(initialTab);

  // Telegram Login Flow
  const [step, setStep] = useState<'credentials' | 'otp' | '2fa'>('credentials');
  const [apiId, setApiId] = useState('');
  const [apiHash, setApiHash] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('+91');
  const [otpCode, setOtpCode] = useState('');
  const [twoFaPassword, setTwoFaPassword] = useState('');
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState('');

  // Storage Destination & Channel Creation
  const [chats, setChats] = useState<TelegramDialog[]>([]);
  const [loadingChats, setLoadingChats] = useState(false);
  const [newChannelName, setNewChannelName] = useState('');
  const [creatingChannel, setCreatingChannel] = useState(false);
  const [channelMsg, setChannelMsg] = useState('');

  // Channel Sync Flow
  const [syncChatId, setSyncChatId] = useState('me');
  const [syncBatchId, setSyncBatchId] = useState<string>(activeBatchId ? String(activeBatchId) : '');
  const [syncFolderId, setSyncFolderId] = useState<string>(activeFolderId ? String(activeFolderId) : '');
  const [syncRunning, setSyncRunning] = useState(false);
  const [syncLog, setSyncLog] = useState('');

  useEffect(() => {
    if (open) {
      setTab(initialTab);
      setSyncBatchId(activeBatchId ? String(activeBatchId) : '');
      setSyncFolderId(activeFolderId ? String(activeFolderId) : '');
      if (status.connected) {
        setSyncChatId(status.targetChatId || 'me');
        loadChats();
      }
    }
  }, [open, initialTab, status.connected, status.targetChatId, activeBatchId, activeFolderId]);

  if (!open) return null;

  const loadChats = async () => {
    setLoadingChats(true);
    try {
      const res = await api.listTelegramChats();
      setChats(res.chats);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'चैनल सूची लोड नहीं हुई।');
    } finally {
      setLoadingChats(false);
    }
  };

  const handleSendOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      await api.sendTelegramCode(Number(apiId.trim()), apiHash.trim(), phoneNumber.trim());
      setStep('otp');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'OTP भेजने में समस्या आई।');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      const res = await api.verifyTelegramCode(otpCode.trim());
      if (res.needs2FA) {
        setStep('2fa');
      } else {
        setStep('credentials');
        await onStatusChange();
        await loadChats();
      }
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'OTP सत्यापन असफल रहा।');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleVerify2FA = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError('');
    setAuthBusy(true);
    try {
      await api.verifyTelegram2FA(twoFaPassword);
      setStep('credentials');
      setTwoFaPassword('');
      await onStatusChange();
      await loadChats();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '2FA पासवर्ड गलत है।');
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSelectTarget = async (chat: TelegramDialog) => {
    setChannelMsg('');
    try {
      await api.setTargetChat(chat.id, chat.title);
      await onStatusChange();
      setChannelMsg(`डिफ़ॉल्ट स्टोरेज चैनल चुना गया: ${chat.title}`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'चैनल सेव नहीं हो सका।');
    }
  };

  const handleCreateChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newChannelName.trim()) return;
    setCreatingChannel(true);
    setAuthError('');
    try {
      const res = await api.createPrivateChannel(newChannelName.trim(), 'VidyaVault Study Storage');
      setNewChannelName('');
      await onStatusChange();
      await loadChats();
      setChannelMsg(`नया प्राइवेट चैनल "${res.channel.title}" बन गया और सेट हो गया!`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'चैनल बनाने में त्रुटि हुई।');
    } finally {
      setCreatingChannel(false);
    }
  };

  const handleDisconnect = async () => {
    await api.disconnectTelegram();
    setChats([]);
    setStep('credentials');
    await onStatusChange();
  };

  const handleRunSync = async () => {
    setSyncRunning(true);
    setSyncLog('Telegram चैनल स्कैन किया जा रहा है...');
    setAuthError('');
    let offsetId = 0;
    let totalImported = 0;
    let totalScanned = 0;
    let batchLoops = 0;

    try {
      while (batchLoops < 25) {
        batchLoops++;
        const res = await api.syncTelegramBatch({
          chatId: syncChatId,
          batchId: syncBatchId ? Number(syncBatchId) : null,
          folderId: syncFolderId ? Number(syncFolderId) : null,
          offsetId,
          limit: 100,
        });
        totalImported += res.importedCount;
        totalScanned += res.scannedCount;
        setSyncLog(
          `स्कैन प्रगति: ${totalScanned} मीडिया फाइलें जाँची गईं · ${totalImported} नई फाइलें जोड़ी गईं...`,
        );
        if (!res.hasMore || res.nextOffsetId === offsetId || res.nextOffsetId === 0) {
          break;
        }
        offsetId = res.nextOffsetId;
      }
      setSyncLog(`सिंक पूरा हुआ! कुल ${totalImported} नई वीडियो/PDF फाइलें आपके पोर्टल में जुड़ गई हैं।`);
      await onSyncedFiles();
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'सिंक के दौरान समस्या आई।');
    } finally {
      setSyncRunning(false);
    }
  };

  const batchFolders = folders.filter((f) =>
    syncBatchId ? f.batch_id === Number(syncBatchId) : f.batch_id === null,
  );

  return (
    <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-2xl bg-white border border-slate-200 rounded-xl overflow-hidden flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-200">
          <div>
            <h2 className="text-lg font-bold text-slate-900">Telegram क्लाउड कनेक्शन व सिंक</h2>
            <p className="text-xs text-slate-500">
              2 GB तक की वीडियो और PDF फाइलें सीधे आपके निजी Telegram में सेव होंगी
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label="बंद करें"
            className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 hover:text-slate-800"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Segmented tabs */}
        <div className="px-6 pt-4">
          <div className="inline-flex p-1 bg-slate-100 rounded-lg gap-1">
            <button
              type="button"
              onClick={() => setTab('connect')}
              className={`px-4 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                tab === 'connect' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              1. Telegram खाता व चैनल
            </button>
            <button
              type="button"
              onClick={() => setTab('sync')}
              disabled={!status.connected}
              className={`px-4 py-1.5 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 disabled:opacity-50 ${
                tab === 'sync' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              2. पुराने वीडियो/PDF सिंक करें
            </button>
          </div>
        </div>

        <div className="p-6 overflow-y-auto space-y-5">
          {authError && (
            <div className="flex items-start gap-2.5 rounded-lg bg-red-50 border border-red-200 p-3.5 text-sm text-red-700">
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              <span>{authError}</span>
            </div>
          )}

          {tab === 'connect' && !status.connected && (
            <div className="space-y-5">
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-4 text-sm text-slate-700 space-y-1.5">
                <p className="font-semibold text-slate-900">2 GB तक अपलोड के लिए API ID और API Hash कैसे पाएँ?</p>
                <p>
                  1. अपने ब्राउज़र में <span className="font-mono font-medium">my.telegram.org</span> खोलें और अपने Telegram नंबर से लॉगिन करें।
                </p>
                <p>
                  2. <span className="font-medium">API development tools</span> पर क्लिक करके कोई भी नाम डालकर <strong>App api_id</strong> और <strong>App api_hash</strong> प्राप्त करें। (यह एक ही बार करना होता है और 2 GB तक की फाइलें अपलोड करने की सुविधा देता है।)
                </p>
              </div>

              {step === 'credentials' && (
                <form onSubmit={handleSendOtp} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">API ID (केवल संख्या)</label>
                      <input
                        type="text"
                        required
                        value={apiId}
                        onChange={(e) => setApiId(e.target.value)}
                        placeholder="उदा. 24819201"
                        className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-mono"
                      />
                    </div>
                    <div>
                      <label className="block text-sm font-medium text-slate-700 mb-1">API Hash</label>
                      <input
                        type="text"
                        required
                        value={apiHash}
                        onChange={(e) => setApiHash(e.target.value)}
                        placeholder="32 अक्षरों का कोड"
                        className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-mono"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">
                      Telegram मोबाइल नंबर (देश कोड के साथ)
                    </label>
                    <input
                      type="text"
                      required
                      value={phoneNumber}
                      onChange={(e) => setPhoneNumber(e.target.value)}
                      placeholder="+919876543210"
                      className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-mono"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={authBusy}
                    className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                  >
                    <Send className="w-4 h-4" />
                    {authBusy ? 'OTP भेजा जा रहा है...' : 'Telegram पर OTP भेजें'}
                  </button>
                </form>
              )}

              {step === 'otp' && (
                <form onSubmit={handleVerifyOtp} className="space-y-4">
                  <p className="text-sm text-slate-700">
                    आपके Telegram ऐप पर एक लॉगिन कोड आया होगा। कृपया वह कोड नीचे दर्ज करें:
                  </p>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Telegram OTP कोड</label>
                    <input
                      type="text"
                      required
                      value={otpCode}
                      onChange={(e) => setOtpCode(e.target.value)}
                      placeholder="12345"
                      className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm font-mono"
                    />
                  </div>
                  <div className="flex items-center gap-3">
                    <button
                      type="submit"
                      disabled={authBusy}
                      className="px-5 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                    >
                      {authBusy ? 'जाँच हो रही है...' : 'कोड सत्यापित करें'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setStep('credentials')}
                      className="px-4 py-2.5 rounded-lg border border-slate-300 text-sm text-slate-700 hover:bg-slate-50 whitespace-nowrap"
                    >
                      पीछे जाएँ
                    </button>
                  </div>
                </form>
              )}

              {step === '2fa' && (
                <form onSubmit={handleVerify2FA} className="space-y-4">
                  <p className="text-sm text-slate-700">
                    आपके Telegram खाते पर Two-Step Verification (2FA) चालू है। कृपया अपना क्लाउड पासवर्ड डालें:
                  </p>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">2FA क्लाउड पासवर्ड</label>
                    <input
                      type="password"
                      required
                      value={twoFaPassword}
                      onChange={(e) => setTwoFaPassword(e.target.value)}
                      placeholder="अपना Telegram पासवर्ड लिखें"
                      className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={authBusy}
                    className="px-5 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                  >
                    {authBusy ? 'लॉगिन हो रहा है...' : 'कनेक्ट करें'}
                  </button>
                </form>
              )}
            </div>
          )}

          {tab === 'connect' && status.connected && (
            <div className="space-y-6">
              <div className="flex items-center justify-between gap-4 rounded-lg border border-emerald-200 bg-emerald-50/70 p-4">
                <div className="flex items-center gap-3 min-w-0">
                  <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0" />
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-slate-900 truncate">
                      जुड़ा हुआ खाता: {status.user?.firstName} {status.user?.lastName}
                    </p>
                    <p className="text-xs text-slate-600 font-mono truncate">
                      {status.user?.username ? `@${status.user.username} · ` : ''}
                      +{status.user?.phone}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleDisconnect}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-700 hover:bg-slate-50 whitespace-nowrap shrink-0"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  हटाएँ
                </button>
              </div>

              {channelMsg && (
                <div className="rounded-lg bg-blue-50 border border-blue-200 px-3.5 py-2.5 text-sm text-blue-800">
                  {channelMsg}
                </div>
              )}

              {/* Create Private Channel */}
              <form onSubmit={handleCreateChannel} className="space-y-2.5">
                <label className="block text-sm font-semibold text-slate-900">
                  नया प्राइवेट Storage चैनल बनाएँ (500 GB+ के लिए सबसे उत्तम)
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newChannelName}
                    onChange={(e) => setNewChannelName(e.target.value)}
                    placeholder="उदा. My Study Vault 2026"
                    className="flex-1 rounded-lg border border-slate-300 px-3.5 py-2 text-sm"
                  />
                  <button
                    type="submit"
                    disabled={creatingChannel || !newChannelName.trim()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-medium disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-4 h-4" />
                    {creatingChannel ? 'बन रहा है...' : 'चैनल बनाएँ'}
                  </button>
                </div>
              </form>

              {/* Select Storage Channel */}
              <div className="space-y-2.5">
                <div className="flex items-center justify-between">
                  <label className="text-sm font-semibold text-slate-900">
                    फाइलें सेव करने के लिए चैनल चुनें (वर्तमान: {status.targetChatTitle})
                  </label>
                  <button
                    type="button"
                    onClick={loadChats}
                    disabled={loadingChats}
                    className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 hover:underline whitespace-nowrap"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${loadingChats ? 'animate-spin' : ''}`} />
                    रीफ़्रेश करें
                  </button>
                </div>

                <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 max-h-56 overflow-y-auto">
                  {chats
                    .filter((c) => c.canPost)
                    .map((chat) => {
                      const isActive = chat.id === status.targetChatId;
                      return (
                        <button
                          key={chat.id}
                          type="button"
                          onClick={() => handleSelectTarget(chat)}
                          className={`w-full flex items-center justify-between px-4 py-2.5 text-left text-sm transition-colors ${
                            isActive ? 'bg-blue-50 text-blue-900 font-semibold' : 'hover:bg-slate-50 text-slate-800'
                          }`}
                        >
                          <span className="truncate pr-3">{chat.title}</span>
                          <span className="text-xs text-slate-500 whitespace-nowrap shrink-0">
                            {isActive ? 'सक्रिय' : chat.type === 'saved' ? 'प्राइवेट' : 'चैनल'}
                          </span>
                        </button>
                      );
                    })}
                  {chats.length === 0 && !loadingChats && (
                    <div className="p-4 text-sm text-slate-500 text-center">कोई चैनल नहीं मिला।</div>
                  )}
                </div>
              </div>
            </div>
          )}

          {tab === 'sync' && status.connected && (
            <div className="space-y-5">
              <div className="rounded-lg bg-slate-50 border border-slate-200 p-4 text-sm text-slate-700">
                यदि आपके किसी Telegram चैनल या Saved Messages में पहले से ही बहुत सारे वीडियो और PDF रखे हैं, तो आप उन्हें बिना दोबारा अपलोड किए सीधे इस ऐप में ला सकते हैं।
              </div>

              <div className="space-y-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">
                    किस Telegram चैनल/स्रोत से फाइलें लानी हैं?
                  </label>
                  <select
                    value={syncChatId}
                    onChange={(e) => setSyncChatId(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm"
                  >
                    {chats.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.title}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">
                      किस बैच में रखें?
                    </label>
                    <select
                      value={syncBatchId}
                      onChange={(e) => {
                        setSyncBatchId(e.target.value);
                        setSyncFolderId('');
                      }}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm"
                    >
                      <option value="">जनरल ड्राइव (बिना बैच)</option>
                      {batches.map((b) => (
                        <option key={b.id} value={String(b.id)}>
                          {b.title}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">
                      किस फोल्डर / अध्याय में रखें?
                    </label>
                    <select
                      value={syncFolderId}
                      onChange={(e) => setSyncFolderId(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-sm"
                    >
                      <option value="">मुख्य फोल्डर (Root)</option>
                      {batchFolders.map((f) => (
                        <option key={f.id} value={String(f.id)}>
                          {f.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {syncLog && (
                  <div className="rounded-lg bg-blue-50 border border-blue-200 px-4 py-3 text-sm text-blue-900">
                    {syncLog}
                  </div>
                )}

                <button
                  type="button"
                  onClick={handleRunSync}
                  disabled={syncRunning}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-lg bg-blue-700 hover:bg-blue-800 text-white text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
                >
                  <FolderSync className={`w-4 h-4 ${syncRunning ? 'animate-spin' : ''}`} />
                  {syncRunning ? 'सिंक चल रहा है...' : 'Telegram से फाइलें सिंक करें'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
