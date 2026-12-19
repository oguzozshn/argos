import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Search, X } from "lucide-react";
import { kayitEslesir, ozet } from "@ortak/gunluk";
import { BosDurum, Dugme, EkranBasi, Giris, Yuklenirken } from "@/ui/bilesenler";
import { useGunluk } from "./depo";
import { KilitKapisi } from "./KilitKapisi";
import { kisaTarih, saat } from "./zaman";
import s from "./ara.module.css";

export function AraEkrani() {
  return (
    <KilitKapisi>
      <Arama />
    </KilitKapisi>
  );
}

/** Most results drawn at once; a broad query on years of entries stays quick. */
const EN_FAZLA = 200;

/** Search runs here, over the decrypted entries; nothing leaves the device. */
function Arama() {
  const gunler = useGunluk((d) => d.gunler);
  const yuklendi = useGunluk((d) => d.yuklendi);
  const [sorgu, setSorgu] = useState("");
  const [secili, setSecili] = useState<string[]>([]);

  const tumKayitlar = useMemo(
    () =>
      Object.values(gunler)
        .flatMap((g) => g.kayitlar.map((k) => ({ gun: g.gun, k })))
        .sort((a, b) => b.gun.localeCompare(a.gun) || b.k.zaman.localeCompare(a.k.zaman)),
    [gunler],
  );

  const etiketSayilari = useMemo(() => {
    const m = new Map<string, number>();
    for (const { k } of tumKayitlar) for (const e of k.etiketler) m.set(e, (m.get(e) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "tr"));
  }, [tumKayitlar]);

  const sonuclar = useMemo(
    () => tumKayitlar.filter(({ k }) => kayitEslesir(k, sorgu, secili)),
    [tumKayitlar, sorgu, secili],
  );

  const aramaVar = sorgu.trim() !== "" || secili.length > 0;
  const degistir = (e: string) => setSecili((x) => (x.includes(e) ? x.filter((y) => y !== e) : [...x, e]));

  return (
    <>
      <EkranBasi baslik="Ara" altyazi={`${tumKayitlar.length} kayıt · arama yalnızca bu cihazda yapılır`} />
      <div className={s.aramaCubugu}>
        <Giris
          ikon={<Search size={15} />}
          type="search"
          enterKeyHint="search"
          placeholder="Kayıtlarda ara"
          aria-label="Kayıtlarda ara"
          value={sorgu}
          onChange={(e) => setSorgu(e.target.value)}
          autoFocus
        />
        {aramaVar && (
          <Dugme
            tur="sade"
            ikon={<X size={15} />}
            aria-label="Aramayı temizle"
            onClick={() => {
              setSorgu("");
              setSecili([]);
            }}
          />
        )}
      </div>

      {etiketSayilari.length > 0 && (
        <div className={s.etiketFiltre} aria-label="Etiketle süz">
          {etiketSayilari.map(([e, n]) => (
            <button
              key={e}
              type="button"
              aria-pressed={secili.includes(e)}
              className={secili.includes(e) ? `${s.cip} ${s.cipSecili}` : s.cip}
              onClick={() => degistir(e)}
            >
              #{e} <span className={s.cipSayi}>{n}</span>
            </button>
          ))}
        </div>
      )}

      {!yuklendi ? (
        <Yuklenirken satir={4} />
      ) : sonuclar.length === 0 ? (
        <BosDurum baslik={aramaVar ? "Eşleşen kayıt yok" : "Henüz kayıt yok"} />
      ) : (
        <ol className={s.sonuclar}>
          {sonuclar.slice(0, EN_FAZLA).map(({ gun, k }) => (
            <li key={`${gun}/${k.id}`}>
              <Link className={s.sonuc} to={`/gunluk?gun=${gun}`}>
                <span className={s.sonucUst}>
                  <span className={s.sonucTarih}>
                    {kisaTarih(gun)} · {saat(k.zaman)}
                  </span>
                  {k.baslik && <span className={s.sonucBaslik}>{k.baslik}</span>}
                </span>
                <span className={s.sonucOzet}>{ozet(k, sorgu)}</span>
                {k.etiketler.length > 0 && (
                  <span className={s.sonucEtiket}>{k.etiketler.map((e) => `#${e}`).join(" ")}</span>
                )}
              </Link>
            </li>
          ))}
          {sonuclar.length > EN_FAZLA && (
            <li className={s.fazla}>
              İlk {EN_FAZLA} sonuç gösteriliyor ({sonuclar.length} eşleşme). Aramayı daralt.
            </li>
          )}
        </ol>
      )}
    </>
  );
}
