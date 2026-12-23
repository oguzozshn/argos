/**
 * Telegram botu çekirdeği testi: `node araclar/bot-testi.mts`
 *
 * Ağ yok, dosya yok: komut çözme, görünüm, kuyruk uygulama ve mesaj metni
 * uydurma haftayla sınanıyor.
 */

import {
  KOMUTLAR,
  YARDIM_METNI,
  anlikKur,
  hatirlatmaMesaji,
  planTaze,
  yaklasanSlotlar,
  durumKaydiniUygula,
  kuyrukOnayi,
  alanEsle,
  gunMesaji,
  kapatCevabi,
  kapatCoz,
  komutCoz,
  notKaydiniUygula,
  slotKaydiniUygula,
  tarihSozcugu,
  type AnlikSlot,
  type KuyrukKaydi,
} from "../src/ortak/bot.ts";
import type { Hafta } from "../src/ortak/plan.ts";
import type { TodoistGorev } from "../src/ortak/tipler.ts";

let gecen = 0;
let kalan = 0;

function kontrol(ad: string, kosul: unknown, ek = ""): void {
  if (kosul) {
    gecen++;
    console.log(`  ✓ ${ad}`);
  } else {
    kalan++;
    console.log(`  ✗ ${ad}${ek ? " — " + ek : ""}`);
  }
}

const esit = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// 2026-09-19 Cumartesi. Hafta 14–20 Eylül.
const BUGUN = "2026-09-19";

const hafta = (): Hafta => ({
  hafta: 38,
  yil: 2026,
  baslik: "Hafta 38",
  gunler: [1, 2, 3, 4, 5, 6, 7].map((no) => ({
    no,
    ad: "",
    tarih: "",
    isoTarih: `2026-09-${String(13 + no).padStart(2, "0")}`,
  })),
  slotlar: [
    { id: "W38-D6-19", gun: 6, saat: "19:00", sureDk: 60, alan: "Tez", konu: "Literatür", durum: "planli" },
    { id: "W38-D6-09", gun: 6, saat: "09:00", sureDk: 90, alan: "Spor", konu: "", durum: "yapildi" },
    { id: "W38-D6-14", gun: 6, saat: "14:00", sureDk: 60, alan: "Tez", konu: "Taşınan", durum: "tasindi" },
    { id: "W38-D7-10", gun: 7, saat: "10:00", sureDk: 60, alan: "Tez", konu: "Yazım", durum: "planli" },
  ],
  kullanilmisIdler: ["W38-D6-19", "W38-D6-09", "W38-D6-14", "W38-D7-10", "W38-D6-16"],
  gunlukAliskanliklar: [
    { ad: "Okuma", gunler: { "6": true } },
    { ad: "İngilizce", beklenenGunler: [1, 3, 5] },
    { ad: "Yürüyüş", beklenenGunler: null },
  ],
});

console.log("\ntarih sözcükleri");
kontrol("bugün", tarihSozcugu("bugün", BUGUN) === BUGUN);
kontrol("yarin (şapkasız)", tarihSozcugu("yarin", BUGUN) === "2026-09-20");
kontrol("cmt bugünse bugün", tarihSozcugu("cmt", BUGUN) === BUGUN);
kontrol("pzt en yakın pazartesi", tarihSozcugu("Pzt", BUGUN) === "2026-09-21");
kontrol("Çarşamba büyük harfle", tarihSozcugu("Çarşamba", BUGUN) === "2026-09-23");
kontrol("25.09", tarihSozcugu("25.09", BUGUN) === "2026-09-25");
kontrol("geçmiş GG.AA gelecek yıla", tarihSozcugu("01.02", BUGUN) === "2027-02-01");
kontrol("olmayan gün", tarihSozcugu("31.02", BUGUN) === null);
kontrol("rastgele sözcük", tarihSozcugu("toplantı", BUGUN) === null);

console.log("\nkomutlar");
kontrol("/bugun", esit(komutCoz("/bugun", BUGUN), { tur: "bugun" }));
kontrol("/bugün@ArgosBot", esit(komutCoz("/bugün@ArgosBot", BUGUN), { tur: "bugun" }));
kontrol("/yarin artık bilinmiyor", komutCoz("/yarin", BUGUN).tur === "hata");
kontrol("/gun artık bilinmiyor", komutCoz("/gun cuma", BUGUN).tur === "hata");
kontrol("düz metin Todoist'e", esit(komutCoz("süt al yarın", BUGUN), { tur: "todoist", metin: "süt al yarın" }));
kontrol("/not", esit(komutCoz("/not  faturayı sor ", BUGUN), { tur: "not", metin: "faturayı sor" }));
kontrol("/not boş hata", komutCoz("/not", BUGUN).tur === "hata");
kontrol("/start yardım", komutCoz("/start", BUGUN).tur === "yardim");
kontrol("/kapat", esit(komutCoz("/kapat  evden çık ", BUGUN), { tur: "kapat", metin: "evden çık" }));
kontrol("/kapat boş hata", komutCoz("/kapat", BUGUN).tur === "hata");
kontrol("bilinmeyen komut", komutCoz("/xyz", BUGUN).tur === "hata");

kontrol(
  "/ekle tam biçim",
  esit(komutCoz("/ekle yarın 16:00 Tez okuma 90dk #tez", BUGUN), {
    tur: "slot",
    tarih: "2026-09-20",
    saat: "16:00",
    sureDk: 90,
    alan: "tez",
    konu: "Tez okuma",
  }),
);
kontrol(
  "/ekle günsüz, süresiz",
  esit(komutCoz("/ekle 9:30 Koşu", BUGUN), {
    tur: "slot",
    tarih: BUGUN,
    saat: "09:30",
    sureDk: 60,
    alan: null,
    konu: "Koşu",
  }),
);
kontrol(
  "/ekle gün adı, alan süreden önce",
  esit(komutCoz("/ekle pzt 18:00 Sunum hazırla #İş 1.5sa", BUGUN), {
    tur: "slot",
    tarih: "2026-09-21",
    saat: "18:00",
    sureDk: 90,
    alan: "İş",
    konu: "Sunum hazırla",
  }),
);
const cumaKonu = komutCoz("/ekle 10:00 Cuma sunumu", BUGUN);
kontrol("konudaki gün adı tarihe dönmez", cumaKonu.tur === "slot" && cumaKonu.konu === "Cuma sunumu" && cumaKonu.tarih === BUGUN);
kontrol("/ekle saatten sonraki gün adı konuya kalır", (() => { const c = komutCoz("/ekle 18:00 pzt x", BUGUN); return c.tur === "slot" && c.tarih === BUGUN && c.konu === "pzt x"; })());
kontrol("/ekle saatsiz hata", komutCoz("/ekle yarın Tez", BUGUN).tur === "hata");
kontrol("/ekle konusuz hata", komutCoz("/ekle yarın 16:00 30dk", BUGUN).tur === "hata");
kontrol("/ekle 25:00 saat değil", komutCoz("/ekle 25:00 x", BUGUN).tur === "hata");

console.log("\ngörünüm");
const anlik = anlikKur(
  [{ veri: hafta() }],
  BUGUN,
  { maddeler: [{ id: "h1", metin: "Anneyi ara", eklendi: BUGUN }], gunlukAdet: 3 },
  "2026-09-19T06:00:00.000Z",
);
kontrol("yalnız dosyadaki günler (Cmt, Paz)", esit(Object.keys(anlik.gunler), ["2026-09-19", "2026-09-20"]));
const cmt = anlik.gunler["2026-09-19"]!;
kontrol("taşınan slot yok, saate göre sıralı", esit(cmt.slotlar.map((s) => s.saat), ["09:00", "19:00"]));
kontrol(
  "alışkanlık beklentisi (İngilizce Cmt'de yok)",
  esit(cmt.aliskanliklar, [
    { ad: "Okuma", yapildi: true },
    { ad: "Yürüyüş", yapildi: false },
  ]),
);
kontrol("Hatırla seçimi", esit(cmt.hatirla, ["Anneyi ara"]));

console.log("\nslot uygulama");
const k = (o: Partial<Extract<KuyrukKaydi, { tur: "slot" }>>): Extract<KuyrukKaydi, { tur: "slot" }> => ({
  id: "q1",
  tur: "slot",
  zaman: "2026-09-19T07:00:00.000Z",
  tarih: BUGUN,
  saat: "16:00",
  sureDk: 60,
  alan: null,
  konu: "Deneme",
  ...o,
});
const ALANLAR = ["Tez", "Spor", "İngilizce"];

const r1 = slotKaydiniUygula(hafta(), k({}), ALANLAR);
kontrol("eklendi", r1.tur === "eklendi");
if (r1.tur === "eklendi") {
  const yeni = r1.veri.slotlar.at(-1)!;
  kontrol("kullanılmış kimlik atlanır (W38-D6-16 → b)", yeni.id === "W38-D6-16b", yeni.id);
  kontrol("kimlik listeye yazılır", r1.veri.kullanilmisIdler!.includes("W38-D6-16b"));
  kontrol("varsayılan alan ilk alan", yeni.alan === "Tez");
  kontrol("çakışma yok, not yok", r1.not === undefined, r1.not);
  kontrol("yeniden gelen kayıt eklenmez", slotKaydiniUygula(r1.veri, k({ konu: " deneme " }), ALANLAR).tur === "zatenVar");
}

const r2 = slotKaydiniUygula(hafta(), k({ saat: "18:30", alan: "ing" }), ALANLAR);
kontrol("alan ön ekle eşlenir", r2.tur === "eklendi" && r2.veri.slotlar.at(-1)!.alan === "İngilizce");
kontrol("çakışma not olarak", r2.tur === "eklendi" && (r2.not ?? "").includes("19:00 Literatür"), r2.tur === "eklendi" ? r2.not : "");
const r3 = slotKaydiniUygula(hafta(), k({ saat: "13:30", alan: "yok" }), ALANLAR);
kontrol(
  "bilinmeyen alan varsayılana düşer, taşınan slot çakışma sayılmaz",
  r3.tur === "eklendi" && r3.veri.slotlar.at(-1)!.alan === "Tez" && r3.not === '"yok" diye bir alan yok, Tez kullanıldı',
  r3.tur === "eklendi" ? r3.not : "",
);
kontrol("haftada olmayan gün reddedilir", slotKaydiniUygula(hafta(), k({ tarih: "2026-09-21" }), ALANLAR).tur === "reddet");
kontrol("alanEsle belirsiz ön ek", alanEsle("s", ["Spor", "Sanat"]) === null);

console.log("\nnot uygulama");
const n = (metin: string): Extract<KuyrukKaydi, { tur: "not" }> => ({
  id: "q2",
  tur: "not",
  zaman: "2026-09-19T07:00:00.123Z",
  metin,
});
const d1 = notKaydiniUygula(null, n("faturayı sor"), BUGUN);
kontrol("dosya yokken eklenir", d1.tur === "eklendi" && d1.veri.maddeler.length === 1);
if (d1.tur === "eklendi") {
  kontrol("kimlik kayıt zamanından", d1.veri.maddeler[0]!.id === "h-20260919070000123", d1.veri.maddeler[0]!.id);
  kontrol("aynı metin tekrar eklenmez", notKaydiniUygula(d1.veri, n("faturayı sor"), BUGUN).tur === "zatenVar");
  const d2 = notKaydiniUygula(d1.veri, n("başka"), BUGUN);
  kontrol("aynı zamana ek harf", d2.tur === "eklendi" && d2.veri.maddeler[1]!.id === "h-20260919070000123a");
}

console.log("\ndurum işareti");
const dk = (slotId: string, durum = "yapildi"): Extract<KuyrukKaydi, { tur: "durum" }> => ({
  id: "q3", tur: "durum", zaman: "2026-09-19T08:00:00.000Z", tarih: BUGUN, slotId, durum, ad: "19:00 Literatür",
});
const du = durumKaydiniUygula(hafta(), dk("W38-D6-19"));
kontrol("slot yapıldı olur, başkasına dokunulmaz", du.tur === "eklendi" && du.veri.slotlar[0]!.durum === "yapildi" && du.veri.slotlar[1]!.durum === "yapildi");
kontrol("zaten o durumdaysa yazma yok", durumKaydiniUygula(du.tur === "eklendi" ? du.veri : hafta(), dk("W38-D6-19")).tur === "zatenVar");
kontrol("olmayan slot reddedilir", durumKaydiniUygula(hafta(), dk("yok")).tur === "reddet");
kontrol("onay metni", kuyrukOnayi(dk("W38-D6-19"), BUGUN).includes("19:00 Literatür"));

console.log("\nhatırlatma");
const hg = anlik.gunler[BUGUN]!;
kontrol("pencere dışındaki slot yok", yaklasanSlotlar(hg, 8 * 60 + 55, 70).length === 0);
kontrol("pencere içindeki planlı slot gelir", yaklasanSlotlar(hg, 18 * 60 + 55, 10).map((y) => y.slot.saat).join() === "19:00");
kontrol("geçmiş saat hatırlatılmaz", yaklasanSlotlar(hg, 9 * 60 + 30, 600).every((y) => y.slot.saat > "09:30"));
kontrol("yapılmış slot hatırlatılmaz", yaklasanSlotlar(hg, 8 * 60, 120).every((y) => y.slot.durum === "planli"));
kontrol("işaretlenen elenir", yaklasanSlotlar(hg, 18 * 60, 120, new Set(["W38-D6-19"])).length === 0);
const yk = yaklasanSlotlar(hg, 18 * 60 + 52, 15)[0]!;
kontrol("mesaj: saat, konu, kalan, süre", hatirlatmaMesaji(yk).includes("19:00") && hatirlatmaMesaji(yk).includes("8 dk sonra") && hatirlatmaMesaji(yk).includes("1 sa"), hatirlatmaMesaji(yk));
kontrol("bayat plan hatırlatmaz", !planTaze({ guncellendi: "2026-09-10T06:00:00.000Z", gunler: {} }, Date.parse("2026-09-19T06:00:00.000Z")));
kontrol("taze plan hatırlatır", planTaze(anlik, Date.parse("2026-09-19T12:00:00.000Z")));
kontrol("plan yoksa hatırlatma yok", !planTaze(null, Date.now()));

console.log("\nmesaj");
const gorev = (o: Partial<TodoistGorev>): TodoistGorev => ({
  id: "t",
  icerik: "Görev",
  aciklama: "",
  projeId: "p",
  tarih: BUGUN,
  tarihMetni: null,
  tekrarli: false,
  oncelik: 1,
  etiketler: [],
  altGorev: false,
  ...o,
});
const mesaj = gunMesaji(
  BUGUN,
  BUGUN,
  anlik,
  [k({ saat: "12:00", konu: "Bekleyen" }), n("not bekliyor"), dk("W38-D6-19")],
);
kontrol("başlık", mesaj.startsWith("<b>☀️ Cumartesi 19 Eylül</b>"), mesaj.split("\n")[0]);
kontrol("bekleyen slot saatine göre araya girer", /09:00[\s\S]*⏳ 12:00  Bekleyen[\s\S]*19:00/.test(mesaj));
kontrol("Görevler bölümü yok", !mesaj.includes("Görevler"));
kontrol("bekleyen not", mesaj.includes("⏳ not bekliyor"));
kontrol("Telegram'dan işaretlenen slot ⏳ ile ☑", mesaj.includes("☑⏳ 19:00"));
kontrol("güncelleme satırı İstanbul saatiyle", mesaj.includes("Plan son güncelleme: bugün 09:00"));
const bos = gunMesaji("2026-09-22", BUGUN, anlik, []);
kontrol("plan yoksa söylenir", bos.includes("Bu günün planı yüklenmemiş."));
kontrol("başka gün ☀️ almaz", !bos.startsWith("<b>☀️"));
kontrol("anlık hiç yoksa", gunMesaji(BUGUN, BUGUN, null, []).includes("Argos henüz plan göndermedi."));
const gecmisli = anlikKur([{ veri: hafta() }], "2026-09-20", null, "2026-09-20T06:00:00.000Z", 14, 7);
kontrol(
  "geçmiş 7 gün de görünümde (dosyadakiler)",
  esit(Object.keys(gecmisli.gunler), ["2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18", "2026-09-19", "2026-09-20"]),
);

console.log("\n/kapat hedefi");
const aslot = (o: Partial<AnlikSlot>): AnlikSlot => ({
  id: "s1", saat: "15:00", sureDk: 60, alan: "Serbest", konu: "Evden çık", durum: "planli", ...o,
});
const kSlotlar = [aslot({}), aslot({ id: "s2", saat: "16:00", konu: "Telafi" }), aslot({ id: "s3", saat: "20:00", konu: "", alan: "Spor" })];
const kGorevler = [gorev({ id: "t1", icerik: "IELTS sınav tarihi al" }), gorev({ id: "t2", icerik: "Claude reddit'ine bak" })];
const coz = (q: string) => kapatCoz(q, kSlotlar, kGorevler);

kontrol("parça ad slotu bulur", esit(coz("evden"), { tur: "tek", hedef: { tur: "slot", id: "s1", ad: "15:00 Evden çık" } }));
kontrol("saatle slot", esit(coz("16:00"), { tur: "tek", hedef: { tur: "slot", id: "s2", ad: "16:00 Telafi" } }));
kontrol("konusuz slot alanıyla bulunur", esit(coz("spor"), { tur: "tek", hedef: { tur: "slot", id: "s3", ad: "20:00 Spor" } }));
kontrol("Todoist görevi bulunur", esit(coz("ielts"), { tur: "tek", hedef: { tur: "gorev", id: "t1", ad: "IELTS sınav tarihi al" } }));
kontrol("Türkçe harf farkı gözetilmez", coz("sinav").tur === "tek");
kontrol("eşleşme yoksa yok", coz("fatura").tur === "yok");
kontrol("boş sorgu yok", coz("   ").tur === "yok");

const ikiz = kapatCoz("tez", [aslot({ id: "a", konu: "Tez okuma" }), aslot({ id: "b", saat: "18:00", konu: "Tez yazımı" })], []);
kontrol("berabere kalanlar sorulur", ikiz.tur === "belirsiz" && ikiz.adaylar.length === 2);
kontrol("belirsiz cevabı adayları sayar", ikiz.tur === "belirsiz" && kapatCevabi(ikiz, "tez").includes("Tez yazımı"));
kontrol("tam ad beraberliği bozar", esit(kapatCoz("tez okuma", [aslot({ id: "a", konu: "Tez okuma" }), aslot({ id: "b", saat: "18:00", konu: "Tez okuma notları" })], []).tur, "tek"));
kontrol("bulunamadı cevabı sorguyu kaçırır", kapatCevabi({ tur: "yok" }, "<x>").includes("&lt;x&gt;"));

/* --- komut listeleri ------------------------------------------------------
 * İki liste aynı komutları anlatıyor: KOMUTLAR `/` menüsüne gider (Telegram'da
 * saklanır), YARDIM_METNI ise /yardim cevabı. Biri güncellenip öbürü
 * unutulursa komut menüde ya da yardımda eksik kalır — sessiz bir sapma.
 */
console.log("\nkomut listeleri");
for (const k of KOMUTLAR) {
  kontrol(`/${k.komut} yardım metninde var`, YARDIM_METNI.includes(`/${k.komut}`));
}
const menudeki = new Set(KOMUTLAR.map((k) => k.komut));
const yardimdaki = YARDIM_METNI.split("\n")
  .filter((s) => s.startsWith("/"))
  .map((s) => s.slice(1).split(/[^a-z0-9_]/)[0]);
kontrol(
  "yardımdaki her komut menüde de var",
  yardimdaki.every((k) => menudeki.has(k)),
  yardimdaki.filter((k) => !menudeki.has(k)).join(", "),
);
kontrol("komut adları Telegram kuralına uyar", KOMUTLAR.every((k) => /^[a-z0-9_]{1,32}$/.test(k.komut)));
kontrol("açıklamalar 256 karakteri aşmaz", KOMUTLAR.every((k) => k.aciklama.length <= 256));

console.log(`\n${gecen} geçti, ${kalan} kaldı`);
if (kalan > 0) process.exit(1);
