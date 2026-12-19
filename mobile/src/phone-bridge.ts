// Explicit .ts extensions: this file also runs under plain Node (araclar/mobile-bridge-test.mts).
import type { ArgosApi, Ortam } from "../../src/ortak/tipler.ts";
import type { SecureStore } from "./phone-sync.ts";
import type { PhoneTodoistController } from "./phone-todoist.ts";
import type { VirtualFolder } from "./virtual-store.ts";

/**
 * Pure factory that builds the phone's `ArgosApi` implementation (installed on
 * `window.argos` before the existing renderer boots).
 *
 * Desktop-only methods (folder picker, tray, Odak mini window, quick-capture
 * window, Telegram bot queue, backups folder) are safe no-ops or return short
 * Turkish messages where the UI expects feedback.
 */

export interface PhoneBridgeDeps {
  folder: VirtualFolder;
  todoist: PhoneTodoistController;
  version?: string;
  /** Opens the phone settings screen when a module calls `gizliSec()`. */
  openSettings?: () => void;
  /** Native local notification handler (Capacitor Local Notifications on Android). */
  notify?: (title: string, body: string) => Promise<void>;
  /** Native status bar theme sync (Capacitor StatusBar on Android). */
  applyTheme?: (theme: "acik" | "koyu") => Promise<void>;
  /** Hands a generated file to the Android share sheet. */
  shareFile?: (name: string, content: string, mime: string) => Promise<void>;
  /** Keystore-backed store; keeps the Günlük data key on this phone. */
  secrets?: SecureStore;
  /** Fingerprint / screen lock check before Günlük opens. */
  verifyUser?: () => Promise<boolean>;
}

/** Secure-store key of the Günlük data key. */
export const JOURNAL_KEY = "argos.gunlukKey";

const noop = (): void => undefined;
const noopUnsub = (): (() => void) => noop;

export function createPhoneBridge(deps: PhoneBridgeDeps): ArgosApi {
  const version = deps.version ?? "0.4.22";

  return {
    ortam: async (): Promise<Ortam> => ({
      dataDir: "Telefon",
      dataDirVar: true,
      ayarYolu: "",
      arananYollar: [],
      surum: version,
      platform: "android",
      mobil: true,
      paketli: true,
    }),

    // Desktop-only: phone uses its internal virtual data folder.
    klasorSec: async () => null,

    ...(deps.shareFile ? { dosyaPaylas: deps.shareFile } : {}),

    ...(deps.secrets
      ? {
          gunlukAnahtari: {
            oku: () => deps.secrets!.get(JOURNAL_KEY),
            yaz: (ham: string) => deps.secrets!.set(JOURNAL_KEY, ham),
            sil: () => deps.secrets!.remove(JOURNAL_KEY),
            ...(deps.verifyUser ? { dogrula: deps.verifyUser } : {}),
          },
        }
      : {}),

    // On phone, open the settings screen so the user can enter/change their Todoist token.
    gizliSec: async () => {
      deps.openSettings?.();
      return null;
    },

    veri: {
      oku: <T = unknown>(yol: string) => deps.folder.oku<T>(yol),
      yaz: (yol: string, icerik: unknown, mtime: number | null) => deps.folder.yaz(yol, icerik, mtime),
      listele: (klasor: string) => deps.folder.listele(klasor),
      sil: (yol: string) => deps.folder.sil(yol),
    },

    degisimDinle: (cb) => deps.folder.subscribe(cb),

    temaUygula: async (tema) => {
      await deps.applyTheme?.(tema);
    },

    todoist: deps.todoist.asApi(),
    todoistDegisimDinle: (cb) => deps.todoist.onChanged(cb),

    // Desktop-only: Telegram bot runs only on PC.
    botAl: async () => [],
    botAktarildiDinle: noopUnsub,

    // Desktop-only: daily backups live on PC; throwing surfaces a clean toast in KomutPaleti.
    yedekAc: async () => {
      throw new Error("Yedek klasörü yalnızca masaüstünde kullanılabilir.");
    },

    bildirimGoster: async (baslik, govde) => {
      await deps.notify?.(baslik, govde);
    },

    // Desktop-only: system tray tooltip.
    odakTepsi: async () => undefined,

    // Desktop-only: floating Odak mini window.
    odakMini: {
      ac: async () => undefined,
      kapat: async () => undefined,
      durumGonder: noop,
      durumDinle: noopUnsub,
      komut: noop,
      komutDinle: noopUnsub,
    },

    // Desktop-only: global quick-capture popup window.
    yakala: {
      gizle: async () => undefined,
      acildiDinle: noopUnsub,
    },
  };
}
