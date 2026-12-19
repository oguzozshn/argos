import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@/ui/token.css";
import "@/ui/temel.css";
import "./mobile.css";
import {
  applyStatusBarTheme,
  createCapacitorFileBackend,
  createCapacitorStateStore,
  createSecureStore,
  installNativeTodoistFetch,
  nativeFetchLike,
  notifyLocal,
  shareGeneratedFile,
  verifyDeviceUser,
} from "./capacitor-backends";
import { createPhoneBridge } from "./phone-bridge";
import { PhoneSyncController } from "./phone-sync";
import { PhoneTodoistController } from "./phone-todoist";
import { VirtualFolder } from "./virtual-store";

// Mark the root document as mobile before any renderer module mounts.
document.documentElement.setAttribute("data-platform", "mobile");

// Route Todoist calls through Capacitor's native HTTP stack on Android to bypass CORS.
installNativeTodoistFetch();

const newUuid = (): string =>
  typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}-${Math.random().toString(36).slice(2, 10)}`;

const secrets = createSecureStore();
let syncController: PhoneSyncController | null = null;
let openSettingsCallback: () => void = () => undefined;

const folder = new VirtualFolder({
  backend: createCapacitorFileBackend(),
  onLocalWrite: () => {
    syncController?.notifyLocalWrite();
  },
});

syncController = new PhoneSyncController({
  folder,
  state: createCapacitorStateStore(),
  secrets,
  fetch: nativeFetchLike,
  newId: newUuid,
});

const todoist = new PhoneTodoistController({
  folder,
  secrets,
  newId: newUuid,
});

// Install the phone ArgosApi implementation as `window.argos` BEFORE loading
// any renderer module (so `KOPRU_VAR` in `kanca.ts` evaluates to `true`).
window.argos = createPhoneBridge({
  folder,
  todoist,
  openSettings: () => openSettingsCallback(),
  notify: notifyLocal,
  shareFile: shareGeneratedFile,
  secrets,
  verifyUser: verifyDeviceUser,
  applyTheme: applyStatusBarTheme,
});

void import("./MobileApp").then(({ MobileApp }) => {
  createRoot(document.getElementById("kok")!).render(
    <StrictMode>
      <MobileApp
        secrets={secrets}
        sync={syncController}
        todoist={todoist}
        onBindOpenSettings={(fn) => {
          openSettingsCallback = fn;
        }}
      />
    </StrictMode>,
  );
});
