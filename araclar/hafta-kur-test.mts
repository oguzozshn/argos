/**
 * Opening a week (issue #87): `node araclar/hafta-kur-test.mts`
 *
 * The ISO week numbers are checked against `date +"%G-%V"`, which is the rule
 * the assistant's CLAUDE.md names, and the skeleton against `plan_kur` in
 * app.py: both write `W<week>.json`, so the two must agree field for field.
 */

import {
  addHabitRule,
  addHabitToWeek,
  canRenameHabit,
  expectedDays,
  hasHabit,
  isoWeek,
  isoWeekMonday,
  newWeek,
  putBack,
  removeHabitFromWeek,
  removeHabitRule,
  renameHabitInWeek,
  renameHabitRule,
  setHabitFrequency,
  setHabitFrequencyInWeek,
  weekCode,
  weekDays,
  weekTitle,
} from "../src/ortak/hafta-kur.ts";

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

/* --- ISO hafta ----------------------------------------------------------- */

eq("W40 başlangıcı", isoWeek("2026-09-28"), { year: 2026, week: 40 });
eq("W40 sonu", isoWeek("2026-10-04"), { year: 2026, week: 40 });
eq("hafta pazartesi başlar: bir gün sonrası W41", isoWeek("2026-10-05"), { year: 2026, week: 41 });
eq("yılın ilk günü önceki yılın haftası olabilir", isoWeek("2027-01-01"), { year: 2026, week: 53 });
eq("yıl sonu sonraki yılın 1. haftası olabilir", isoWeek("2024-12-30"), { year: 2025, week: 1 });
eq("4 Ocak her zaman 1. haftadadır", isoWeek("2026-01-04"), { year: 2026, week: 1 });
eq("53 haftalı yıl", isoWeek("2026-12-31"), { year: 2026, week: 53 });

eq("W40 pazartesi", isoWeekMonday(2026, 40), "2026-09-28");
eq("1. haftanın pazartesi", isoWeekMonday(2026, 1), "2025-12-29");
eq("kod", weekCode(45), "W45");

/* --- günler -------------------------------------------------------------- */

const gunler = weekDays(2026, 40);
eq("yedi gün", gunler.length, 7);
eq("ilk gün", gunler[0], { no: 1, ad: "Pazartesi", tarih: "28 Eyl", isoTarih: "2026-09-28" });
eq("son gün", gunler[6], { no: 7, ad: "Pazar", tarih: "4 Eki", isoTarih: "2026-10-04" });
eq("ay aşan haftanın başlığı", weekTitle(40, 2026, gunler), "Hafta 40 · 28 Eylül–4 Ekim 2026");

/* --- beklenen günler (app.py `beklenen_gunler`) --------------------------- */

eq("her gün", expectedDays({ tip: "gunler", gunler: [1, 2, 3, 4, 5, 6, 7] }, gunler), [1, 2, 3, 4, 5, 6, 7]);
eq("seçili günler", expectedDays({ tip: "gunler", gunler: [1, 3, 5] }, gunler), [1, 3, 5]);
eq(
  "iki günde bir, W40'ta 1-3-5-7",
  expectedDays({ tip: "aralik", her: 2, baslangic: "2026-08-11" }, gunler),
  [1, 3, 5, 7],
);
eq("serbestin beklediği gün yok", expectedDays({ tip: "serbest" }, gunler), null);
eq("haftada N'nin beklediği gün yok", expectedDays({ tip: "haftada", adet: 2 }, gunler), null);

/* --- yeni hafta ---------------------------------------------------------- */

const kurallar = {
  gunlukAliskanliklar: [
    { ad: "Esneme — sabah", gunler: [1, 2, 3, 4, 5, 6, 7] },
    { ad: "Koşu", siklik: { tip: "aralik", her: 2, baslangic: "2026-08-11" } },
    { ad: "İngilizce — konuşma", siklik: { tip: "serbest" } },
  ],
};

const w = newWeek(2026, 45, kurallar, "2026-11-05");
eq("hafta ve yıl", [w.hafta, w.yil], [45, 2026]);
eq("tek aylık haftanın başlığı", w.baslik, "Hafta 45 · 2–8 Kasım 2026");
eq("durum aktif", w.durum, "aktif");
eq("ilk gün", w.gunler[0]!.isoTarih, "2026-11-02");
eq("slot kurulmaz", w.slotlar, []);
eq("ofis günü tahmin edilmez", w.ofisGunleri, []);
eq("rotasyon tahmin edilmez", w.rotasyon, []);
eq("seans yok", w.seanslar, []);
eq("alışkanlık sayısı", (w.gunlukAliskanliklar ?? []).length, 3);
eq(
  "her günkü alışkanlık",
  w.gunlukAliskanliklar![0],
  {
    ad: "Esneme — sabah",
    siklik: { tip: "gunler", gunler: [1, 2, 3, 4, 5, 6, 7] },
    beklenenGunler: [1, 2, 3, 4, 5, 6, 7],
    gunler: {},
  },
);
eq("aralıklı alışkanlığın beklenen günleri donar", w.gunlukAliskanliklar![1]!.beklenenGunler, [2, 4, 6]);
eq("serbest alışkanlığın beklenen günü null", w.gunlukAliskanliklar![2]!.beklenenGunler, null);
eq(
  "hiçbir gün işaretli değil",
  (w.gunlukAliskanliklar ?? []).every((a) => Object.keys(a.gunler ?? {}).length === 0),
  true,
);
eq("değişiklik günlüğü tek satır", (w.degisiklikGunlugu ?? []).length, 1);
eq("günlük tarihi MM-DD", w.degisiklikGunlugu![0]!.tarih, "11-05");
eq("kapanış boş", w.kapanis, { tamamlanma: "", isYarayan: "", yaramayan: "", tasinan: "" });

/* --- adding a habit ------------------------------------------------------ */

const yoga = { tip: "gunler", gunler: [1, 3, 5] };
const k2 = addHabitRule(kurallar, "  Yoga ", { tip: "gunler", gunler: [1, 3, 5] });
eq("new habit goes to the rules, trimmed, in siklik form", k2.gunlukAliskanliklar.at(-1), { ad: "Yoga", siklik: yoga });
eq("the old habits stay", k2.gunlukAliskanliklar.length, 4);
eq("same name, other case: rules unchanged", addHabitRule(k2, "yoga", { tip: "serbest" }), k2);
eq("empty name: rules unchanged", addHabitRule(kurallar, "   ", { tip: "serbest" }), kurallar);
eq("hasHabit ignores case", hasHabit(k2, "YOGA"), true);
eq("hasHabit with no rules", hasHabit(null, "Yoga"), false);
eq(
  "first habit into empty rules",
  addHabitRule({ gunlukAliskanliklar: [] }, "Su", { tip: "serbest" }).gunlukAliskanliklar,
  [{ ad: "Su", siklik: { tip: "serbest" } }],
);

// W45 runs 2–8 Nov; added on Wednesday the 4th (day 3).
const w2 = addHabitToWeek(w, "Yoga", { tip: "gunler", gunler: [1, 3, 5] }, "2026-11-04");
eq("week gets the habit, nothing ticked", w2.gunlukAliskanliklar!.at(-1), {
  ad: "Yoga",
  siklik: yoga,
  beklenenGunler: [3, 5],
  gunler: {},
});
eq(
  "days before today are not expected",
  addHabitToWeek(w, "Her gün", { tip: "gunler", gunler: [1, 2, 3, 4, 5, 6, 7] }, "2026-11-06")
    .gunlukAliskanliklar!.at(-1)!.beklenenGunler,
  [5, 6, 7],
);
eq(
  "haftada keeps null",
  addHabitToWeek(w, "Yüzme", { tip: "haftada", adet: 2 }, "2026-11-04").gunlukAliskanliklar!.at(-1)!
    .beklenenGunler,
  null,
);
eq("added in the change log", w2.degisiklikGunlugu!.at(-1), { tarih: "11-04", not: "Alışkanlık eklendi: Yoga." });
eq("ticks of other habits kept", w2.gunlukAliskanliklar!.slice(0, 3), w.gunlukAliskanliklar);
eq("already in the week: unchanged", addHabitToWeek(w, "koşu", { tip: "serbest" }, "2026-11-04"), w);


/* --- changing a frequency ------------------------------------------------ */

const rulesOld = {
  alanlar: ["İngilizce"],
  gunlukAliskanliklar: [
    { ad: "Esneme — sabah", todoist: "Sabah esneme", gunler: [1, 2, 3, 4, 5, 6, 7] },
    { ad: "Koşu", siklik: { tip: "aralik", her: 2, baslangic: "2026-08-11" } },
  ],
};
const mwf = { tip: "gunler", gunler: [1, 3, 5] } as const;
const r2 = setHabitFrequency(rulesOld, "esneme — SABAH", { tip: "gunler", gunler: [1, 3, 5] });
eq("rule gets siklik, flat gunler goes, todoist stays", r2.gunlukAliskanliklar[0], {
  ad: "Esneme — sabah",
  todoist: "Sabah esneme",
  siklik: mwf,
});
eq("other habits and fields untouched", [r2.gunlukAliskanliklar[1], r2.alanlar], [rulesOld.gunlukAliskanliklar[1], rulesOld.alanlar]);
eq("unknown name: rules unchanged", setHabitFrequency(rulesOld, "Yoga", { tip: "serbest" }), rulesOld);

// W45 (2–8 Nov), changed on Thursday the 5th (day 4, now not expected); "Esneme — sabah" was every day, Monday ticked.
const ticked = {
  ...w,
  gunlukAliskanliklar: w.gunlukAliskanliklar!.map((a, i) => (i === 0 ? { ...a, gunler: { "1": true } } : a)),
};
const w3 = setHabitFrequencyInWeek(ticked, "Esneme — sabah", { tip: "gunler", gunler: [1, 3, 5] }, "2026-11-05");
eq("past days keep their expectation, new rule from today", w3.gunlukAliskanliklar![0]!.beklenenGunler, [1, 2, 3, 5]);
eq("siklik written to the week", w3.gunlukAliskanliklar![0]!.siklik, mwf);
eq("ticks kept", w3.gunlukAliskanliklar![0]!.gunler, { "1": true });
eq("change logged", w3.degisiklikGunlugu!.at(-1), { tarih: "11-05", not: "Sıklık değişti: Esneme — sabah → Pzt Çar Cum." });
eq(
  "to haftada: no particular day",
  setHabitFrequencyInWeek(ticked, "Esneme — sabah", { tip: "haftada", adet: 3 }, "2026-11-05").gunlukAliskanliklar![0]!
    .beklenenGunler,
  null,
);
eq(
  "from serbest to every day: only today on",
  setHabitFrequencyInWeek(w, "İngilizce — konuşma", { tip: "gunler", gunler: [1, 2, 3, 4, 5, 6, 7] }, "2026-11-07")
    .gunlukAliskanliklar![2]!.beklenenGunler,
  [6, 7],
);
eq("not in the week: unchanged", setHabitFrequencyInWeek(w, "Yoga", { tip: "serbest" }, "2026-11-05"), w);

/* --- renaming ------------------------------------------------------------ */

eq("rename to a free name", canRenameHabit(rulesOld, "Koşu", "Sabah koşusu"), true);
eq("rename to another habit's name", canRenameHabit(rulesOld, "Koşu", "esneme — sabah"), false);
eq("change of case only", canRenameHabit(rulesOld, "Koşu", "KOŞU"), true);
eq("same name or empty", [canRenameHabit(rulesOld, "Koşu", "Koşu"), canRenameHabit(rulesOld, "Koşu", "  ")], [false, false]);
const rn = renameHabitRule(rulesOld, "esneme — sabah", " Sabah esnemesi ");
eq("rule renamed, other fields kept", rn.gunlukAliskanliklar[0], {
  ad: "Sabah esnemesi",
  todoist: "Sabah esneme",
  gunler: [1, 2, 3, 4, 5, 6, 7],
});
eq("refused rename leaves rules", renameHabitRule(rulesOld, "Koşu", "Esneme — sabah"), rulesOld);

const wr = renameHabitInWeek(ticked, "Esneme — sabah", "Sabah esnemesi", "2026-11-05");
eq("week: name changes, ticks and expectation stay", wr.gunlukAliskanliklar![0], {
  ...ticked.gunlukAliskanliklar![0]!,
  ad: "Sabah esnemesi",
});
eq("week: rename logged", wr.degisiklikGunlugu!.at(-1), {
  tarih: "11-05",
  not: "Alışkanlığın adı değişti: Esneme — sabah → Sabah esnemesi.",
});
eq("week without the habit unchanged", renameHabitInWeek(w, "Yoga", "Pilates", "2026-11-05"), w);
eq("week already holding the new name unchanged", renameHabitInWeek(w, "Koşu", "esneme — sabah", "2026-11-05"), w);

/* --- deleting ------------------------------------------------------------ */

const del = removeHabitRule(rulesOld, "koşu");
eq("rule removed", del.kurallar.gunlukAliskanliklar.map((a) => a.ad), ["Esneme — sabah"]);
eq("removed item and place", del.removed, { item: rulesOld.gunlukAliskanliklar[1], index: 1 });
eq("other fields kept", del.kurallar.alanlar, rulesOld.alanlar);
eq("unknown name", removeHabitRule(rulesOld, "Yoga"), { kurallar: rulesOld, removed: null });
eq("undo puts it back in place", putBack<{ ad: string }>(del.kurallar.gunlukAliskanliklar, del.removed!), rulesOld.gunlukAliskanliklar);

const wd = removeHabitFromWeek(ticked, "Esneme — sabah", "2026-11-05");
eq("week: habit gone", wd.week.gunlukAliskanliklar!.map((a) => a.ad), ["Koşu", "İngilizce — konuşma"]);
eq("week: deletion logged", wd.week.degisiklikGunlugu!.at(-1), { tarih: "11-05", not: "Alışkanlık silindi: Esneme — sabah." });
eq("week undo brings the ticks back first in line", putBack(wd.week.gunlukAliskanliklar, wd.removed!), ticked.gunlukAliskanliklar);
eq(
  "undo skipped when the name came back meanwhile",
  putBack([{ ad: "esneme — SABAH" }], wd.removed!),
  [{ ad: "esneme — SABAH" }],
);
eq("week without the habit", removeHabitFromWeek(w, "Yoga", "2026-11-05"), { week: w, removed: null });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
