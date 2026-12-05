// Explicit .ts extensions: this file also runs under plain Node (araclar/hafta-kur-test.mts).
import { AY_ADLARI, AY_TAM, GUN_ADLARI, gunEkle, gunFarki, haftaninGunu, yilAl } from "./gun.ts";
import type { Aliskanlik, Gun, Hafta, Siklik } from "./plan.ts";
import { siklikMetni, siklikOku, type Kurallar } from "./ozet.ts";

/**
 * Opening the week Argos is in.
 *
 * `W<week>.json` used to be written only by the old app (`app.py`) and by the
 * `/haftalik-plan` skill. When neither had run, the week screen fell back to
 * the newest file it could find, so last month's habit ticks stayed on screen
 * as if they were this week's (issue #87).
 *
 * What is built here is a skeleton, not a plan: the seven days and the habits
 * from `kurallar.json` with no day ticked. Slots stay empty — laying them out
 * is what `/haftalik-plan` and the old app's "+ yeni hafta" do, and their
 * rules (capacity, protected hours, rotation) live there.
 *
 * The shape follows `plan_kur` in app.py field for field: both write the same
 * file, and a week opened here must be one the other can carry on with.
 */

/** The ISO week a date falls in. Week 1 is the one holding the first Thursday. */
export function isoWeek(iso: string): { year: number; week: number } {
  // The week's Thursday decides the year, and the weeks are counted from it.
  const thursday = gunEkle(iso, 3 - haftaninGunu(iso));
  const year = yilAl(thursday);
  return { year, week: Math.floor(gunFarki(thursday, `${year}-01-01`) / 7) + 1 };
}

/** The Monday of an ISO week. */
export function isoWeekMonday(year: number, week: number): string {
  const jan4 = `${year}-01-04`; // always in week 1
  return gunEkle(gunEkle(jan4, -haftaninGunu(jan4)), (week - 1) * 7);
}

/** `W45`, the name a week file and the week screen use. */
export const weekCode = (week: number): string => `W${week}`;

/** The seven days of an ISO week, as a week file stores them. */
export function weekDays(year: number, week: number): Gun[] {
  const monday = isoWeekMonday(year, week);
  return GUN_ADLARI.map((ad, i) => {
    const iso = gunEkle(monday, i);
    return {
      no: i + 1,
      ad,
      tarih: `${Number(iso.slice(8, 10))} ${AY_ADLARI[Number(iso.slice(5, 7)) - 1]}`,
      isoTarih: iso,
    };
  });
}

/**
 * `Hafta 45 · 2–8 Kasım 2026`, and `Hafta 40 · 28 Eylül–4 Ekim 2026` when the
 * week crosses a month. This is how the week files on disk read; app.py's
 * `plan_kur` names only the last month, which turns that W40 into
 * "28–4 Eki", so the files win over the function.
 */
export function weekTitle(week: number, year: number, days: Gun[]): string {
  const first = days[0]!.isoTarih;
  const last = days[days.length - 1]!.isoTarih;
  const day = (iso: string) => Number(iso.slice(8, 10));
  const month = (iso: string) => AY_TAM[Number(iso.slice(5, 7)) - 1];
  const aralik =
    month(first) === month(last)
      ? `${day(first)}–${day(last)} ${month(last)}`
      : `${day(first)} ${month(first)}–${day(last)} ${month(last)}`;
  return `Hafta ${week} · ${aralik} ${year}`;
}

/**
 * app.py `beklenen_gunler`. Which day numbers a habit is expected on, frozen
 * into the week file so a later change of the rule leaves past weeks alone.
 * `haftada` and `serbest` expect no particular day, so they answer null: the
 * grid then counts the week instead of dimming cells.
 */
export function expectedDays(siklik: Siklik, days: Gun[]): number[] | null {
  if (siklik.tip === "gunler") return siklik.gunler.filter((g) => days.some((d) => d.no === g));
  if (siklik.tip === "aralik") {
    return days
      .filter((d) => gunFarki(d.isoTarih, siklik.baslangic) % siklik.her === 0)
      .map((d) => d.no);
  }
  return null;
}

/** The habits of a fresh week: the rules' list, with nothing ticked yet. */
export function newHabits(kurallar: Kurallar, days: Gun[], today: string): Aliskanlik[] {
  return (kurallar.gunlukAliskanliklar ?? []).map((a) => {
    const siklik = siklikOku(a, today);
    return { ad: a.ad, siklik, beklenenGunler: expectedDays(siklik, days), gunler: {} };
  });
}

/**
 * A week file with its days and habits and nothing else. `ofisGunleri` and
 * `rotasyon` are left empty on purpose: they are asked for when the plan is
 * laid out, and guessing them here would put a wrong answer in the file.
 */
export function newWeek(year: number, week: number, kurallar: Kurallar, today: string): Hafta {
  const gunler = weekDays(year, week);
  return {
    hafta: week,
    yil: year,
    baslik: weekTitle(week, year, gunler),
    durum: "aktif",
    ofisGunleri: [],
    rotasyon: [],
    sosyalKota: { haftaSonu: false, haftaIci: false },
    gunler,
    kullanilmisIdler: [],
    slotlar: [],
    gunlukAliskanliklar: newHabits(kurallar, gunler, today),
    degisiklikGunlugu: [
      { tarih: today.slice(5), not: "Hafta Argos'ta açıldı — günlük ızgara boş başladı, slot kurulmadı." },
    ],
    kapanis: { tamamlanma: "", isYarayan: "", yaramayan: "", tasinan: "" },
    seanslar: [],
  };
}

/* --- adding a habit ------------------------------------------------------ */

const sameName = (a: string, b: string) => a.toLocaleLowerCase("tr") === b.toLocaleLowerCase("tr");

/** Whether a habit by this name (case ignored) is already in the rules. */
export function hasHabit(kurallar: Kurallar | null, name: string): boolean {
  const ad = name.trim();
  return (kurallar?.gunlukAliskanliklar ?? []).some((a) => sameName(a.ad, ad));
}

/**
 * A new habit in `kurallar.json`, written in the `siklik` form. An empty name
 * or one already there leaves the rules as they were.
 */
export function addHabitRule<K extends Kurallar>(kurallar: K, name: string, siklik: Siklik): K {
  const ad = name.trim();
  if (!ad || hasHabit(kurallar, ad)) return kurallar;
  return { ...kurallar, gunlukAliskanliklar: [...(kurallar.gunlukAliskanliklar ?? []), { ad, siklik }] };
}

/**
 * The same habit in a week file that is already open, so it reaches this
 * week's grid now instead of with next week's file. Days before `today` are
 * not expected: the habit did not exist then, and counting them would start
 * it with misses.
 */
export function addHabitToWeek(week: Hafta, name: string, siklik: Siklik, today: string): Hafta {
  const ad = name.trim();
  const habits = week.gunlukAliskanliklar ?? [];
  if (!ad || habits.some((a) => sameName(a.ad, ad))) return week;
  const expected = expectedDays(siklik, week.gunler);
  const fromToday =
    expected === null
      ? null
      : expected.filter((no) => (week.gunler.find((d) => d.no === no)?.isoTarih ?? "") >= today);
  const habit: Aliskanlik = { ad, siklik, beklenenGunler: fromToday, gunler: {} };
  return {
    ...week,
    gunlukAliskanliklar: [...habits, habit],
    degisiklikGunlugu: [
      ...(week.degisiklikGunlugu ?? []),
      { tarih: today.slice(5), not: `Alışkanlık eklendi: ${ad}.` },
    ],
  };
}

/* --- changing a habit's frequency ---------------------------------------- */

/**
 * A habit's frequency changed in `kurallar.json`. The older flat `gunler`
 * list goes, since `siklik` now says it; other fields (todoist, hedefId)
 * stay. A name not in the rules leaves them as they were.
 */
export function setHabitFrequency<K extends Kurallar>(kurallar: K, name: string, siklik: Siklik): K {
  const habits = kurallar.gunlukAliskanliklar ?? [];
  if (!habits.some((a) => sameName(a.ad, name))) return kurallar;
  return {
    ...kurallar,
    gunlukAliskanliklar: habits.map((a) => {
      if (!sameName(a.ad, name)) return a;
      const { gunler: _flat, ...rest } = a;
      return { ...rest, siklik };
    }),
  };
}

/**
 * The same change in the open week. The days already behind keep what was
 * expected of them; from `today` on the new frequency decides. Ticks stay.
 * `haftada` and `serbest` expect no particular day, so the week then has none.
 */
export function setHabitFrequencyInWeek(week: Hafta, name: string, siklik: Siklik, today: string): Hafta {
  const habits = week.gunlukAliskanliklar ?? [];
  const habit = habits.find((a) => sameName(a.ad, name));
  if (!habit) return week;
  const dateOf = (no: number) => week.gunler.find((d) => d.no === no)?.isoTarih ?? "";
  const next = expectedDays(siklik, week.gunler);
  const before = Array.isArray(habit.beklenenGunler) ? habit.beklenenGunler : null;
  const expected =
    next === null
      ? null
      : [...(before ?? []).filter((no) => dateOf(no) < today), ...next.filter((no) => dateOf(no) >= today)].sort(
          (a, b) => a - b,
        );
  return {
    ...week,
    gunlukAliskanliklar: habits.map((a) => (a === habit ? { ...a, siklik, beklenenGunler: expected } : a)),
    degisiklikGunlugu: [
      ...(week.degisiklikGunlugu ?? []),
      { tarih: today.slice(5), not: `Sıklık değişti: ${habit.ad} → ${siklikMetni(siklik)}.` },
    ],
  };
}

/* --- renaming a habit ---------------------------------------------------- */

/**
 * Whether `from` can become `to`: a name is given and no other habit has it.
 * A change of case only (koşu → Koşu) is allowed.
 */
export function canRenameHabit(kurallar: Kurallar | null, from: string, to: string): boolean {
  const ad = to.trim();
  if (!ad || ad === from) return false;
  return !(kurallar?.gunlukAliskanliklar ?? []).some((a) => sameName(a.ad, ad) && !sameName(a.ad, from));
}

/** The habit renamed in `kurallar.json`; its frequency, todoist and hedefId stay. */
export function renameHabitRule<K extends Kurallar>(kurallar: K, from: string, to: string): K {
  const ad = to.trim();
  if (!canRenameHabit(kurallar, from, ad)) return kurallar;
  return {
    ...kurallar,
    gunlukAliskanliklar: (kurallar.gunlukAliskanliklar ?? []).map((a) => (sameName(a.ad, from) ? { ...a, ad } : a)),
  };
}

/**
 * The habit renamed in a week file, past ones included: streaks are counted
 * by name, so a week left with the old name would end the streak there.
 * A week without the habit, or one that already has the new name, is
 * returned as it was.
 */
export function renameHabitInWeek(week: Hafta, from: string, to: string, today: string): Hafta {
  const ad = to.trim();
  const habits = week.gunlukAliskanliklar ?? [];
  const habit = habits.find((a) => sameName(a.ad, from));
  if (!ad || !habit || habits.some((a) => a !== habit && sameName(a.ad, ad))) return week;
  return {
    ...week,
    gunlukAliskanliklar: habits.map((a) => (a === habit ? { ...a, ad } : a)),
    degisiklikGunlugu: [
      ...(week.degisiklikGunlugu ?? []),
      { tarih: today.slice(5), not: `Alışkanlığın adı değişti: ${habit.ad} → ${ad}.` },
    ],
  };
}

/* --- deleting a habit ---------------------------------------------------- */

/** What a delete took out of a list, so undo can put it back where it was. */
export interface Removed<T> {
  item: T;
  index: number;
}

type RuleHabit = NonNullable<Kurallar["gunlukAliskanliklar"]>[number];

/** The habit out of `kurallar.json`. Past weeks keep their record of it. */
export function removeHabitRule<K extends Kurallar>(
  kurallar: K,
  name: string,
): { kurallar: K; removed: Removed<RuleHabit> | null } {
  const habits = kurallar.gunlukAliskanliklar ?? [];
  const index = habits.findIndex((a) => sameName(a.ad, name));
  if (index < 0) return { kurallar, removed: null };
  return {
    kurallar: { ...kurallar, gunlukAliskanliklar: habits.filter((_, i) => i !== index) },
    removed: { item: habits[index]!, index },
  };
}

/** The habit out of this week's file, ticks and all; undo puts it back. */
export function removeHabitFromWeek(
  week: Hafta,
  name: string,
  today: string,
): { week: Hafta; removed: Removed<Aliskanlik> | null } {
  const habits = week.gunlukAliskanliklar ?? [];
  const index = habits.findIndex((a) => sameName(a.ad, name));
  if (index < 0) return { week, removed: null };
  return {
    week: {
      ...week,
      gunlukAliskanliklar: habits.filter((_, i) => i !== index),
      degisiklikGunlugu: [
        ...(week.degisiklikGunlugu ?? []),
        { tarih: today.slice(5), not: `Alışkanlık silindi: ${habits[index]!.ad}.` },
      ],
    },
    removed: { item: habits[index]!, index },
  };
}

/** Undo: the item back at its place, unless one by that name came in meanwhile. */
export function putBack<T extends { ad: string }>(list: T[] | undefined, removed: Removed<T>): T[] {
  const items = list ?? [];
  if (items.some((a) => sameName(a.ad, removed.item.ad))) return items;
  const at = Math.min(removed.index, items.length);
  return [...items.slice(0, at), removed.item, ...items.slice(at)];
}
