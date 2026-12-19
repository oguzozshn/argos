/**
 * Günlük encryption, file layout and search: `node araclar/gunluk-test.mts`
 */

import {
  anahtarIceAl,
  anahtarKasayaUyar,
  base64,
  base64Coz,
  dosyaAdindanGun,
  etiketAyir,
  gunBosMu,
  gunCoz,
  gunYolu,
  kasaAc,
  kasaMi,
  kasaOlustur,
  kasaParolaDegistir,
  kayitCoz,
  kayitEslesir,
  kayitSifrele,
  olcumCoz,
  olcumSifrele,
  ozet,
  YanlisParola,
  yeniKayitId,
  type GunDosyasi,
  type Kayit,
} from "../src/ortak/gunluk.ts";
import { recordsFromFile } from "../src/ortak/sync-mapping.ts";

let passed = 0;
let failed = 0;
function eq(name: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) === JSON.stringify(expected)) {
    passed++;
    console.log(`  ✓ ${name}`);
  } else {
    failed++;
    console.log(`  ✗ ${name}: ${JSON.stringify(actual)} ≠ ${JSON.stringify(expected)}`);
  }
}
async function throws(name: string, f: () => Promise<unknown>, check: (e: unknown) => boolean = () => true): Promise<void> {
  try {
    await f();
    failed++;
    console.log(`  ✗ ${name}: did not throw`);
  } catch (e) {
    eq(name, check(e), true);
  }
}

// Few rounds keep the test fast; the real vault uses KDF_TEKRAR.
const TEKRAR = 1000;

console.log("vault");
const { kasa, ham } = await kasaOlustur("doğru at pil zımba", TEKRAR);
eq("vault has the expected shape", kasaMi(kasa), true);
eq("data key is 32 bytes", base64Coz(ham).length, 32);
eq("vault does not contain the data key", JSON.stringify(kasa).includes(ham), false);
eq("right passphrase unwraps the data key", await kasaAc(kasa, "doğru at pil zımba"), ham);
eq(
  "passphrase is NFC-normalized (decomposed ğ still opens)",
  await kasaAc(kasa, "doğru at pil zımba".normalize("NFD")),
  ham,
);
await throws("wrong passphrase throws YanlisParola", () => kasaAc(kasa, "yanlış"), (e) => e instanceof YanlisParola);
await throws("empty passphrase refused", () => kasaOlustur("", TEKRAR));

const yeniKasa = await kasaParolaDegistir(kasa, "doğru at pil zımba", "yeni parola");
eq("changed passphrase keeps the same data key", await kasaAc(yeniKasa, "yeni parola"), ham);
eq("changed passphrase uses a new salt", yeniKasa.kdf.tuz !== kasa.kdf.tuz, true);
await throws("old passphrase no longer opens it", () => kasaAc(yeniKasa, "doğru at pil zımba"), (e) => e instanceof YanlisParola);
await throws("changing with a wrong old passphrase fails", () => kasaParolaDegistir(kasa, "x", "y"), (e) => e instanceof YanlisParola);
const tampered = { ...kasa, anahtar: { ...kasa.anahtar, veri: base64(base64Coz(kasa.anahtar.veri).map((b, i) => (i === 0 ? b ^ 1 : b))) } };
await throws("tampered vault does not open", () => kasaAc(tampered, "doğru at pil zımba"), (e) => e instanceof YanlisParola);

console.log("entries");
const anahtar = await anahtarIceAl(ham);
eq("remembered key fits its vault", await anahtarKasayaUyar(anahtar, kasa), true);
eq("remembered key still fits after a passphrase change", await anahtarKasayaUyar(anahtar, yeniKasa), true);
const digerKasa = (await kasaOlustur("doğru at pil zımba", TEKRAR)).kasa;
eq("a key from another vault does not fit", await anahtarKasayaUyar(anahtar, digerKasa), false);
const gun = "2026-12-19";
const kayit: Kayit = {
  id: "g-1",
  zaman: "2026-12-19T21:04",
  baslik: "Akşam",
  metin: "Bugün **iyi** geçti.\n\n- yürüyüş\n- kitap",
  etiketler: ["aile", "okul"],
};
const sifreli = await kayitSifrele(anahtar, gun, kayit);
eq("id stays plain for sync", sifreli.id, "g-1");
const disk = JSON.stringify(sifreli);
eq("no plain text on disk", ["Akşam", "iyi", "yürüyüş", "aile", "21:04"].some((s) => disk.includes(s)), false);
eq("round trip", await kayitCoz(anahtar, gun, sifreli), kayit);
const sifreli2 = await kayitSifrele(anahtar, gun, kayit);
eq("same entry encrypts differently each time (fresh nonce)", sifreli2.veri !== sifreli.veri && sifreli2.iv !== sifreli.iv, true);
await throws("entry moved to another day fails", () => kayitCoz(anahtar, "2026-12-20", sifreli));
await throws("entry with a changed id fails", () => kayitCoz(anahtar, gun, { ...sifreli, id: "g-2" }));
const baskaAnahtar = await anahtarIceAl((await kasaOlustur("başka", TEKRAR)).ham);
await throws("another key fails", () => kayitCoz(baskaAnahtar, gun, sifreli));
await throws("over-long text is refused", () => kayitSifrele(anahtar, gun, { ...kayit, metin: "a".repeat(100_001) }));
const duzenli = { ...kayit, duzenlendi: "2026-12-19T22:00" };
eq("edit time round trips", await kayitCoz(anahtar, gun, await kayitSifrele(anahtar, gun, duzenli)), duzenli);

console.log("mood and energy");
const olcum = await olcumSifrele(anahtar, gun, { ruh: 4, enerji: 2 });
eq("mood round trip", await olcumCoz(anahtar, gun, olcum), { ruh: 4, enerji: 2 });
eq("out-of-range scores become null", await olcumCoz(anahtar, gun, await olcumSifrele(anahtar, gun, { ruh: 9, enerji: 0 })), {
  ruh: null,
  enerji: null,
});
await throws("mood moved to another day fails", () => olcumCoz(anahtar, "2026-12-18", olcum));

console.log("day files");
const k2: Kayit = { ...kayit, id: "g-0", zaman: "2026-12-19T08:15", baslik: "", etiketler: [] };
const dosya: GunDosyasi = {
  v: 1,
  olcum,
  kayitlar: [sifreli, await kayitSifrele(anahtar, gun, k2), await kayitSifrele(baskaAnahtar, gun, { ...kayit, id: "g-x" })],
};
const cozulen = await gunCoz(anahtar, gun, dosya);
eq("entries sorted by time", cozulen.kayitlar.map((k) => k.id), ["g-0", "g-1"]);
eq("unreadable entries are counted, not dropped", cozulen.okunamayan, 1);
eq("day mood decrypted", cozulen.olcum, { ruh: 4, enerji: 2 });
eq("missing day file decrypts to an empty day", await gunCoz(anahtar, gun, null), {
  gun,
  olcum: { ruh: null, enerji: null },
  kayitlar: [],
  okunamayan: 0,
});
eq("empty day is deletable", gunBosMu({ v: 1, kayitlar: [] }), true);
eq("a day with only a mood is kept", gunBosMu({ v: 1, olcum, kayitlar: [] }), false);
eq("day path", gunYolu(gun), "gunluk/2026-12-19.json");
eq("file name to day", dosyaAdindanGun("2026-12-19.json"), "2026-12-19");
eq("vault file is not a day", dosyaAdindanGun("kasa.json"), null);

const kayitlar = recordsFromFile(gunYolu(gun), dosya as unknown as Parameters<typeof recordsFromFile>[1]);
eq(
  "sync splits a day into one record per entry",
  Object.values(kayitlar).filter((r) => r.collection === "file.item").map((r) => r.recordId).sort(),
  ["gunluk/2026-12-19.json#kayitlar#g-0", "gunluk/2026-12-19.json#kayitlar#g-1", "gunluk/2026-12-19.json#kayitlar#g-x"],
);
const idler = new Set(Array.from({ length: 200 }, () => yeniKayitId()));
eq("entry ids are unique", idler.size, 200);
eq("entry ids fit in a sync record id", [...idler].every((id) => (gunYolu(gun) + "#kayitlar#" + id).length <= 128), true);

console.log("tags and search");
eq("tags: split, trim, lower case, no #, no repeats", etiketAyir("İş, #okul  aile,iş\nAİLE"), ["iş", "okul", "aile"]);
eq("tags: empty", etiketAyir(" , ,"), []);
eq("search: empty query matches", kayitEslesir(kayit, ""), true);
eq("search: every word must match", kayitEslesir(kayit, "iyi kitap"), true);
eq("search: a missing word fails", kayitEslesir(kayit, "iyi deniz"), false);
eq("search: plain letters find Turkish ones", kayitEslesir(kayit, "yuruyus"), true);
eq("search: title counts", kayitEslesir(kayit, "AKŞAM"), true);
eq("search: tag text counts", kayitEslesir(kayit, "okul"), true);
eq("search: chosen tags must all be on the entry", kayitEslesir(kayit, "", ["aile", "okul"]), true);
eq("search: a missing chosen tag fails", kayitEslesir(kayit, "", ["aile", "iş"]), false);
eq("summary drops Markdown marks", ozet(kayit, ""), "Bugün iyi geçti. yürüyüş kitap");
const uzun: Kayit = { ...kayit, metin: "x ".repeat(100) + "aradığım cümle burada" + " y".repeat(100) };
eq("summary starts near the match", ozet(uzun, "aradigim").startsWith("…") && ozet(uzun, "aradigim").includes("aradığım"), true);

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
