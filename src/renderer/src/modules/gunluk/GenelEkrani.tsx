import { useEffect, useMemo, useRef, useState, type FormEvent, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { ChevronLeft, ChevronRight, Lock } from "lucide-react";
import { gunEkle, haftaninGunu } from "@ortak/gun";
import { YanlisParola, type Gun } from "@ortak/gunluk";
import { Dugme, EkranBasi, Giris, Kart } from "@/ui/bilesenler";
import { bildir } from "@/ui/toast";
import { useBugun } from "@/veri/kanca";
import { kilitle, parolaDegistir, useGunluk } from "./depo";
import { KilitKapisi } from "./KilitKapisi";
import { ENERJI_ADLARI, kisaTarih, RUH_ADLARI } from "./zaman";
import s from "./genel.module.css";

export function GenelEkrani() {
  return (
    <KilitKapisi>
      <Genel />
    </KilitKapisi>
  );
}

function Genel() {
  const gunler = useGunluk((d) => d.gunler);
  return (
    <>
      <EkranBasi baslik="Genel bakış" altyazi="Ruh hali, enerji ve yazdığın günler" />
      <div className={s.duzen}>
        <Kart baslik="Ruh hali ve enerji">
          <OlcumGrafigi gunler={gunler} />
        </Kart>
        <Kart baslik="Yıl">
          <YilTakvimi gunler={gunler} />
        </Kart>
        <Guvenlik />
      </div>
    </>
  );
}

const AY_ADLARI = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
const GUN_KISA = ["Pt", "Sa", "Ça", "Pe", "Cu", "Ct", "Pz"];

function hucreAciklamasi(gun: string, g: Gun | undefined): string {
  const parcalar = [kisaTarih(gun)];
  if (g?.olcum.ruh) parcalar.push(`Ruh hali: ${g.olcum.ruh} (${RUH_ADLARI[g.olcum.ruh - 1]})`);
  if (g?.olcum.enerji) parcalar.push(`Enerji: ${g.olcum.enerji} (${ENERJI_ADLARI[g.olcum.enerji - 1]})`);
  const n = g?.kayitlar.length ?? 0;
  parcalar.push(n === 0 ? "kayıt yok" : `${n} kayıt`);
  return parcalar.join(" · ");
}

/* --- year calendar heatmap ------------------------------------------------- */

/**
 * Twelve small month calendars, each day coloured by its mood (red 1 … blue
 * 5). A day with entries but no mood gets a ring; an empty day stays plain.
 * Tapping a day opens it.
 */
function YilTakvimi({ gunler }: { gunler: Record<string, Gun> }) {
  const bugun = useBugun();
  const navigate = useNavigate();
  const [yil, setYil] = useState(() => Number(bugun.slice(0, 4)));
  const [ipucu, setIpucu] = useState<{ metin: string; x: number; y: number } | null>(null);
  const kutuRef = useRef<HTMLDivElement>(null);

  const ilkYil = useMemo(() => {
    const yillar = Object.keys(gunler).map((g) => Number(g.slice(0, 4)));
    return Math.min(Number(bugun.slice(0, 4)), ...yillar);
  }, [gunler, bugun]);

  const yazilanGun = Object.keys(gunler).filter((g) => g.startsWith(`${yil}-`) && (gunler[g]?.kayitlar.length ?? 0) > 0).length;

  const goster = (el: HTMLElement, metin: string) => {
    const kutu = kutuRef.current?.getBoundingClientRect();
    const r = el.getBoundingClientRect();
    if (!kutu) return;
    setIpucu({ metin, x: r.left - kutu.left + r.width / 2, y: r.top - kutu.top });
  };

  return (
    <div className={s.yil} ref={kutuRef} onPointerLeave={() => setIpucu(null)}>
      <div className={s.yilBasi}>
        <Dugme tur="sade" ikon={<ChevronLeft size={16} />} aria-label="Önceki yıl" disabled={yil <= ilkYil} onClick={() => setYil(yil - 1)} />
        <span className={s.yilAd}>{yil}</span>
        <Dugme
          tur="sade"
          ikon={<ChevronRight size={16} />}
          aria-label="Sonraki yıl"
          disabled={yil >= Number(bugun.slice(0, 4))}
          onClick={() => setYil(yil + 1)}
        />
        <span className={s.yilNot}>{yazilanGun} gün yazıldı</span>
      </div>

      <div className={s.aylar}>
        {AY_ADLARI.map((ad, ay) => {
          const ilk = `${yil}-${String(ay + 1).padStart(2, "0")}-01`;
          const bosluk = haftaninGunu(ilk);
          const gunSayisi = new Date(Date.UTC(yil, ay + 1, 0)).getUTCDate();
          return (
            <div key={ad} className={s.ay}>
              <div className={s.ayAd}>{ad}</div>
              <div className={s.ayIzgara} role="grid" aria-label={`${ad} ${yil}`}>
                {GUN_KISA.map((g) => (
                  <span key={g} className={s.haftaGunu} aria-hidden="true">
                    {g}
                  </span>
                ))}
                {Array.from({ length: bosluk }, (_, i) => (
                  <span key={`b${i}`} />
                ))}
                {Array.from({ length: gunSayisi }, (_, i) => {
                  const gun = gunEkle(ilk, i);
                  const g = gunler[gun];
                  const ruh = g?.olcum.ruh ?? null;
                  const kayitVar = (g?.kayitlar.length ?? 0) > 0;
                  const gelecek = gun > bugun;
                  const metin = hucreAciklamasi(gun, g);
                  return (
                    <button
                      key={gun}
                      type="button"
                      className={[s.hucre, !ruh && kayitVar && s.hucreKayit, gun === bugun && s.hucreBugun].filter(Boolean).join(" ")}
                      data-ruh={ruh ?? undefined}
                      disabled={gelecek}
                      aria-label={metin}
                      onPointerEnter={(e) => goster(e.currentTarget, metin)}
                      onFocus={(e) => goster(e.currentTarget, metin)}
                      onBlur={() => setIpucu(null)}
                      onClick={() => navigate(`/gunluk?gun=${gun}`)}
                    />
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {ipucu && (
        <div className={s.ipucuKutu} style={{ left: ipucu.x, top: ipucu.y }} role="tooltip">
          {ipucu.metin}
        </div>
      )}

      <div className={s.lejant} aria-label="Renkler">
        <span className={s.lejantAd}>Ruh hali</span>
        {RUH_ADLARI.map((ad, i) => (
          <span key={ad} className={s.lejantOge}>
            <span className={s.hucre} data-ruh={i + 1} aria-hidden="true" />
            {i + 1} {ad}
          </span>
        ))}
        <span className={s.lejantOge}>
          <span className={`${s.hucre} ${s.hucreKayit}`} aria-hidden="true" />
          Kayıt var, puan yok
        </span>
      </div>
    </div>
  );
}

/* --- mood and energy chart ------------------------------------------------- */

const ARALIKLAR = [
  { gun: 30, ad: "30 gün" },
  { gun: 90, ad: "90 gün" },
  { gun: 365, ad: "1 yıl" },
] as const;

const SERILER = [
  { anahtar: "ruh", ad: "Ruh hali", renk: "var(--seri-ruh)", adlar: RUH_ADLARI },
  { anahtar: "enerji", ad: "Enerji", renk: "var(--seri-enerji)", adlar: ENERJI_ADLARI },
] as const;

/** Width of the chart's box, following resizes (the phone turns, the window narrows). */
function useGenislik<T extends HTMLElement>(): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [en, setEn] = useState(600);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([g]) => g && setEn(Math.round(g.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, en];
}

/**
 * Mood and energy, one line each, on the same 1–5 scale. Missing days break
 * the line. A crosshair follows the pointer and reads both values; a table
 * shows the same numbers without hovering.
 */
function OlcumGrafigi({ gunler }: { gunler: Record<string, Gun> }) {
  const bugun = useBugun();
  const [aralik, setAralik] = useState<number>(30);
  const [tablo, setTablo] = useState(false);
  const [imlec, setImlec] = useState<number | null>(null);
  const [kutuRef, en] = useGenislik<HTMLDivElement>();

  const gunListesi = useMemo(() => Array.from({ length: aralik }, (_, i) => gunEkle(bugun, i - aralik + 1)), [aralik, bugun]);
  const degerler = gunListesi.map((gun) => ({ gun, ruh: gunler[gun]?.olcum.ruh ?? null, enerji: gunler[gun]?.olcum.enerji ?? null }));
  const veriVar = degerler.some((d) => d.ruh !== null || d.enerji !== null);

  const Y = 200;
  const ust = 12;
  const alt = 24;
  const sol = 28;
  const sag = 76;
  const cizimEn = Math.max(en - sol - sag, 60);
  const x = (i: number) => sol + (aralik === 1 ? cizimEn / 2 : (i / (aralik - 1)) * cizimEn);
  const y = (v: number) => ust + ((5 - v) / 4) * (Y - ust - alt);
  const isaretli = aralik <= 31;

  const yol = (anahtar: "ruh" | "enerji") => {
    let d = "";
    let onceki = false;
    degerler.forEach((p, i) => {
      const v = p[anahtar];
      if (v === null) {
        onceki = false;
        return;
      }
      d += `${onceki ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`;
      onceki = true;
    });
    return d;
  };

  // Points with no neighbour on either side would be invisible as a line.
  const yalniz = (anahtar: "ruh" | "enerji", i: number) =>
    degerler[i]![anahtar] !== null && (degerler[i - 1]?.[anahtar] ?? null) === null && (degerler[i + 1]?.[anahtar] ?? null) === null;

  // End labels: at each series' last value, nudged apart when they collide.
  const sonlar = SERILER.map((sr) => {
    for (let i = degerler.length - 1; i >= 0; i--) {
      const v = degerler[i]![sr.anahtar];
      if (v !== null) return { sr, y: y(v) };
    }
    return null;
  }).filter((v): v is NonNullable<typeof v> => v !== null);
  if (sonlar.length === 2 && Math.abs(sonlar[0]!.y - sonlar[1]!.y) < 14) {
    const orta = (sonlar[0]!.y + sonlar[1]!.y) / 2;
    sonlar[0]!.y = orta - 7;
    sonlar[1]!.y = orta + 7;
  }

  const imlecBul = (clientX: number, kutu: DOMRect) => {
    const px = clientX - kutu.left;
    const i = Math.round(((px - sol) / cizimEn) * (aralik - 1));
    setImlec(Math.min(Math.max(i, 0), aralik - 1));
  };

  // Date labels at least ~64px apart, in whole weeks or months, so they never touch.
  const gunPx = cizimEn / Math.max(aralik - 1, 1);
  const etiketAdimi = [7, 14, 30, 61, 91, 182].find((adim) => adim * gunPx >= 64) ?? 182;
  const secilen = imlec !== null ? degerler[imlec] : null;

  return (
    // Measured box: always mounted, so the width is known when the chart appears.
    <div className={s.grafik} ref={kutuRef}>
      <div className={s.grafikUst}>
        <div className={s.aralikSec} role="group" aria-label="Zaman aralığı">
          {ARALIKLAR.map((a) => (
            <button
              key={a.gun}
              type="button"
              aria-pressed={aralik === a.gun}
              className={aralik === a.gun ? `${s.aralikDugme} ${s.aralikSecili}` : s.aralikDugme}
              onClick={() => setAralik(a.gun)}
            >
              {a.ad}
            </button>
          ))}
        </div>
        <div className={s.seriLejant}>
          {SERILER.map((sr) => (
            <span key={sr.anahtar} className={s.lejantOge}>
              <span className={s.seriCizgi} style={{ background: sr.renk }} aria-hidden="true" />
              {sr.ad}
            </span>
          ))}
        </div>
        <Dugme tur="sade" onClick={() => setTablo(!tablo)} aria-pressed={tablo}>
          {tablo ? "Grafik" : "Tablo"}
        </Dugme>
      </div>

      {!veriVar ? (
        <p className={s.bosNot}>Bu aralıkta ruh hali ya da enerji puanı yok. Gün sayfasından puan verebilirsin.</p>
      ) : tablo ? (
        <div className={s.tabloKutu}>
          <table className={s.tablo}>
            <thead>
              <tr>
                <th>Gün</th>
                <th>Ruh hali</th>
                <th>Enerji</th>
              </tr>
            </thead>
            <tbody>
              {[...degerler].reverse().filter((d) => d.ruh !== null || d.enerji !== null).map((d) => (
                <tr key={d.gun}>
                  <td>{kisaTarih(d.gun)}</td>
                  <td>{d.ruh ? `${d.ruh} · ${RUH_ADLARI[d.ruh - 1]}` : "—"}</td>
                  <td>{d.enerji ? `${d.enerji} · ${ENERJI_ADLARI[d.enerji - 1]}` : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className={s.svgKutu}>
          <svg
            width={en}
            height={Y}
            role="img"
            aria-label={`Son ${aralik} günün ruh hali ve enerji puanları`}
            onPointerMove={(e) => imlecBul(e.clientX, e.currentTarget.getBoundingClientRect())}
            onPointerDown={(e) => imlecBul(e.clientX, e.currentTarget.getBoundingClientRect())}
            onPointerLeave={() => setImlec(null)}
          >
            {[1, 2, 3, 4, 5].map((v) => (
              <g key={v}>
                <line x1={sol} x2={sol + cizimEn} y1={y(v)} y2={y(v)} className={s.izgara} />
                <text x={sol - 8} y={y(v)} className={s.eksenMetin} textAnchor="end" dominantBaseline="middle">
                  {v}
                </text>
              </g>
            ))}
            {gunListesi.map((gun, i) =>
              (aralik - 1 - i) % etiketAdimi === 0 ? (
                <text key={gun} x={x(i)} y={Y - 6} className={s.eksenMetin} textAnchor={i === aralik - 1 ? "end" : "middle"}>
                  {kisaTarih(gun).replace(/ \d{4}$/, "")}
                </text>
              ) : null,
            )}
            {imlec !== null && <line x1={x(imlec)} x2={x(imlec)} y1={ust} y2={Y - alt} className={s.imlec} />}
            {SERILER.map((sr) => (
              <g key={sr.anahtar}>
                <path d={yol(sr.anahtar)} fill="none" stroke={sr.renk} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
                {degerler.map((p, i) => {
                  const v = p[sr.anahtar];
                  if (v === null || !(isaretli || yalniz(sr.anahtar, i) || imlec === i)) return null;
                  return <circle key={p.gun} cx={x(i)} cy={y(v)} r={4} fill={sr.renk} className={s.nokta} />;
                })}
              </g>
            ))}
            {sonlar.map(({ sr, y: ly }) => (
              <text key={sr.anahtar} x={sol + cizimEn + 8} y={ly} className={s.sonEtiket} dominantBaseline="middle">
                {sr.ad}
              </text>
            ))}
          </svg>
          {secilen && imlec !== null && (
            <div
              className={s.grafikIpucu}
              style={{ left: Math.min(Math.max(x(imlec), 90), en - 90) }}
              role="status"
            >
              <strong>{kisaTarih(secilen.gun)}</strong>
              {SERILER.map((sr) => {
                const v = secilen[sr.anahtar];
                return (
                  <span key={sr.anahtar} className={s.ipucuSatir}>
                    <span className={s.seriCizgi} style={{ background: sr.renk }} aria-hidden="true" />
                    {sr.ad}: {v ? `${v} · ${sr.adlar[v - 1]}` : "—"}
                  </span>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/* --- security ---------------------------------------------------------------- */

function Guvenlik() {
  const [acik, setAcik] = useState(false);
  const [eski, setEski] = useState("");
  const [yeni, setYeni] = useState("");
  const [tekrar, setTekrar] = useState("");
  const [mesgul, setMesgul] = useState(false);
  const [hata, setHata] = useState<string | null>(null);

  const degistir = async (e: FormEvent) => {
    e.preventDefault();
    if (yeni.length < 8 || yeni !== tekrar) return;
    setMesgul(true);
    setHata(null);
    try {
      await parolaDegistir(eski, yeni);
      bildir({ metin: "Parola değişti. Diğer cihazlar eşitlemeden sonra yeni parolayı ister, ama hatırladıkları anahtarla açılmaya devam eder." });
      setAcik(false);
      setEski("");
      setYeni("");
      setTekrar("");
    } catch (err) {
      setHata(err instanceof YanlisParola ? "Şu anki parola yanlış." : err instanceof Error ? err.message : String(err));
    } finally {
      setMesgul(false);
    }
  };

  return (
    <Kart baslik="Güvenlik">
      <p className={s.guvenlikMetin}>
        Kayıtlar uçtan uca şifreli; bu cihaz anahtarı güvenli depoda tutuyor. Parolayı unutursan kayıtlar
        açılamaz.
      </p>
      <div className={s.guvenlikEylem}>
        <Dugme onClick={() => setAcik(!acik)}>Parolayı değiştir</Dugme>
        <Dugme
          tur="sade"
          ikon={<Lock size={15} />}
          onClick={() => void kilitle(true)}
          title="Bu cihaz anahtarı unutur; bir dahaki sefere parola sorulur."
        >
          Bu cihazda kilitle
        </Dugme>
      </div>
      {acik && (
        <form className={s.parolaForm} onSubmit={(e) => void degistir(e)}>
          <Giris type="password" autoComplete="current-password" placeholder="Şu anki parola" aria-label="Şu anki parola" value={eski} onChange={(e) => setEski(e.target.value)} />
          <Giris type="password" autoComplete="new-password" placeholder="Yeni parola (en az 8 karakter)" aria-label="Yeni parola" value={yeni} onChange={(e) => setYeni(e.target.value)} />
          <Giris type="password" autoComplete="new-password" placeholder="Yeni parola (tekrar)" aria-label="Yeni parola tekrar" value={tekrar} onChange={(e) => setTekrar(e.target.value)} />
          {tekrar && yeni !== tekrar && <p className={s.hata}>Parolalar aynı değil.</p>}
          {hata && <p className={s.hata}>{hata}</p>}
          <Dugme tur="dolu" type="submit" disabled={mesgul || !eski || yeni.length < 8 || yeni !== tekrar}>
            {mesgul ? "Değiştiriliyor…" : "Değiştir"}
          </Dugme>
        </form>
      )}
    </Kart>
  );
}
