import { ChevronLeft, ChevronRight, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { addHabitRule, addHabitToWeek, hasHabit, isoWeek, newWeek, weekCode } from "@ortak/hafta-kur";
import { GUN_KISA, TUM_GUNLER } from "@ortak/gun";
import { aliskanlikCevir } from "@ortak/plan-islem";
import type { Hafta as HaftaTipi, Siklik } from "@ortak/plan";
import { aliskanlikOzet, siklikMetni, siklikOku, type Kurallar } from "@ortak/ozet";
import { BosDurum, Dugme, EkranBasi, Etiket, Giris, Kart, Yuklenirken } from "@/ui/bilesenler";
import { Kisayollar } from "@/ui/Kisayollar";
import { useProgramWeek } from "@/ui/ProgramDays";
import { dosyaDegistir, useDosya } from "@/veri/kanca";
import { usePlanVerisi } from "@/veri/plan";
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
}: {
  veri: HaftaTipi;
  bugun: string;
  onCevir: (ad: string, gunNo: number) => void;
}) {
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
          return (
            <tr key={a.ad}>
              <td>
                <span className={s.aliskanlikAd}>{a.ad}</span>
                <span className={s.aliskanlikSiklik}>{siklikMetni(sik)}</span>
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
                const metin = c.status === "done" ? "☑" : c.status === "skipped" ? "–" : harf;
                const durum = { done: "yapıldı", skipped: "atlandı", missed: "kaçtı", planned: ileride ? "planlı" : "bugün", rest: "", none: "" }[c.status];
                return (
                  <td key={c.date} className={c.date === bugun ? s.bugunSutun : undefined}>
                    <button
                      type="button"
                      className={[
                        s.hucre,
                        c.status === "done" && s.hucreYapildi,
                        c.status === "missed" && s.hucreKacti,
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
  const [kind, setKind] = useState<FrequencyKind>("every");
  const [days, setDays] = useState<number[]>([1, 3, 5]);
  const [count, setCount] = useState(3);
  const [every, setEvery] = useState(2);
  const [busy, setBusy] = useState(false);

  const trimmed = name.trim();
  const duplicate = trimmed !== "" && exists(trimmed);
  const ready = trimmed !== "" && !duplicate && !busy && (kind !== "days" || days.length > 0);

  const frequency = (): Siklik => {
    if (kind === "days") return { tip: "gunler", gunler: [...days].sort((a, b) => a - b) };
    if (kind === "perWeek") return { tip: "haftada", adet: count };
    if (kind === "interval") return { tip: "aralik", her: every, baslangic: bugun };
    if (kind === "free") return { tip: "serbest" };
    return { tip: "gunler", gunler: [...TUM_GUNLER] };
  };

  const add = async () => {
    if (!ready) return;
    setBusy(true);
    const ok = await onAdd(trimmed, frequency());
    setBusy(false);
    if (ok) setName("");
  };

  return (
    <div className={s.ekle}>
      <div className={s.ekleSatir}>
        <Giris
          value={name}
          placeholder="Yeni alışkanlık: Yoga"
          aria-label="Yeni alışkanlığın adı"
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && void add()}
        />
        <select
          className={s.secim}
          value={kind}
          aria-label="Sıklık"
          onChange={(e) => setKind(e.target.value as FrequencyKind)}
        >
          {(Object.keys(FREQUENCY_LABELS) as FrequencyKind[]).map((k) => (
            <option key={k} value={k}>
              {FREQUENCY_LABELS[k]}
            </option>
          ))}
        </select>
        {kind === "perWeek" && (
          <label className={s.sayiAlan}>
            <input
              type="number"
              className={s.sayi}
              min={1}
              max={7}
              value={count}
              aria-label="Haftada kaç gün"
              onChange={(e) => setCount(Math.max(1, Math.min(7, Number(e.target.value) || 1)))}
            />
            gün
          </label>
        )}
        {kind === "interval" && (
          <label className={s.sayiAlan}>
            <input
              type="number"
              className={s.sayi}
              min={2}
              max={14}
              value={every}
              aria-label="Kaç günde bir"
              onChange={(e) => setEvery(Math.max(2, Math.min(14, Number(e.target.value) || 2)))}
            />
            günde bir, bugünden
          </label>
        )}
        <Dugme tur="dolu" ikon={<Plus size={15} />} onClick={() => void add()} disabled={!ready}>
          Ekle
        </Dugme>
      </div>
      {kind === "days" && (
        <div className={s.gunSecim} role="group" aria-label="Günler">
          {GUN_KISA.map((ad, i) => {
            const no = i + 1;
            const on = days.includes(no);
            return (
              <button
                key={ad}
                type="button"
                aria-pressed={on}
                className={on ? `${s.gunKutu} ${s.gunKutuSecili}` : s.gunKutu}
                onClick={() => setDays(on ? days.filter((d) => d !== no) : [...days, no])}
              >
                {ad}
              </button>
            );
          })}
        </div>
      )}
      {duplicate && <p className={s.ekleNot}>Bu adla bir alışkanlık zaten var.</p>}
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

  const { veri, yukleniyor, hata, disaridanDegisti, yaz } = useDosya<HaftaTipi>(`${secili}.json`);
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
            <Izgara veri={veri} bugun={bugun} onCevir={cevir} />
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
