import { Eye, EyeOff, Loader2, ShieldCheck } from "lucide-react";
import { useState, type FormEvent } from "react";
import { saveCredentials, type PhoneSyncController, type SecureStore } from "./phone-sync";

interface SetupScreenProps {
  secrets: SecureStore;
  sync: PhoneSyncController;
  initialNotice?: string | null;
  onComplete: () => void;
}

/**
 * First-launch onboarding screen (Turkish). Collects the sync server URL,
 * device token (`phone` entry of `SYNC_TOKENS`), and optional Todoist token,
 * stores them in Android Keystore, and runs the initial bootstrap sync.
 */
export function SetupScreen({ secrets, sync, initialNotice, onComplete }: SetupScreenProps) {
  const [syncUrl, setSyncUrl] = useState("");
  const [syncToken, setSyncToken] = useState("");
  const [todoistToken, setTodoistToken] = useState("");
  const [showSyncToken, setShowSyncToken] = useState(false);
  const [showTodoistToken, setShowTodoistToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [stage, setStage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const url = syncUrl.trim();
    const token = syncToken.trim();
    if (!url || !token) {
      setError("Sunucu adresi ve cihaz anahtarı gerekli.");
      return;
    }
    try {
      new URL(url);
    } catch {
      setError("Geçerli bir sunucu adresi gir (https://… şeklinde).");
      return;
    }

    setBusy(true);
    setError(null);
    setStage("Anahtarlar güvenli depoya kaydediliyor…");
    try {
      await saveCredentials(secrets, {
        syncUrl: url,
        syncToken: token,
        todoistToken: todoistToken.trim() || null,
      });
      setStage("Sunucudan veriler indiriliyor…");
      await sync.syncNow({ rethrow: true });
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStage(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="m-setup-page">
      <div className="m-setup-card">
        <div className="m-setup-head">
          <div className="m-setup-badge">
            <ShieldCheck size={22} />
          </div>
          <h1>Argos&apos;u bağla</h1>
          <p>
            Bilgisayarındaki tüm verileri telefona getirmek için eşitleme sunucusu adresini ve
            telefon cihaz anahtarını gir.
          </p>
        </div>

        {initialNotice && !error && (
          <div className="m-alert m-alert-warn" role="status">
            {initialNotice}
          </div>
        )}

        <form className="m-form" onSubmit={(e) => void handleSubmit(e)}>
          <label className="m-field">
            <span>Sunucu adresi</span>
            <input
              type="url"
              inputMode="url"
              placeholder="https://argos-sync.….workers.dev"
              value={syncUrl}
              onChange={(e) => setSyncUrl(e.target.value)}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
              required
            />
          </label>

          <label className="m-field">
            <span>Cihaz anahtarı (phone)</span>
            <div className="m-secret-row">
              <input
                type={showSyncToken ? "text" : "password"}
                placeholder="SYNC_TOKENS içindeki phone anahtarı"
                value={syncToken}
                onChange={(e) => setSyncToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
                required
              />
              <button
                type="button"
                className="m-icon-btn"
                aria-label={showSyncToken ? "Anahtarı gizle" : "Anahtarı göster"}
                onClick={() => setShowSyncToken((v) => !v)}
              >
                {showSyncToken ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </label>

          <label className="m-field">
            <span>Todoist anahtarı (isteğe bağlı)</span>
            <div className="m-secret-row">
              <input
                type={showTodoistToken ? "text" : "password"}
                placeholder="Daha sonra Ayarlar'dan da eklenebilir"
                value={todoistToken}
                onChange={(e) => setTodoistToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              <button
                type="button"
                className="m-icon-btn"
                aria-label={showTodoistToken ? "Anahtarı gizle" : "Anahtarı göster"}
                onClick={() => setShowTodoistToken((v) => !v)}
              >
                {showTodoistToken ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </label>

          {error && <div className="m-alert m-alert-error">{error}</div>}

          {stage && (
            <div className="m-progress">
              <Loader2 size={18} className="m-spin" />
              <span>{stage}</span>
            </div>
          )}

          <button type="submit" className="m-btn m-btn-primary" disabled={busy}>
            {busy ? "Eşitleniyor…" : "Bağlan ve eşitle"}
          </button>

          <p className="m-hint">
            Anahtarlar yalnızca Android Keystore ile şifrelenmiş cihaz deposunda saklanır;
            sunucuya veya veri klasörüne yazılmaz.
          </p>
        </form>
      </div>
    </div>
  );
}
