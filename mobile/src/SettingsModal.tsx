import { Eye, EyeOff, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { useTema } from "@/ui/tema";
import {
  clearCredentials,
  loadCredentials,
  saveCredentials,
  type PhoneSyncController,
  type PhoneSyncStatus,
  type SecureStore,
} from "./phone-sync";
import type { PhoneTodoistController } from "./phone-todoist";

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  secrets: SecureStore;
  sync: PhoneSyncController;
  syncStatus: PhoneSyncStatus;
  todoist: PhoneTodoistController;
  onCleared: () => void;
}

export function SettingsModal({
  open,
  onClose,
  secrets,
  sync,
  syncStatus,
  todoist,
  onCleared,
}: SettingsModalProps) {
  const { tercih, setTercih } = useTema();
  const [initialSyncUrl, setInitialSyncUrl] = useState("");
  const [syncUrl, setSyncUrl] = useState("");
  const [syncToken, setSyncToken] = useState("");
  const [todoistToken, setTodoistToken] = useState("");
  const [showSync, setShowSync] = useState(false);
  const [showTodoist, setShowTodoist] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [replaceAsk, setReplaceAsk] = useState<string | null>(null);
  const [replaceBusy, setReplaceBusy] = useState(false);
  const [replaceError, setReplaceError] = useState<string | null>(null);

  const normalizeServerUrl = (u: string) => u.trim().replace(/\/+$/, "");

  useEffect(() => {
    if (!open) return;
    setFeedback(null);
    setConfirmClear(false);
    void loadCredentials(secrets)
      .then((c) => {
        const loadedUrl = c?.syncUrl ?? "";
        setInitialSyncUrl(normalizeServerUrl(loadedUrl));
        setSyncUrl(loadedUrl);
        setSyncToken(c?.syncToken ?? "");
        setTodoistToken(c?.todoistToken ?? "");
      })
      .catch(() => {
        setFeedback({ ok: false, text: "Kayıtlı anahtarlar okunamadı, yeniden gir." });
      });
  }, [open, secrets]);

  if (!open) return null;

  const lastTime = syncStatus.lastSyncAt
    ? new Date(syncStatus.lastSyncAt).toLocaleString("tr-TR", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "Henüz yok";

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    const url = syncUrl.trim();
    const token = syncToken.trim();
    if (!url || !token) {
      setFeedback({ ok: false, text: "Sunucu adresi ve cihaz anahtarı gerekli." });
      return;
    }
    setSaving(true);
    setFeedback(null);
    const trimmedTodoist = todoistToken.trim();
    const normalizedUrl = normalizeServerUrl(url);
    const serverChanged = initialSyncUrl !== "" && normalizedUrl !== initialSyncUrl;
    try {
      await saveCredentials(secrets, {
        syncUrl: url,
        syncToken: token,
        todoistToken: trimmedTodoist || null,
      });
      await sync.syncNow({ resetState: serverChanged, rethrow: true });
      setInitialSyncUrl(normalizedUrl);
      if (trimmedTodoist) {
        todoist.start();
        await todoist.syncNow();
      } else {
        todoist.stop();
      }
      setFeedback({ ok: true, text: "Ayarlar kaydedildi ve eşitlendi." });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setSaving(false);
    }
  };

  const handleReplace = async (path: string) => {
    setReplaceBusy(true);
    setReplaceError(null);
    try {
      await sync.replaceWithServer([path]);
      setReplaceAsk(null);
    } catch (err) {
      setReplaceError(`Değiştirilemedi: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setReplaceBusy(false);
    }
  };

  const handleClear = async () => {
    sync.stop();
    todoist.stop();
    await clearCredentials(secrets);
    onCleared();
  };

  return (
    <div className="m-overlay" role="dialog" aria-modal="true" aria-label="Ayarlar ve eşitleme">
      <div className="m-sheet m-sheet-tall">
        <div className="m-sheet-head">
          <h2>Ayarlar ve eşitleme</h2>
          <button type="button" className="m-icon-btn" aria-label="Kapat" onClick={onClose}>
            <X size={20} />
          </button>
        </div>

        <div className="m-sheet-body">
          <section className="m-section">
            <h3>Eşitleme durumu</h3>
            <div className="m-stat-grid">
              <div className="m-stat">
                <span>Son eşitleme</span>
                <strong>{syncStatus.syncing ? "Eşitleniyor…" : lastTime}</strong>
              </div>
              <div className="m-stat">
                <span>Bekleyen işlem</span>
                <strong>{syncStatus.pendingOutbox}</strong>
              </div>
            </div>

            {syncStatus.error && <div className="m-alert m-alert-error">{syncStatus.error}</div>}

            {syncStatus.skipped.length > 0 && (
              <div className="m-alert m-alert-warn">
                <strong>Atlanan dosyalar ({syncStatus.skipped.length}):</strong>
                <ul className="m-skipped-list">
                  {syncStatus.skipped.map((s) => {
                    const unreadable = s.reason.startsWith("read error:");
                    return (
                      <li key={s.path}>
                        <code>{s.path}</code> — {unreadable ? "Dosya okunamıyor (bozuk)." : s.reason}
                        {unreadable && replaceAsk !== s.path && (
                          <button
                            type="button"
                            className="m-btn m-btn-secondary m-btn-small"
                            disabled={replaceBusy || syncStatus.syncing}
                            onClick={() => {
                              setReplaceAsk(s.path);
                              setReplaceError(null);
                            }}
                          >
                            Sunucudaki sürümle değiştir
                          </button>
                        )}
                        {replaceAsk === s.path && (
                          <div className="m-confirm-inline" role="alertdialog" aria-label="Dosyayı değiştir">
                            <p>
                              Bozuk dosya telefonda yedek olarak saklanır ve yerine sunucudaki sürüm yazılır.
                              Sunucuda bu dosya yoksa telefondan kalkar.
                            </p>
                            <div className="m-dialog-actions">
                              <button
                                type="button"
                                className="m-btn m-btn-secondary"
                                disabled={replaceBusy}
                                onClick={() => setReplaceAsk(null)}
                              >
                                Vazgeç
                              </button>
                              <button
                                type="button"
                                className="m-btn m-btn-primary"
                                disabled={replaceBusy}
                                onClick={() => void handleReplace(s.path)}
                              >
                                {replaceBusy ? "Değiştiriliyor…" : "Değiştir"}
                              </button>
                            </div>
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {replaceError && <div className="m-alert m-alert-error">{replaceError}</div>}
              </div>
            )}

            <div className="m-row-actions">
              <button
                type="button"
                className="m-btn m-btn-secondary"
                disabled={syncStatus.syncing}
                onClick={() => void sync.syncNow()}
              >
                <RefreshCw size={16} className={syncStatus.syncing ? "m-spin" : ""} />
                <span>Şimdi eşitle</span>
              </button>
              <button
                type="button"
                className="m-btn m-btn-secondary"
                onClick={() => void todoist.syncNow()}
              >
                <RefreshCw size={16} />
                <span>Todoist&apos;i eşitle</span>
              </button>
            </div>
          </section>

          <section className="m-section">
            <h3>Tema</h3>
            <div className="m-seg">
              {(["sistem", "acik", "koyu"] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  className={tercih === t ? "m-seg-btn m-seg-active" : "m-seg-btn"}
                  onClick={() => setTercih(t)}
                >
                  {t === "sistem" ? "Sistem" : t === "acik" ? "Açık" : "Koyu"}
                </button>
              ))}
            </div>
          </section>

          <section className="m-section">
            <h3>Sunucu ve anahtarlar</h3>
            <form className="m-form" onSubmit={(e) => void handleSave(e)}>
              <label className="m-field">
                <span>Sunucu adresi</span>
                <input
                  type="url"
                  inputMode="url"
                  value={syncUrl}
                  onChange={(e) => setSyncUrl(e.target.value)}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={saving}
                />
              </label>

              <label className="m-field">
                <span>Cihaz anahtarı</span>
                <div className="m-secret-row">
                  <input
                    type={showSync ? "text" : "password"}
                    value={syncToken}
                    onChange={(e) => setSyncToken(e.target.value)}
                    autoComplete="off"
                    spellCheck={false}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    className="m-icon-btn"
                    aria-label={showSync ? "Gizle" : "Göster"}
                    onClick={() => setShowSync((v) => !v)}
                  >
                    {showSync ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </label>

              <label className="m-field">
                <span>Todoist anahtarı</span>
                <div className="m-secret-row">
                  <input
                    type={showTodoist ? "text" : "password"}
                    value={todoistToken}
                    onChange={(e) => setTodoistToken(e.target.value)}
                    placeholder="Boş bırakılırsa Todoist kapalı kalır"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={saving}
                  />
                  <button
                    type="button"
                    className="m-icon-btn"
                    aria-label={showTodoist ? "Gizle" : "Göster"}
                    onClick={() => setShowTodoist((v) => !v)}
                  >
                    {showTodoist ? <EyeOff size={18} /> : <Eye size={18} />}
                  </button>
                </div>
              </label>

              {feedback && (
                <div className={feedback.ok ? "m-alert m-alert-ok" : "m-alert m-alert-error"}>
                  {feedback.text}
                </div>
              )}

              <button type="submit" className="m-btn m-btn-primary" disabled={saving}>
                {saving ? "Kaydediliyor…" : "Kaydet ve eşitle"}
              </button>
            </form>
          </section>

          <section className="m-section m-danger-zone">
            {!confirmClear ? (
              <button
                type="button"
                className="m-btn m-btn-ghost-danger"
                onClick={() => setConfirmClear(true)}
              >
                <Trash2 size={16} />
                <span>Anahtarları temizle ve bağlantıyı kes</span>
              </button>
            ) : (
              <div className="m-alert m-alert-error">
                <p>Anahtarlar cihazdan silinecek ve kurulum ekranına dönülecek.</p>
                <div className="m-dialog-actions">
                  <button
                    type="button"
                    className="m-btn m-btn-secondary"
                    onClick={() => setConfirmClear(false)}
                  >
                    Vazgeç
                  </button>
                  <button type="button" className="m-btn m-btn-danger" onClick={() => void handleClear()}>
                    Temizle
                  </button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
