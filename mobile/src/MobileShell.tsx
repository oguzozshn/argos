import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { CloudOff, Home, Menu, RefreshCw, Settings, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { NavLink, useLocation, useNavigate } from "react-router-dom";
import { moduller } from "@/modules";
import type { PhoneSyncStatus } from "./phone-sync";

interface MobileShellProps {
  syncStatus: PhoneSyncStatus;
  settingsOpen: boolean;
  onOpenSettings: () => void;
  onCloseSettings: () => void;
}

/** Main modules pinned directly in the 5-item bottom bar; remaining modules live in "Daha fazla". */
const PRIMARY_IDS = ["asistan", "yapilacak", "harcama"] as const;

export function MobileShell({
  syncStatus,
  settingsOpen,
  onOpenSettings,
  onCloseSettings,
}: MobileShellProps) {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const [moreOpen, setMoreOpen] = useState(false);

  const activeModuleId = pathname.split("/")[1] ?? "";
  const activeModule = moduller.find((m) => m.id === activeModuleId) ?? null;
  const primaryModules = PRIMARY_IDS.map((id) => moduller.find((m) => m.id === id)).filter(
    (m): m is NonNullable<typeof m> => m !== undefined,
  );
  const moreModules = moduller.filter(
    (m) => m.rotalar.length > 0 && !(PRIMARY_IDS as readonly string[]).includes(m.id),
  );
  const moreActive = moreModules.some((m) => m.id === activeModuleId);

  const hasSyncAttention =
    Boolean(syncStatus.error) ||
    Boolean(syncStatus.halted) ||
    syncStatus.skipped.length > 0 ||
    syncStatus.pendingOutbox > 0;

  // Keep latest UI state in refs for Capacitor's native backButton listener.
  const stateRef = useRef({ pathname, moreOpen, settingsOpen });
  stateRef.current = { pathname, moreOpen, settingsOpen };

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    const handle = CapApp.addListener("backButton", ({ canGoBack }) => {
      const cur = stateRef.current;
      if (cur.settingsOpen) {
        onCloseSettings();
        return;
      }
      if (cur.moreOpen) {
        setMoreOpen(false);
        return;
      }
      if (cur.pathname !== "/") {
        if (canGoBack) navigate(-1);
        else navigate("/", { replace: true });
        return;
      }
      void CapApp.exitApp();
    });
    return () => {
      void handle.then((l) => l.remove());
    };
  }, [navigate, onCloseSettings]);

  // Keep focused inputs above the Android soft keyboard.
  useEffect(() => {
    const onFocusIn = (e: FocusEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.tagName !== "INPUT" && target.tagName !== "TEXTAREA" && target.tagName !== "SELECT") {
        return;
      }
      window.setTimeout(() => {
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      }, 260);
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);

  return (
    <>
      {/* Floating settings & sync status button pinned into the mobile top header right slot */}
      <button
        type="button"
        className={hasSyncAttention ? "m-header-sync m-header-sync-warn" : "m-header-sync"}
        onClick={onOpenSettings}
        aria-label="Ayarlar ve eşitleme"
        title="Ayarlar ve eşitleme"
      >
        {syncStatus.syncing ? (
          <RefreshCw size={18} className="m-spin" />
        ) : syncStatus.error || syncStatus.halted ? (
          <CloudOff size={18} />
        ) : (
          <Settings size={18} />
        )}
        {hasSyncAttention && <span className="m-dot" aria-hidden="true" />}
      </button>

      {/* Sub-route pill bar for multi-screen modules (Asistan, Harcama, Programlar) */}
      {activeModule && activeModule.rotalar.length > 1 && (
        <nav className="m-subnav" aria-label={`${activeModule.ad} bölümleri`}>
          {activeModule.rotalar.map((r) => (
            <NavLink
              key={r.yol}
              to={`/${activeModule.id}/${r.yol}`}
              end
              className={({ isActive }) => (isActive ? "m-subnav-pill m-subnav-active" : "m-subnav-pill")}
            >
              {r.ad}
            </NavLink>
          ))}
        </nav>
      )}

      {/* Fixed bottom navigation bar */}
      <nav className="m-tabbar" aria-label="Ana gezinme">
        <NavLink
          to="/"
          end
          onClick={() => setMoreOpen(false)}
          className={({ isActive }) => (isActive ? "m-tab m-tab-active" : "m-tab")}
        >
          <Home size={20} strokeWidth={1.9} />
          <span>Bugün</span>
        </NavLink>

        {primaryModules.map((m) => {
          const Ikon = m.ikon;
          const isActive = activeModuleId === m.id;
          const shortLabel = m.id === "yapilacak" ? "Görevler" : m.ad;
          return (
            <NavLink
              key={m.id}
              to={`/${m.id}/${m.rotalar[0]?.yol ?? ""}`}
              onClick={() => setMoreOpen(false)}
              className={isActive ? "m-tab m-tab-active" : "m-tab"}
            >
              <Ikon size={20} strokeWidth={1.9} />
              <span>{shortLabel}</span>
            </NavLink>
          );
        })}

        <button
          type="button"
          className={moreOpen || moreActive ? "m-tab m-tab-active" : "m-tab"}
          onClick={() => setMoreOpen((v) => !v)}
          aria-expanded={moreOpen}
          aria-label="Daha fazla"
        >
          <span className="m-tab-icon-wrap">
            <Menu size={20} strokeWidth={1.9} />
            {hasSyncAttention && <span className="m-dot" aria-hidden="true" />}
          </span>
          <span>Daha fazla</span>
        </button>
      </nav>

      {/* "Daha fazla" bottom sheet */}
      {moreOpen && (
        <div
          className="m-overlay m-overlay-bottom"
          role="dialog"
          aria-modal="true"
          aria-label="Daha fazla modül ve ayarlar"
          onClick={() => setMoreOpen(false)}
        >
          <div className="m-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="m-sheet-head">
              <h2>Daha fazla</h2>
              <button
                type="button"
                className="m-icon-btn"
                aria-label="Kapat"
                onClick={() => setMoreOpen(false)}
              >
                <X size={20} />
              </button>
            </div>

            <div className="m-more-list">
              {moreModules.map((m) => {
                const Ikon = m.ikon;
                const isActive = activeModuleId === m.id;
                return (
                  <button
                    key={m.id}
                    type="button"
                    className={isActive ? "m-more-item m-more-active" : "m-more-item"}
                    onClick={() => {
                      setMoreOpen(false);
                      navigate(`/${m.id}/${m.rotalar[0]?.yol ?? ""}`);
                    }}
                  >
                    <Ikon size={20} strokeWidth={1.9} />
                    <span className="m-more-label">{m.ad}</span>
                  </button>
                );
              })}

              <div className="m-more-sep" />

              <button
                type="button"
                className="m-more-item"
                onClick={() => {
                  setMoreOpen(false);
                  onOpenSettings();
                }}
              >
                <Settings size={20} strokeWidth={1.9} />
                <span className="m-more-label">Ayarlar ve eşitleme</span>
                {hasSyncAttention && (
                  <span className="m-more-badge">
                    {syncStatus.halted
                      ? "Durduruldu"
                      : syncStatus.error
                        ? "Hata"
                        : syncStatus.skipped.length > 0
                          ? `${syncStatus.skipped.length} atlandı`
                          : `${syncStatus.pendingOutbox} bekliyor`}
                  </span>
                )}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
