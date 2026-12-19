import { AlertTriangle } from "lucide-react";
import { useState } from "react";
import type { SyncHaltState } from "./phone-sync";

interface HaltModalProps {
  halted: SyncHaltState;
  busy: boolean;
  onAllowMassDelete: (paths: string[]) => Promise<void>;
  onRestoreFromServer: () => Promise<void>;
}

const MAX_SHOWN = 10;

/**
 * Shown whenever sync halts on `mass_delete_blocked` (or `root_changed`).
 * Mirrors the desktop tray's two-step confirmation so the user sees the exact
 * file list before deleting files from the server and PC.
 */
export function HaltModal({
  halted,
  busy,
  onAllowMassDelete,
  onRestoreFromServer,
}: HaltModalProps) {
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const paths = halted.details?.blockedPaths ?? [];
  const shown = paths.slice(0, MAX_SHOWN);
  const more = paths.length - shown.length;

  if (halted.code === "mass_delete_blocked" && confirmingDelete) {
    return (
      <div className="m-overlay" role="dialog" aria-modal="true" aria-label="Silmeleri gönder onayı">
        <div className="m-dialog">
          <div className="m-dialog-head">
            <AlertTriangle size={20} className="m-warn-icon" />
            <h2>{paths.length} dosya sunucudan ve bilgisayardan silinecek</h2>
          </div>
          <p className="m-dialog-text">
            Bu dosyalar bu telefondan silinmiş. Gönderirsen sunucudan ve bilgisayardan da silinecek.
          </p>
          {shown.length > 0 && (
            <ul className="m-path-list">
              {shown.map((p) => (
                <li key={p}>{p}</li>
              ))}
              {more > 0 && <li className="m-path-more">ve {more} dosya daha</li>}
            </ul>
          )}
          <div className="m-dialog-actions">
            <button
              type="button"
              className="m-btn m-btn-primary"
              autoFocus
              disabled={busy}
              onClick={() => setConfirmingDelete(false)}
            >
              Vazgeç
            </button>
            <button
              type="button"
              className="m-btn m-btn-danger"
              disabled={busy}
              onClick={() => {
                setConfirmingDelete(false);
                void onAllowMassDelete(paths);
              }}
            >
              Silmeleri gönder
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="m-overlay" role="dialog" aria-modal="true" aria-label="Eşitleme durduruldu">
      <div className="m-dialog">
        <div className="m-dialog-head">
          <AlertTriangle size={20} className="m-warn-icon" />
          <h2>Eşitleme durduruldu</h2>
        </div>
        <p className="m-dialog-text">
          {halted.code === "mass_delete_blocked"
            ? `Tek turda ${paths.length} dosyanın silineceği algılandı. Yanlışlıkla silinmeyi önlemek için eşitleme durduruldu.`
            : "Veri klasörü değiştiği için eşitleme durduruldu. Bu klasördeki veriler sunucudakilerle birleştirilebilir; hiçbir şey silinmez."}
        </p>
        <div className="m-dialog-actions m-dialog-actions-stack">
          <button
            type="button"
            className="m-btn m-btn-primary"
            disabled={busy}
            onClick={() => void onRestoreFromServer()}
          >
            {halted.code === "mass_delete_blocked"
              ? "Sunucudan geri yükle"
              : "Bu klasörle yeniden eşitle"}
          </button>
          {halted.code === "mass_delete_blocked" && (
            <button
              type="button"
              className="m-btn m-btn-ghost-danger"
              disabled={busy}
              onClick={() => setConfirmingDelete(true)}
            >
              Silmeleri gönder
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
