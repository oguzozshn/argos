import { create } from "zustand";
import {
  anahtarIceAl,
  anahtarKasayaUyar,
  bosGunDosyasi,
  dosyaAdindanGun,
  GUNLUK_KLASORU,
  gunBosMu,
  gunCoz,
  gunDosyasiMi,
  gunYolu,
  KASA_YOLU,
  kasaAc,
  kasaMi,
  kasaOlustur,
  kasaParolaDegistir,
  kayitSifrele,
  olcumSifrele,
  type Gun,
  type GunDosyasi,
  type Kasa,
  type Kayit,
  type Olcum,
} from "@ortak/gunluk";
import { kopru } from "@/veri/kanca";

/**
 * Günlük's state: the vault, the data key while unlocked, and every day
 * decrypted in memory. Plain text exists only here, never on disk.
 *
 * - "bakiliyor": reading the vault and the remembered key.
 * - "yok": no vault yet; the first passphrase creates one.
 * - "kilitli": a vault exists; the passphrase (or the phone's lock) opens it.
 * - "acik": unlocked, days loaded.
 * - "hata": the vault file cannot be read.
 */
export type KasaDurumu = "bakiliyor" | "yok" | "kilitli" | "acik" | "hata";

interface GunlukDepo {
  durum: KasaDurumu;
  hata: string | null;
  /** The phone's fingerprint / screen lock was refused; the passphrase still works. */
  dogrulanmadi: boolean;
  kasa: Kasa | null;
  anahtar: CryptoKey | null;
  /** Decrypted days by date, loaded once unlocked. */
  gunler: Record<string, Gun>;
  yuklendi: boolean;
}

export const useGunluk = create<GunlukDepo>(() => ({
  durum: "bakiliyor",
  hata: null,
  dogrulanmadi: false,
  kasa: null,
  anahtar: null,
  gunler: {},
  yuklendi: false,
}));

const set = useGunluk.setState;
const get = useGunluk.getState;

function api() {
  const k = kopru();
  if (!k) throw new Error("Argos köprüsü yok.");
  return k;
}

const mesaj = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/* --- unlock ---------------------------------------------------------------- */

let baslatiliyor: Promise<void> | null = null;

/** Reads the vault and tries the key this device remembers. Safe to call often. */
export function baslat(): Promise<void> {
  if (get().durum === "acik") return Promise.resolve();
  baslatiliyor ??= baslatIc().finally(() => {
    baslatiliyor = null;
  });
  return baslatiliyor;
}

async function baslatIc(): Promise<void> {
  set({ durum: "bakiliyor", hata: null, dogrulanmadi: false });
  try {
    const k = api();
    const okuma = await k.veri.oku<unknown>(KASA_YOLU);
    if (okuma.veri === null) {
      set({ durum: "yok", kasa: null });
      return;
    }
    if (!kasaMi(okuma.veri)) {
      set({ durum: "hata", hata: "Günlük kasası (gunluk/kasa.json) okunamıyor." });
      return;
    }
    const kasa = okuma.veri;
    set({ kasa });

    const ham = await k.gunlukAnahtari?.oku().catch(() => null);
    if (!ham) {
      set({ durum: "kilitli" });
      return;
    }
    const anahtar = await anahtarIceAl(ham).catch(() => null);
    if (!anahtar || !(await anahtarKasayaUyar(anahtar, kasa))) {
      // A key from another vault: forget it and ask for the passphrase.
      await k.gunlukAnahtari?.sil().catch(() => undefined);
      set({ durum: "kilitli" });
      return;
    }
    if (k.gunlukAnahtari?.dogrula && !(await k.gunlukAnahtari.dogrula().catch(() => false))) {
      set({ durum: "kilitli", dogrulanmadi: true });
      return;
    }
    await acildi(anahtar);
  } catch (e) {
    set({ durum: "hata", hata: mesaj(e) });
  }
}

async function acildi(anahtar: CryptoKey): Promise<void> {
  set({ anahtar, durum: "acik", dogrulanmadi: false, hata: null });
  await hepsiniYukle();
}

async function hatirla(ham: string): Promise<void> {
  // Remembering is best-effort: without a secure store the passphrase is asked each time.
  await kopru()?.gunlukAnahtari?.yaz(ham).catch(() => undefined);
}

/** Creates the vault on first use. Refuses if another device made one meanwhile. */
export async function kasaKur(parola: string): Promise<void> {
  const k = api();
  const { kasa, ham } = await kasaOlustur(parola);
  const sonuc = await k.veri.yaz(KASA_YOLU, kasa, null);
  if (!sonuc.ok) {
    if (sonuc.sebep === "cakisma") {
      // Created elsewhere (synced in) while the form was open: use that one.
      await baslatIc();
      throw new Error("Günlük başka bir cihazda kurulmuş; o cihazdaki parolayla aç.");
    }
    throw new Error(sonuc.mesaj);
  }
  set({ kasa });
  await hatirla(ham);
  await acildi(await anahtarIceAl(ham));
}

/** Opens the vault with the passphrase; throws `YanlisParola` when it is wrong. */
export async function kasaKilidiniAc(parola: string): Promise<void> {
  const kasa = get().kasa;
  if (!kasa) throw new Error("Günlük kasası yok.");
  const ham = await kasaAc(kasa, parola);
  await hatirla(ham);
  await acildi(await anahtarIceAl(ham));
}

/** Tries the phone's fingerprint / screen lock again. */
export async function tekrarDogrula(): Promise<void> {
  await baslatIc();
}

/**
 * Locks Günlük. With `unut`, this device also forgets the key, so the
 * passphrase is needed next time; without it (phone going to background)
 * only memory is cleared and the lock check runs again.
 */
export async function kilitle(unut: boolean): Promise<void> {
  if (unut) await kopru()?.gunlukAnahtari?.sil().catch(() => undefined);
  set({ anahtar: null, gunler: {}, yuklendi: false, durum: get().kasa ? "kilitli" : "bakiliyor" });
}

export async function parolaDegistir(eski: string, yeni: string): Promise<void> {
  const k = api();
  const okuma = await k.veri.oku<unknown>(KASA_YOLU);
  if (!kasaMi(okuma.veri)) throw new Error("Günlük kasası okunamıyor.");
  const yeniKasa = await kasaParolaDegistir(okuma.veri, eski, yeni);
  const sonuc = await k.veri.yaz(KASA_YOLU, yeniKasa, okuma.mtime);
  if (!sonuc.ok) throw new Error(sonuc.sebep === "cakisma" ? "Kasa o sırada değişti; yeniden dene." : sonuc.mesaj);
  set({ kasa: yeniKasa });
}

/* --- reading days ------------------------------------------------------------ */

async function gunOku(gun: string, anahtar: CryptoKey): Promise<Gun | null> {
  const okuma = await api().veri.oku<unknown>(gunYolu(gun));
  if (okuma.veri === null) return null;
  return gunCoz(anahtar, gun, gunDosyasiMi(okuma.veri) ? okuma.veri : null);
}

async function hepsiniYukle(): Promise<void> {
  const anahtar = get().anahtar;
  if (!anahtar) return;
  try {
    const adlar = await api().veri.listele(GUNLUK_KLASORU);
    const gunler: Record<string, Gun> = {};
    for (const ad of adlar) {
      const gun = dosyaAdindanGun(ad);
      if (!gun) continue;
      const g = await gunOku(gun, anahtar);
      if (g) gunler[gun] = g;
    }
    if (get().anahtar === anahtar) set({ gunler, yuklendi: true });
  } catch (e) {
    set({ hata: mesaj(e), yuklendi: true });
  }
}

/** Re-reads one day (after a write here or a change from sync). */
export async function gunuTazele(gun: string): Promise<void> {
  const anahtar = get().anahtar;
  if (!anahtar) return;
  const g = await gunOku(gun, anahtar);
  if (get().anahtar !== anahtar) return;
  const gunler = { ...get().gunler };
  if (g) gunler[gun] = g;
  else delete gunler[gun];
  set({ gunler });
}

/** A data-folder change: a day file reloads it, the vault re-checks the lock. */
export function disDegisim(yol: string): void {
  if (yol === KASA_YOLU) {
    if (get().durum !== "acik") void baslatIc();
    return;
  }
  if (!yol.startsWith(GUNLUK_KLASORU + "/")) return;
  const gun = dosyaAdindanGun(yol.slice(GUNLUK_KLASORU.length + 1));
  if (gun) void gunuTazele(gun);
}

/* --- writing --------------------------------------------------------------- */

/**
 * Read → change → write a day file, retried once if it changed in between.
 * `f` gets the current file and returns the new one, or null to delete it.
 */
async function gunDegistir(gun: string, f: (d: GunDosyasi) => GunDosyasi | null): Promise<void> {
  const k = api();
  const yol = gunYolu(gun);
  for (let deneme = 0; deneme < 3; deneme++) {
    const okuma = await k.veri.oku<unknown>(yol);
    const mevcut = gunDosyasiMi(okuma.veri) ? okuma.veri : bosGunDosyasi();
    const yeni = f(structuredClone(mevcut));
    if (yeni === null || gunBosMu(yeni)) {
      if (okuma.veri !== null) await k.veri.sil(yol);
      await gunuTazele(gun);
      return;
    }
    const sonuc = await k.veri.yaz(yol, yeni, okuma.mtime);
    if (sonuc.ok) {
      await gunuTazele(gun);
      return;
    }
    if (sonuc.sebep !== "cakisma") throw new Error(sonuc.mesaj);
  }
  throw new Error("Gün dosyası değişip duruyor; yeniden dene.");
}

function anahtarGerek(): CryptoKey {
  const a = get().anahtar;
  if (!a) throw new Error("Günlük kilitli.");
  return a;
}

/** Adds the entry, or replaces the one with the same id. */
export async function kayitYaz(gun: string, kayit: Kayit): Promise<void> {
  const sifreli = await kayitSifrele(anahtarGerek(), gun, kayit);
  await gunDegistir(gun, (d) => {
    const i = d.kayitlar.findIndex((x) => x.id === kayit.id);
    if (i >= 0) d.kayitlar[i] = sifreli;
    else d.kayitlar.push(sifreli);
    return d;
  });
}

export async function kayitSil(gun: string, id: string): Promise<void> {
  await gunDegistir(gun, (d) => {
    d.kayitlar = d.kayitlar.filter((x) => x.id !== id);
    return d;
  });
}

export async function olcumYaz(gun: string, olcum: Olcum): Promise<void> {
  const bos = olcum.ruh === null && olcum.enerji === null;
  const sifreli = bos ? null : await olcumSifrele(anahtarGerek(), gun, olcum);
  await gunDegistir(gun, (d) => {
    if (sifreli) d.olcum = sifreli;
    else delete d.olcum;
    return d;
  });
}
