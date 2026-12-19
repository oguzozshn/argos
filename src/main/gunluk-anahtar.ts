import { app, safeStorage } from "electron";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Remembers the Günlük data key on this computer, encrypted with Windows
 * safeStorage (DPAPI, tied to the signed-in Windows user). The file lives in
 * the app's user data folder, never in the synced data folder.
 */

const dosya = (): string => join(app.getPath("userData"), "gunluk-anahtar.bin");

export const gunlukAnahtari = {
  async oku(): Promise<string | null> {
    if (!safeStorage.isEncryptionAvailable()) return null;
    try {
      return safeStorage.decryptString(await readFile(dosya()));
    } catch {
      // Missing, or written by another Windows user: ask for the passphrase.
      return null;
    }
  },

  async yaz(ham: string): Promise<void> {
    if (typeof ham !== "string" || !/^[A-Za-z0-9+/]{43}=$/.test(ham)) {
      throw new Error("Günlük anahtarı geçersiz.");
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("Bu bilgisayarda güvenli depolama yok; anahtar hatırlanamıyor.");
    }
    await writeFile(dosya(), safeStorage.encryptString(ham));
  },

  async sil(): Promise<void> {
    await rm(dosya(), { force: true });
  },
};
