/**
 * Günlük (journal): file layout, end-to-end encryption and search.
 *
 * Pure WebCrypto, no Node, Electron or DOM imports: the same code runs in the
 * desktop renderer, the phone's WebView and the Node tests.
 *
 * Layout in the data folder:
 * - `gunluk/kasa.json`: the vault. A random 256-bit data key, wrapped
 *   (AES-256-GCM) with a key derived from the passphrase (PBKDF2-SHA256).
 *   Changing the passphrase rewraps the data key; entries stay as they are.
 * - `gunluk/YYYY-MM-DD.json`: one file per day. The date is the only plain
 *   fact. The day's mood and energy and every entry (time, title, text, tags)
 *   are AES-256-GCM ciphertext. Entries are an array of objects with ids, so
 *   sync keeps entries written the same day on two devices (`file.item`).
 *
 * Every ciphertext carries the day (and the entry id) as additional data, so
 * an entry moved to another day or id fails to decrypt instead of showing up
 * in the wrong place.
 */

// Explicit .ts extension: this file also runs under plain Node (araclar/gunluk-test.mts).
import { plain } from "./hobi-ara.ts";

export const GUNLUK_KLASORU = "gunluk";
export const KASA_YOLU = "gunluk/kasa.json";

/** PBKDF2 rounds: OWASP's 2023 figure for PBKDF2-HMAC-SHA256. */
export const KDF_TEKRAR = 600_000;

/** Plain text limit per entry, so one entry stays far below a sync record's size limit. */
export const EN_UZUN_METIN = 100_000;

const KASA_AAD = "argos-gunluk-kasa-v1";
const KONTROL_AAD = "argos-gunluk-kontrol-v1";
const KONTROL_METNI = "argos-gunluk";
const GUN_DESENI = /^\d{4}-\d{2}-\d{2}$/;
const DOSYA_DESENI = /^(\d{4}-\d{2}-\d{2})\.json$/;

/* --- types ---------------------------------------------------------------- */

export interface Sifreli {
  /** 12-byte nonce, base64. */
  iv: string;
  /** Ciphertext with the GCM tag, base64. */
  veri: string;
}

export interface Kasa {
  v: 1;
  kdf: { ad: "PBKDF2-SHA256"; tekrar: number; tuz: string };
  /** The data key, wrapped with the passphrase key. */
  anahtar: Sifreli;
  /**
   * A fixed text encrypted with the data key. A device that remembers a key
   * checks it against this, so a key from another vault (another data
   * folder, a vault made again) is noticed and the passphrase asked for.
   */
  kontrol: Sifreli;
}

/** An entry as the user sees it. */
export interface Kayit {
  id: string;
  /** Local time the entry was created: "2026-12-19T21:04". */
  zaman: string;
  baslik: string;
  /** Markdown. */
  metin: string;
  etiketler: string[];
  /** Local time of the last edit, if it was edited. */
  duzenlendi?: string;
}

export interface SifreliKayit extends Sifreli {
  id: string;
}

/** The day's mood and energy, 1–5 each; null when not given. */
export interface Olcum {
  ruh: number | null;
  enerji: number | null;
}

export interface GunDosyasi {
  v: 1;
  olcum?: Sifreli;
  kayitlar: SifreliKayit[];
}

/** A decrypted day. */
export interface Gun {
  gun: string;
  olcum: Olcum;
  kayitlar: Kayit[];
  /** Entries that failed to decrypt (another key, damaged); kept on disk untouched. */
  okunamayan: number;
}

export class YanlisParola extends Error {
  constructor() {
    super("Parola yanlış.");
    this.name = "YanlisParola";
  }
}

/* --- encoding --------------------------------------------------------------- */

function cryptoApi(): Crypto {
  const c = globalThis.crypto;
  if (!c?.subtle) throw new Error("Bu ortamda şifreleme (WebCrypto) yok.");
  return c;
}

export function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

export function base64Coz(b64: string): Uint8Array<ArrayBuffer> {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

const metinBayt = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

function rastgele(n: number): Uint8Array<ArrayBuffer> {
  const b = new Uint8Array(n);
  cryptoApi().getRandomValues(b);
  return b;
}

/* --- low-level AES-GCM ----------------------------------------------------- */

async function sifrele(anahtar: CryptoKey, duz: Uint8Array<ArrayBuffer>, aad: string): Promise<Sifreli> {
  const iv = rastgele(12);
  const ct = await cryptoApi().subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: metinBayt(aad) },
    anahtar,
    duz,
  );
  return { iv: base64(iv), veri: base64(new Uint8Array(ct)) };
}

async function coz(anahtar: CryptoKey, s: Sifreli, aad: string): Promise<Uint8Array> {
  const pt = await cryptoApi().subtle.decrypt(
    { name: "AES-GCM", iv: base64Coz(s.iv), additionalData: metinBayt(aad) },
    anahtar,
    base64Coz(s.veri),
  );
  return new Uint8Array(pt);
}

async function paroladanAnahtar(parola: string, tuz: Uint8Array<ArrayBuffer>, tekrar: number): Promise<CryptoKey> {
  const c = cryptoApi().subtle;
  const temel = await c.importKey("raw", metinBayt(parola.normalize("NFC")), "PBKDF2", false, ["deriveKey"]);
  return c.deriveKey(
    { name: "PBKDF2", hash: "SHA-256", salt: tuz, iterations: tekrar },
    temel,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Imports the raw data key (base64) the device remembers. Not extractable again. */
export function anahtarIceAl(ham: string): Promise<CryptoKey> {
  return cryptoApi().subtle.importKey("raw", base64Coz(ham), { name: "AES-GCM" }, false, [
    "encrypt",
    "decrypt",
  ]);
}

/* --- vault ------------------------------------------------------------------- */

export function kasaMi(v: unknown): v is Kasa {
  if (typeof v !== "object" || v === null) return false;
  const k = v as Partial<Kasa>;
  return (
    k.v === 1 &&
    k.kdf?.ad === "PBKDF2-SHA256" &&
    typeof k.kdf.tekrar === "number" &&
    typeof k.kdf.tuz === "string" &&
    typeof k.anahtar?.iv === "string" &&
    typeof k.anahtar.veri === "string" &&
    typeof k.kontrol?.iv === "string" &&
    typeof k.kontrol.veri === "string"
  );
}

async function sar(
  parola: string,
  ham: Uint8Array<ArrayBuffer>,
  tekrar: number,
  kontrol: Sifreli,
): Promise<Kasa> {
  const tuz = rastgele(16);
  const kek = await paroladanAnahtar(parola, tuz, tekrar);
  return {
    v: 1,
    kdf: { ad: "PBKDF2-SHA256", tekrar, tuz: base64(tuz) },
    anahtar: await sifrele(kek, ham, KASA_AAD),
    kontrol,
  };
}

/** Whether a data key belongs to this vault. */
export async function anahtarKasayaUyar(anahtar: CryptoKey, kasa: Kasa): Promise<boolean> {
  try {
    return new TextDecoder().decode(await coz(anahtar, kasa.kontrol, KONTROL_AAD)) === KONTROL_METNI;
  } catch {
    return false;
  }
}

/**
 * A new vault with a fresh data key. Returns the vault to write and the raw
 * data key (base64) for the device to remember.
 */
export async function kasaOlustur(
  parola: string,
  tekrar: number = KDF_TEKRAR,
): Promise<{ kasa: Kasa; ham: string }> {
  if (!parola) throw new Error("Parola boş olamaz.");
  const ham = rastgele(32);
  const kontrol = await sifrele(await anahtarIceAl(base64(ham)), metinBayt(KONTROL_METNI), KONTROL_AAD);
  return { kasa: await sar(parola, ham, tekrar, kontrol), ham: base64(ham) };
}

/** Unwraps the data key; throws `YanlisParola` when the passphrase does not open the vault. */
export async function kasaAc(kasa: Kasa, parola: string): Promise<string> {
  const kek = await paroladanAnahtar(parola, base64Coz(kasa.kdf.tuz), kasa.kdf.tekrar);
  try {
    return base64(await coz(kek, kasa.anahtar, KASA_AAD));
  } catch {
    throw new YanlisParola();
  }
}

/** The same data key under a new passphrase (and a new salt). */
export async function kasaParolaDegistir(
  kasa: Kasa,
  eski: string,
  yeni: string,
  tekrar: number = kasa.kdf.tekrar,
): Promise<Kasa> {
  if (!yeni) throw new Error("Yeni parola boş olamaz.");
  const ham = await kasaAc(kasa, eski);
  return sar(yeni, base64Coz(ham), tekrar, kasa.kontrol);
}

/* --- days and entries ------------------------------------------------------ */

export const gunYolu = (gun: string): string => `${GUNLUK_KLASORU}/${gun}.json`;

/** "2026-12-19.json" → "2026-12-19"; null for anything else (the vault, stray files). */
export function dosyaAdindanGun(ad: string): string | null {
  return DOSYA_DESENI.exec(ad)?.[1] ?? null;
}

export const gecerliGun = (gun: string): boolean => GUN_DESENI.test(gun);

const kayitAad = (gun: string, id: string): string => `argos-gunluk:${gun}:kayit:${id}`;
const olcumAad = (gun: string): string => `argos-gunluk:${gun}:olcum`;

export function bosGunDosyasi(): GunDosyasi {
  return { v: 1, kayitlar: [] };
}

export function gunDosyasiMi(v: unknown): v is GunDosyasi {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Partial<GunDosyasi>;
  return Array.isArray(d.kayitlar);
}

/** A stored entry's content: everything but the id, which stays outside for sync. */
type KayitIcerigi = Omit<Kayit, "id">;

export async function kayitSifrele(anahtar: CryptoKey, gun: string, k: Kayit): Promise<SifreliKayit> {
  if (k.metin.length > EN_UZUN_METIN) {
    throw new Error(`Kayıt çok uzun (en fazla ${EN_UZUN_METIN.toLocaleString("tr-TR")} karakter).`);
  }
  const icerik: KayitIcerigi = {
    zaman: k.zaman,
    baslik: k.baslik,
    metin: k.metin,
    etiketler: k.etiketler,
    ...(k.duzenlendi ? { duzenlendi: k.duzenlendi } : {}),
  };
  const s = await sifrele(anahtar, metinBayt(JSON.stringify(icerik)), kayitAad(gun, k.id));
  return { id: k.id, ...s };
}

export async function kayitCoz(anahtar: CryptoKey, gun: string, s: SifreliKayit): Promise<Kayit> {
  const icerik = JSON.parse(new TextDecoder().decode(await coz(anahtar, s, kayitAad(gun, s.id)))) as Partial<KayitIcerigi>;
  return {
    id: s.id,
    zaman: typeof icerik.zaman === "string" ? icerik.zaman : `${gun}T00:00`,
    baslik: typeof icerik.baslik === "string" ? icerik.baslik : "",
    metin: typeof icerik.metin === "string" ? icerik.metin : "",
    etiketler: Array.isArray(icerik.etiketler) ? icerik.etiketler.filter((e): e is string => typeof e === "string") : [],
    ...(typeof icerik.duzenlendi === "string" ? { duzenlendi: icerik.duzenlendi } : {}),
  };
}

const puan = (v: unknown): number | null =>
  typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 5 ? v : null;

export async function olcumSifrele(anahtar: CryptoKey, gun: string, o: Olcum): Promise<Sifreli> {
  return sifrele(anahtar, metinBayt(JSON.stringify({ ruh: puan(o.ruh), enerji: puan(o.enerji) })), olcumAad(gun));
}

export async function olcumCoz(anahtar: CryptoKey, gun: string, s: Sifreli): Promise<Olcum> {
  const o = JSON.parse(new TextDecoder().decode(await coz(anahtar, s, olcumAad(gun)))) as Partial<Olcum>;
  return { ruh: puan(o.ruh), enerji: puan(o.enerji) };
}

export const bosOlcum = (): Olcum => ({ ruh: null, enerji: null });

/** Decrypts a day file. Entries that fail to decrypt are counted, never dropped from disk. */
export async function gunCoz(anahtar: CryptoKey, gun: string, d: GunDosyasi | null): Promise<Gun> {
  const sonuc: Gun = { gun, olcum: bosOlcum(), kayitlar: [], okunamayan: 0 };
  if (!d) return sonuc;
  if (d.olcum) {
    try {
      sonuc.olcum = await olcumCoz(anahtar, gun, d.olcum);
    } catch {
      sonuc.okunamayan++;
    }
  }
  for (const s of d.kayitlar) {
    try {
      sonuc.kayitlar.push(await kayitCoz(anahtar, gun, s));
    } catch {
      sonuc.okunamayan++;
    }
  }
  sonuc.kayitlar.sort((a, b) => a.zaman.localeCompare(b.zaman) || a.id.localeCompare(b.id));
  return sonuc;
}

/** Whether a day file holds nothing worth keeping (it can be deleted). */
export const gunBosMu = (d: GunDosyasi): boolean => d.kayitlar.length === 0 && !d.olcum;

export function yeniKayitId(): string {
  return "g-" + Date.now().toString(36) + "-" + base64(rastgele(6)).replace(/[^a-zA-Z0-9]/g, "").slice(0, 6);
}

/* --- tags and search -------------------------------------------------------- */

const kucult = (s: string): string => s.toLocaleLowerCase("tr-TR");

/**
 * Tags are single words: "İş, #okul  aile,iş" → ["iş", "okul", "aile"].
 * Commas or spaces separate them; lower case, no "#", no repeats.
 */
export function etiketAyir(metin: string): string[] {
  const out: string[] = [];
  for (const parca of metin.split(/[,\s]+/)) {
    const e = kucult(parca.replace(/^#+/, ""));
    if (e && !out.includes(e)) out.push(e);
  }
  return out;
}

/**
 * Whether an entry matches a search: every word of the query appears in the
 * title, the text or a tag, and every chosen tag is on the entry. Turkish
 * letters match their plain forms, as in Hobiler: "seker" finds "Şeker".
 */
export function kayitEslesir(k: Kayit, sorgu: string, etiketler: readonly string[] = []): boolean {
  for (const e of etiketler) if (!k.etiketler.includes(e)) return false;
  const kelimeler = plain(sorgu).split(/\s+/).filter(Boolean);
  if (kelimeler.length === 0) return true;
  const metin = plain(`${k.baslik}\n${k.metin}\n${k.etiketler.join(" ")}`);
  return kelimeler.every((w) => metin.includes(w));
}

/** A short plain-text piece of the entry around the first match, for result lists. */
export function ozet(k: Kayit, sorgu: string, uzunluk = 140): string {
  const duz = k.metin.replace(/[#>*_`~[\]()-]+/g, " ").replace(/\s+/g, " ").trim();
  // plain() keeps the length of Turkish text, so its positions fit `duz`.
  const ilk = plain(sorgu).split(/\s+/).find(Boolean);
  const yer = ilk ? plain(duz).indexOf(ilk) : -1;
  const bas = yer > 40 ? yer - 40 : 0;
  const parca = duz.slice(bas, bas + uzunluk);
  return (bas > 0 ? "…" : "") + parca + (bas + uzunluk < duz.length ? "…" : "");
}
