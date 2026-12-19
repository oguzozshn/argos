import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { Loader2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { Kabuk } from "@/app/Kabuk";
import { HaltModal } from "./HaltModal";
import { MobileShell } from "./MobileShell";
import {
  clearCredentials,
  loadCredentials,
  type PhoneSyncController,
  type PhoneSyncStatus,
  type SecureStore,
} from "./phone-sync";
import type { PhoneTodoistController } from "./phone-todoist";
import { SettingsModal } from "./SettingsModal";
import { SetupScreen } from "./SetupScreen";

interface MobileAppProps {
  secrets: SecureStore;
  sync: PhoneSyncController;
  todoist: PhoneTodoistController;
  onBindOpenSettings: (open: () => void) => void;
}

export function MobileApp({ secrets, sync, todoist, onBindOpenSettings }: MobileAppProps) {
  const [phase, setPhase] = useState<"checking" | "setup" | "ready">("checking");
  const [setupNotice, setSetupNotice] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<PhoneSyncStatus>(() => sync.getStatus());
  const [settingsOpen, setSettingsOpen] = useState(false);

  const openSettings = useCallback(() => setSettingsOpen(true), []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);

  useEffect(() => {
    onBindOpenSettings(openSettings);
  }, [onBindOpenSettings, openSettings]);

  useEffect(() => sync.subscribe(setSyncStatus), [sync]);

  // Check Keystore on launch: if credentials exist, start syncing and render Argos;
  // otherwise show the first-launch Turkish setup screen.
  useEffect(() => {
    let active = true;
    void loadCredentials(secrets)
      .then((creds) => {
        if (!active) return;
        if (creds) {
          setSetupNotice(null);
          setPhase("ready");
          sync.start();
          if (creds.todoistToken) todoist.start();
        } else {
          setPhase("setup");
        }
      })
      .catch(async () => {
        // Keystore keys can be invalidated (e.g. after a lock-screen reset or restore).
        // Clear unreadable entries and fall back to the setup screen with a Turkish notice.
        await clearCredentials(secrets).catch(() => undefined);
        if (!active) return;
        setSetupNotice("Kayıtlı anahtarlar okunamadı, yeniden gir.");
        setPhase("setup");
      });
    return () => {
      active = false;
    };
  }, [secrets, sync, todoist]);

  // Foreground / resume sync lifecycle (no background sync in this task).
  useEffect(() => {
    if (phase !== "ready") return;
    const onVisibility = () => {
      const visible = document.visibilityState === "visible";
      sync.setForeground(visible);
      if (visible) void todoist.syncNow();
    };
    document.addEventListener("visibilitychange", onVisibility);

    const nativeHandles: Promise<{ remove: () => Promise<void> }>[] = [];
    if (Capacitor.isNativePlatform()) {
      nativeHandles.push(
        CapApp.addListener("appStateChange", ({ isActive }) => {
          sync.setForeground(isActive);
          if (isActive) void todoist.syncNow();
        }),
      );
      nativeHandles.push(
        CapApp.addListener("resume", () => {
          sync.setForeground(true);
          void todoist.syncNow();
        }),
      );
    }

    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      for (const h of nativeHandles) void h.then((l) => l.remove());
    };
  }, [phase, sync, todoist]);

  if (phase === "checking") {
    return (
      <div className="m-setup-page">
        <div className="m-progress">
          <Loader2 size={20} className="m-spin" />
          <span>Argos açılıyor…</span>
        </div>
      </div>
    );
  }

  if (phase === "setup") {
    return (
      <SetupScreen
        secrets={secrets}
        sync={sync}
        initialNotice={setupNotice}
        onComplete={() => {
          setSetupNotice(null);
          setPhase("ready");
          sync.start();
          void loadCredentials(secrets)
            .then((c) => {
              if (c?.todoistToken) todoist.start();
            })
            .catch(() => undefined);
        }}
      />
    );
  }

  return (
    <>
      <Kabuk
        ek={
          <MobileShell
            syncStatus={syncStatus}
            settingsOpen={settingsOpen}
            onOpenSettings={openSettings}
            onCloseSettings={closeSettings}
          />
        }
      />

      <SettingsModal
        open={settingsOpen}
        onClose={closeSettings}
        secrets={secrets}
        sync={sync}
        syncStatus={syncStatus}
        todoist={todoist}
        onCleared={() => {
          setSettingsOpen(false);
          setPhase("setup");
        }}
      />

      {syncStatus.halted && (
        <HaltModal
          halted={syncStatus.halted}
          busy={syncStatus.syncing}
          onAllowMassDelete={async (paths) => {
            await sync.confirmMassDelete(paths);
          }}
          onRestoreFromServer={async () => {
            await sync.restoreFromServer();
          }}
        />
      )}
    </>
  );
}
