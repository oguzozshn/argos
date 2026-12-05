import { ChevronLeft, ChevronRight, Plus, Trash2 } from "lucide-react";
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  addHabitRule,
  addHabitToWeek,
  canRenameHabit,
  hasHabit,
  isoWeek,
  newWeek,
  putBack,
  removeHabitFromWeek,
  removeHabitRule,
  renameHabitInWeek,
  renameHabitRule,
  setHabitFrequency,
  setHabitFrequencyInWeek,
  weekCode,
} from "@ortak/hafta-kur";
import { GUN_KISA, TUM_GUNLER } from "@ortak/gun";
import { aliskanlikCevir } from "@ortak/plan-islem";
import type { Hafta as HaftaTipi, Siklik } from "@ortak/plan";
import { aliskanlikOzet, siklikMetni, siklikOku, type Kurallar } from "@ortak/ozet";
import { BosDurum, Dugme, EkranBasi, Etiket, Giris, Kart, Yuklenirken } from "@/ui/bilesenler";
import { Kisayollar } from "@/ui/Kisayollar";
import { useProgramWeek } from "@/ui/ProgramDays";
import { dosyaDegistir, useDosya } from "@/veri/kanca";
import { usePlanVerisi } from "@/veri/plan";
import { silVeBildir } from "@/ui/toast";
import s from "./aliskanliklar.module.css";

/**
 * Alışkanlıklar: the daily grid of one week, and what every habit has done
 * across every week file on disk.
 *
 * The grid used to live on the Hafta screen, which showed the newest week
 * file it could find. Once a week went by without a new file being written,
 * last month's ticks stayed on screen as if they were this week's (issue
 * #87). Here the week is the one the date says it is: when its file is
 * missing, Argos opens it — seven empty days and the habits from
 * `kurallar.json` — and the earlier weeks stay where they are, a step back
 * in the picker.
 *
 * The summaries come from `@ortak/ozet`, which is tested against app.py, so
 * the streaks here are the ones the old application counts.
 */

/** Week codes, oldest first, the order `usePlanVerisi` already puts files in. */
const haftaSirala = (a: string, b: string) => Number(a.slice(1)) - Number(b.slice(1));

function Izgara({
  veri,
  bugun,
  onCevir,
  editable,
  canRename,
  onSave,
  onDelete,
}: {
  veri: HaftaTipi;
  bugun: string;
  onCevir: (ad: string, gunNo: number) => void;
  /** Whether a habit can be edited here: this week, and a habit still in the rules. */
  editable: (ad: string) => boolean;
  canRename: (from: string, to: string) => boolean;
  onSave: (ad: string, change: HabitChange) => Promise<boolean>;
  onDelete: (ad: string) => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const aliskanliklar = veri.gunlukAliskanliklar ?? [];
  // Programs (Programlar) as rows of their own: their days come from the program, a tick logs the workout.
  const programlar = useProgramWeek(veri.gunler.map((g) => g.isoTarih));
  if (aliskanliklar.length === 0 && programlar.rows.length === 0) {
    return (
      <BosDurum
        baslik="Bu haftada alışkanlık yok"
        metin="Yukarıdan bir alışkanlık ekle."
      />
    );
  }

  return (
    <table className={s.izgara}>
      <thead>
        <tr>
          <th>Alışkanlık</th>
          {veri.gunler.map((g) => (
            <th key={g.no} className={g.isoTarih === bugun ? s.bugunSutun : undefined}>
              {GUN_KISA[g.no - 1]}
            </th>
          ))}
          <th className={s.izgaraSon}>&nbsp;</th>
        </tr>
      </thead>
      <tbody>
        {aliskanliklar.map((a) => {
          const sik = siklikOku(a, bugun);
          const yapilanSayi = veri.gunler.filter((g) => (a.gunler ?? {})[String(g.no)]).length;
          const canEdit = editable(a.ad);
          return (
            <Fragment key={a.ad}>
              <tr>
                <td>
                  {canEdit ? (
                    // Name and frequency together open the editor under the row.
                    <button
                      type="button"
                      className={s.duzenleDugme}
                      title="Düzenle"
                      aria-expanded={editing === a.ad}
                      onClick={() => setEditing(editing === a.ad ? null : a.ad)}
                    >
                      <span className={s.aliskanlikAd}>{a.ad}</span>
                      <span className={s.aliskanlikSiklik}>{siklikMetni(sik)}</span>
                    </button>
                  ) : (
                    <>
                      <span className={s.aliskanlikAd}>{a.ad}</span>
                      <span className={s.aliskanlikSiklik}>{siklikMetni(sik)}</span>
                    </>
                  )}
                </td>
                {veri.gunler.map((g) => {
                  const yapildi = Boolean((a.gunler ?? {})[String(g.no)]);
                  const bek = a.beklenenGunler;
                  const bekleniyor = !Array.isArray(bek) || bek.includes(g.no);
                  return (
                    <td key={g.no} className={g.isoTarih === bugun ? s.bugunSutun : undefined}>
                      <button
                        type="button"
                        className={[
                          s.hucre,
                          yapildi && s.hucreYapildi,
                          !bekleniyor && !yapildi && s.hucreBeklenmiyor,
                        ]
                          .filter(Boolean)
                          .join(" ")}
                        onClick={() => onCevir(a.ad, g.no)}
                        aria-label={`${a.ad} · ${g.ad}`}
                        aria-pressed={yapildi}
                      >
                        {yapildi ? "☑" : "☐"}
                      </button>
                    </td>
                  );
                })}
                <td className={s.izgaraSon}>
                  {yapilanSayi}/
                  {Array.isArray(a.beklenenGunler) ? a.beklenenGunler.length : veri.gunler.length}
                </td>
              </tr>
              {editing === a.ad && canEdit && (
                <tr className={s.duzenleSatir}>
                  <td colSpan={veri.gunler.length + 2}>
                    <HabitEdit
                      name={a.ad}
                      current={sik}
                      bugun={bugun}
                      canRename={canRename}
                      onSave={onSave}
                      onDelete={() => {
                        setEditing(null);
                        onDelete(a.ad);
                      }}
                      onClose={() => setEditing(null)}
                    />
                  </td>
                </tr>
              )}
            </Fragment>
          );
        })}
        {programlar.rows.map(({ program, cells }) => {
          const yapilan = cells.filter((c) => c.status === "done").length;
          const beklenen = cells.filter((c) => c.status !== "none").length;
          return (
            <tr key={program.id} className={s.programSatiri}>
              <td>
                <span className={s.aliskanlikAd}>{program.name}</span>
                <span className={s.aliskanlikSiklik}>program</span>
              </td>
              {cells.map((c, i) => {
                const g = veri.gunler[i]!;
                const ileride = c.date > programlar.today;
                const harf = c.sessionId ?? "";
                // A day gone by without a workout reads like a habit's empty box, not as a red miss.
                const metin =
                  c.status === "done" ? "☑" : c.status === "skipped" ? "–" : c.status === "missed" ? "☐" : harf;
                const durum = { done: "yapıldı", skipped: "atlandı", missed: "kaçtı", planned: ileride ? "planlı" : "bugün", rest: "", none: "" }[c.status];
                return (
                  <td key={c.date} className={c.date === bugun ? s.bugunSutun : undefined}>
                    <button
                      type="button"
                      className={[
                        s.hucre,
                        c.status === "done" && s.hucreYapildi,
                        c.status === "skipped" && s.hucreAtlandi,
                        c.status === "none" && s.hucreBeklenmiyor,
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      disabled={ileride}
                      onClick={() => programlar.toggle(program.id, c.date)}
                      aria-label={`${program.name} · ${g.ad}${harf ? ` · ${harf}` : ""}${durum ? ` · ${durum}` : ""}`}
                      title={`${harf ? `${harf} günü` : "Antrenman yok"}${durum ? ` · ${durum}` : ""}${ileride ? "" : c.status === "done" ? " — işareti kaldırmak için tıkla" : " — yaptım demek için tıkla"}`}
                      aria-pressed={c.status === "done"}
                    >
                      {metin}
                    </button>
                  </td>
                );
              })}
              <td className={s.izgaraSon}>
                {yapilan}/{beklenen}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

type FrequencyKind = "every" | "days" | "perWeek" | "interval" | "free";

const FREQUENCY_LABELS: Record<FrequencyKind, string> = {
  every: "Her gün",
  days: "Belirli günler",
  perWeek: "Haftada …",
  interval: "… günde bir",
  free: "Sıklık yok",
};

/** What the frequency controls hold while they are being set. */
interface FrequencyDraft {
  kind: FrequencyKind;
  days: number[];
  count: number;
  every: number;
}

const NEW_DRAFT: FrequencyDraft = { kind: "every", days: [1, 3, 5], count: 3, every: 2 };

function draftOf(siklik: Siklik): FrequencyDraft {
  if (siklik.tip === "gunler") {
    // Every day: picking "Belirli günler" then starts from all seven, to untick.
    return siklik.gunler.length === 7
      ? { ...NEW_DRAFT, days: [...TUM_GUNLER] }
      : { ...NEW_DRAFT, kind: "days", days: [...siklik.gunler] };
  }
  if (siklik.tip === "haftada") return { ...NEW_DRAFT, kind: "perWeek", count: siklik.adet };
  if (siklik.tip === "aralik") return { ...NEW_DRAFT, kind: "interval", every: siklik.her };
  return { ...NEW_DRAFT, kind: "free" };
}

/**
 * The draft as a `siklik`. An interval that keeps its length keeps its start
 * too, so changing nothing does not shift its days.
 */
function siklikOf(d: FrequencyDraft, bugun: string, before?: Siklik): Siklik {
  if (d.kind === "days") return { tip: "gunler", gunler: [...d.days].sort((a, b) => a - b) };
  if (d.kind === "perWeek") return { tip: "haftada", adet: d.count };
  if (d.kind === "interval") {
    const baslangic = before?.tip === "aralik" && before.her === d.every ? before.baslangic : bugun;
    return { tip: "aralik", her: d.every, baslangic };
  }
  if (d.kind === "free") return { tip: "serbest" };
  return { tip: "gunler", gunler: [...TUM_GUNLER] };
}

const draftReady = (d: FrequencyDraft) => d.kind !== "days" || d.days.length > 0;

/** The frequency controls, shared by adding a habit and changing one. */
function FrequencyPicker({
  value,
  onChange,
  children,
}: {
  value: FrequencyDraft;
  onChange: (d: FrequencyDraft) => void;
  /** Whatever follows the controls on their row: the name field, the buttons. */
  children?: { before?: ReactNode; after?: ReactNode };
}) {
  const set = (p: Partial<FrequencyDraft>) => onChange({ ...value, ...p });
  return (
    <>
      <div className={s.ekleSatir}>
        {children?.before}
        <select
          className={s.secim}
          value={value.kind}
          aria-label="Sıklık"
          onChange={(e) => set({ kind: e.target.value as FrequencyKind })}
        >
          {(Object.keys(FREQUENCY_LABELS) as FrequencyKind[]).map((k) => (
            <option key={k} value={k}>
              {FREQUENCY_LABELS[k]}
            </option>
          ))}
        </select>
        {value.kind === "perWeek" && (
          <label className={s.sayiAlan}>
            <input
              type="number"
              className={s.sayi}
              min={1}
              max={7}
              value={value.count}
              aria-label="Haftada kaç gün"
              onChange={(e) => set({ count: Math.max(1, Math.min(7, Number(e.target.value) || 1)) })}
            />
            gün
          </label>
        )}
        {value.kind === "interval" && (
          <label className={s.sayiAlan}>
            <input
              type="number"
              className={s.sayi}
              min={2}
              max={14}
              value={value.every}
              aria-label="Kaç günde bir"
              onChange={(e) => set({ every: Math.max(2, Math.min(14, Number(e.target.value) || 2)) })}
            />
            günde bir
          </label>
        )}
        {children?.after}
      </div>
      {value.kind === "days" && (
        <div className={s.gunSecim} role="group" aria-label="Günler">
          {GUN_KISA.map((ad, i) => {
            const no = i + 1;
            const on = value.days.includes(no);
            return (
              <button
                key={ad}
                type="button"
                aria-pressed={on}
                className={on ? `${s.gunKutu} ${s.gunKutuSecili}` : s.gunKutu}
                onClick={() => set({ days: on ? value.days.filter((d) => d !== no) : [...value.days, no] })}
              >
                {ad}
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}

/**
 * Adding a habit (until now the list could only be edited by hand in
 * `kurallar.json`). The habit is written to the rules and to this week's
 * file, so it shows in the grid now rather than with next week's file.
 */
function HabitAdd({
  bugun,
  exists,
  onAdd,
}: {
  bugun: string;
  exists: (name: string) => boolean;
  onAdd: (name: string, siklik: Siklik) => Promise<boolean>;
}) {
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<FrequencyDraft>(NEW_DRAFT);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const duplicate = trimmed !== "" && exists(trimmed);
  const ready = trimmed !== "" && !duplicate && !busy && draftReady(draft);

  const add = async () => {
    if (!ready) return;
    setBusy(true);
    const ok = await onAdd(trimmed, siklikOf(draft, bugun));
    setBusy(false);
    if (ok) setName("");
  };

  return (
    <div className={s.ekle}>
      <FrequencyPicker value={draft} onChange={setDraft}>
        {{
          before: (
            <Giris
              value={name}
              placeholder="Yeni alışkanlık: Yoga"
              aria-label="Yeni alışkanlığın adı"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void add()}
            />
          ),
          after: (
            <Dugme tur="dolu" ikon={<Plus size={15} />} onClick={() => void add()} disabled={!ready}>
              Ekle
            </Dugme>
          ),
        }}
      </FrequencyPicker>
      {duplicate && <p className={s.ekleNot}>Bu adla bir alışkanlık zaten var.</p>}
    </div>
  );
}

/** What the editor changes: a new name, a new frequency, or both. */
interface HabitChange {
  name?: string;
  siklik?: Siklik;
}

/** Editing a habit, opened under its row in the grid: name, frequency, delete. */
function HabitEdit({
  name,
  current,
  bugun,
  canRename,
  onSave,
  onDelete,
  onClose,
}: {
  name: string;
  current: Siklik;
  bugun: string;
  canRename: (from: string, to: string) => boolean;
  onSave: (name: string, change: HabitChange) => Promise<boolean>;
  onDelete: () => void;
  onClose: () => void;
}) {
  const [newName, setNewName] = useState(name);
  const [draft, setDraft] = useState<FrequencyDraft>(() => draftOf(current));
  const [busy, setBusy] = useState(false);

  const trimmed = newName.trim();
  const renamed = trimmed !== "" && trimmed !== name;
  const nameTaken = renamed && !canRename(name, trimmed);
  const next = siklikOf(draft, bugun, current);
  const frequencyChanged = JSON.stringify(next) !== JSON.stringify(current);
  const ready = (renamed || frequencyChanged) && trimmed !== "" && !nameTaken && draftReady(draft) && !busy;

  const save = async () => {
    if (!ready) return;
    setBusy(true);
    const ok = await onSave(name, {
      ...(renamed ? { name: trimmed } : {}),
      ...(frequencyChanged ? { siklik: next } : {}),
    });
    setBusy(false);
    if (ok) onClose();
  };

  return (
    <div className={s.duzenle} onKeyDown={(e) => e.key === "Escape" && onClose()}>
      <FrequencyPicker value={draft} onChange={setDraft}>
        {{
          before: (
            <Giris
              value={newName}
              aria-label="Alışkanlığın adı"
              autoFocus
              onChange={(e) => setNewName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && void save()}
            />
          ),
          after: (
            <>
              <Dugme tur="dolu" onClick={() => void save()} disabled={!ready}>
                Kaydet
              </Dugme>
              <Dugme tur="sade" onClick={onClose}>
                Vazgeç
              </Dugme>
              <Dugme tur="tehlike" ikon={<Trash2 size={15} />} onClick={onDelete} aria-label="Alışkanlığı sil">
                Sil
              </Dugme>
            </>
          ),
        }}
      </FrequencyPicker>
      <p className={s.ekleNot}>
        {nameTaken
          ? "Bu adla bir alışkanlık zaten var."
          : "Yeni sıklık bugünden başlar, geçen günler kalır. Yeni ad eski haftalara da yazılır, seri bozulmaz."}
      </p>
    </div>
  );
}

export function Aliskanliklar() {
  const { haftalar, kurallar, bugun, yukleniyor: listeYukleniyor, tazele } = usePlanVerisi();
  const [kod, setKod] = useState<string | null>(null);

  const buHafta = useMemo(() => isoWeek(bugun), [bugun]);
  const buKod = weekCode(buHafta.week);

  // This week is in the picker whether or not its file exists yet.
  const kodlar = useMemo(
    () => [...new Set([...haftalar.map((h) => h.kod), buKod])].sort(haftaSirala),
    [haftalar, buKod],
  );

  const secili = kod ?? buKod;
  const indeks = kodlar.indexOf(secili);
  const onceki = indeks > 0 ? kodlar[indeks - 1]! : null;
  const sonraki = indeks >= 0 && indeks < kodlar.length - 1 ? kodlar[indeks + 1]! : null;

  const { veri, yukleniyor, hata, disaridanDegisti, yaz, degistir } = useDosya<HaftaTipi>(`${secili}.json`);
  // Undo runs seconds later, maybe on another week: it writes this week's file
  // through the hook only if the hook still holds that file.
  const haftaKancasi = useRef({ secili, degistir });
  haftaKancasi.current = { secili, degistir };
  const kuralDosyasi = useDosya<Kurallar>("kurallar.json");

  /**
   * Opening the week: once, and only for the week the date falls in. An
   * earlier week with no file was never lived through Argos, so nothing is
   * invented for it — the picker simply does not offer it.
   */
  const acilan = useRef<string | null>(null);
  useEffect(() => {
    if (secili !== buKod || veri || yukleniyor || hata || listeYukleniyor) return;
    // No habits defined means nothing to track; an empty week file would only
    // get in the way of the plan being laid out later.
    if ((kurallar.gunlukAliskanliklar ?? []).length === 0) return;
    if (acilan.current === buKod) return;
    acilan.current = buKod;
    void (async () => {
      const yazildi = await yaz(newWeek(buHafta.year, buHafta.week, kurallar, bugun));
      // The week list is read once at start-up; without this the new file
      // reaches the picker only when the watcher gets round to it.
      if (yazildi) await tazele();
    })();
  }, [
    secili,
    buKod,
    veri,
    yukleniyor,
    hata,
    listeYukleniyor,
    yaz,
    buHafta,
    kurallar,
    bugun,
    tazele,
  ]);

  const ozet = useMemo(
    () => aliskanlikOzet(haftalar, kurallar, null, bugun),
    [haftalar, kurallar, bugun],
  );

  if (listeYukleniyor || yukleniyor) {
    return (
      <>
        <EkranBasi baslik="Alışkanlıklar" />
        <Kart>
          <Yuklenirken />
        </Kart>
      </>
    );
  }

  const cevir = (ad: string, gunNo: number) => {
    if (veri) void yaz(aliskanlikCevir(veri, ad, gunNo));
  };

  const habitExists = (name: string) => hasHabit(kuralDosyasi.veri ?? kurallar, name);
  const habitEditable = (name: string) => secili === buKod && habitExists(name);
  const habitCanRename = (from: string, to: string) => canRenameHabit(kuralDosyasi.veri ?? kurallar, from, to);

  /**
   * Same order as adding: rules first, then this week's file. A new name
   * also goes into the earlier weeks that have the habit, so its streak and
   * totals carry on under the new name.
   */
  const saveHabit = async (name: string, change: HabitChange): Promise<boolean> => {
    const { name: to, siklik } = change;
    const ruleOk = await kuralDosyasi.degistir((k) => {
      let r = k ?? {};
      if (siklik) r = setHabitFrequency(r, name, siklik);
      if (to) r = renameHabitRule(r, name, to);
      return r;
    });
    if (!ruleOk) return false;
    let ok = true;
    if (veri) {
      let w = veri;
      if (siklik) w = setHabitFrequencyInWeek(w, name, siklik, bugun);
      if (to) w = renameHabitInWeek(w, name, to, bugun);
      ok = await yaz(w);
    }
    if (to) {
      const earlier = haftalar.filter(
        (h) => h.kod !== buKod && (h.veri.gunlukAliskanliklar ?? []).some((a) => a.ad === name),
      );
      for (const h of earlier) {
        ok =
          (await dosyaDegistir<HaftaTipi>(`${h.kod}.json`, (w) =>
            w ? renameHabitInWeek(w, name, to, bugun) : h.veri,
          )) && ok;
      }
      if (earlier.length > 0) await tazele();
    }
    return ok;
  };

  /** Gone from the rules and this week at once; the toast's undo puts both back. Earlier weeks keep it. */
  const deleteHabit = (name: string) => {
    let rule: ReturnType<typeof removeHabitRule>["removed"] = null;
    let week: ReturnType<typeof removeHabitFromWeek>["removed"] = null;
    const weekFile = `${buKod}.json`;
    const changeWeek = (f: (w: HaftaTipi | null) => HaftaTipi) =>
      haftaKancasi.current.secili === buKod ? haftaKancasi.current.degistir(f) : dosyaDegistir<HaftaTipi>(weekFile, f);
    silVeBildir({
      metin: `"${name}" silindi.`,
      hataMetni: `"${name}" silinemedi.`,
      sil: async () => {
        const ok = await kuralDosyasi.degistir((k) => {
          const r = removeHabitRule(k ?? {}, name);
          rule = r.removed;
          return r.kurallar;
        });
        if (!ok) return false;
        return changeWeek((w) => {
          // Thrown, not written: there is no week file to take the habit out of.
          if (!w) throw new Error("Bu haftanın dosyası yok.");
          const r = removeHabitFromWeek(w, name, bugun);
          week = r.removed;
          return r.week;
        });
      },
      geriKoy: async () => {
        const back = rule;
        const backWeek = week;
        const rulesBack = (k: Kurallar | null): Kurallar => ({
          ...(k ?? {}),
          gunlukAliskanliklar: back ? putBack(k?.gunlukAliskanliklar, back) : k?.gunlukAliskanliklar,
        });
        if (back && !(await kuralDosyasi.degistir(rulesBack))) return false;
        if (!backWeek) return true;
        return changeWeek((w) => {
          if (!w) throw new Error("Bu haftanın dosyası yok.");
          return { ...w, gunlukAliskanliklar: putBack(w.gunlukAliskanliklar, backWeek) };
        });
      },
    });
  };

  /** Rules first; this week's file only once they are written. */
  const addHabit = async (name: string, siklik: Siklik): Promise<boolean> => {
    let rules: Kurallar = {};
    const ruleOk = await kuralDosyasi.degistir((k) => (rules = addHabitRule(k ?? {}, name, siklik)));
    if (!ruleOk) return false;
    // A missing week file is opened with the new rules, so the habit is in it.
    const toWeek = (w: HaftaTipi | null) =>
      w ? addHabitToWeek(w, name, siklik, bugun) : newWeek(buHafta.year, buHafta.week, rules, bugun);
    if (secili === buKod) {
      const weekOk = await yaz(toWeek(veri));
      if (weekOk && !veri) await tazele();
      return weekOk;
    }
    return dosyaDegistir<HaftaTipi>(`${buKod}.json`, toWeek);
  };

  return (
    <>
      <EkranBasi
        baslik="Alışkanlıklar"
        altyazi={`${veri?.baslik || secili}${disaridanDegisti ? " · dosya dışarıdan güncellendi" : ""}`}
        sag={
          <div className={s.gez}>
            <Kisayollar
              grup="Alışkanlıklar"
              liste={[
                {
                  tus: "ArrowLeft",
                  aciklama: "Önceki hafta",
                  eylem: onceki ? () => setKod(onceki) : null,
                },
                {
                  tus: "ArrowRight",
                  aciklama: "Sonraki hafta",
                  eylem: sonraki ? () => setKod(sonraki) : null,
                },
                {
                  tus: "t",
                  aciklama: "Bu haftaya dön",
                  eylem: secili !== buKod ? () => setKod(buKod) : null,
                },
              ]}
            />
            <Dugme
              tur="sade"
              ikon={<ChevronLeft size={16} />}
              disabled={!onceki}
              onClick={() => onceki && setKod(onceki)}
              aria-label="Önceki hafta"
            />
            <Etiket tur={secili === buKod ? "vurgu" : "sade"}>{secili}</Etiket>
            <Dugme
              tur="sade"
              ikon={<ChevronRight size={16} />}
              disabled={!sonraki}
              onClick={() => sonraki && setKod(sonraki)}
              aria-label="Sonraki hafta"
            />
          </div>
        }
      />

      {hata && (
        <div className={s.uyari}>
          <span>{hata}</span>
        </div>
      )}

      {kuralDosyasi.hata && (
        <div className={s.uyari}>
          <span>{kuralDosyasi.hata}</span>
        </div>
      )}

      <HabitAdd bugun={bugun} exists={habitExists} onAdd={addHabit} />

      <div className={s.dizi}>
        <Kart dolgulu={false} baslik="Günlük" not="kaçan gün telafi edilmez">
          {veri ? (
            <Izgara
              veri={veri}
              bugun={bugun}
              onCevir={cevir}
              editable={habitEditable}
              canRename={habitCanRename}
              onSave={saveHabit}
              onDelete={deleteHabit}
            />
          ) : (
            <BosDurum baslik="Hafta dosyası yok" metin={`${secili} için kayıt bulunamadı.`} />
          )}
        </Kart>

        <Kart dolgulu={false} baslik="Seriler" not="tüm hafta dosyaları">
          {ozet.aliskanliklar.length === 0 ? (
            <BosDurum baslik="Henüz kayıt yok" />
          ) : (
            <table className={s.seriler}>
              <thead>
                <tr>
                  <th>Alışkanlık</th>
                  <th>Sıklık</th>
                  <th>Seri</th>
                  <th>En uzun</th>
                  <th className={s.izgaraSon}>Toplam</th>
                </tr>
              </thead>
              <tbody>
                {ozet.aliskanliklar.map((a) => (
                  <tr key={a.ad} className={a.aktif ? undefined : s.birakilan}>
                    <td>
                      <span className={s.aliskanlikAd}>{a.ad}</span>
                      {!a.aktif && <span className={s.aliskanlikSiklik}>bırakıldı</span>}
                    </td>
                    <td>{a.siklik}</td>
                    <td>
                      {a.siklikTip === "haftada" || a.siklikTip === "serbest"
                        ? "—"
                        : `${a.seri} gün`}
                    </td>
                    <td>{a.enUzun} gün</td>
                    <td className={s.izgaraSon}>{a.toplam} gün</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Kart>
      </div>
    </>
  );
}
