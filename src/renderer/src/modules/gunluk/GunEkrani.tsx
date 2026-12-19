import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ChevronLeft, ChevronRight, NotebookPen, Pencil, Plus, Trash2 } from "lucide-react";
import { gunEkle } from "@ortak/gun";
import { bosOlcum, gecerliGun, type Kayit, type Olcum } from "@ortak/gunluk";
import { BosDurum, Dugme, EkranBasi, Etiket, Yuklenirken } from "@/ui/bilesenler";
import { bildir, silVeBildir } from "@/ui/toast";
import { useBugun } from "@/veri/kanca";
import { kayitSil, kayitYaz, olcumYaz, useGunluk } from "./depo";
import { KayitDuzenleyici, taslakIdleri } from "./KayitDuzenleyici";
import { KilitKapisi } from "./KilitKapisi";
import { Markdown } from "./Markdown";
import { ENERJI_ADLARI, RUH_ADLARI, saat, uzunTarih } from "./zaman";
import s from "./gunluk.module.css";

export function GunEkrani() {
  return (
    <KilitKapisi>
      <GunSayfasi />
    </KilitKapisi>
  );
}

/**
 * One page per day. With one entry the page stays plain (time, title,
 * text); from the second entry on each becomes a card with its time and
 * title. "Yeni kayıt" always writes into today.
 */
function GunSayfasi() {
  const bugun = useBugun();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const istenen = params.get("gun");
  const gun = istenen && gecerliGun(istenen) ? istenen : bugun;

  const yuklendi = useGunluk((d) => d.yuklendi);
  const g = useGunluk((d) => d.gunler[gun]);
  const kayitlar = g?.kayitlar ?? [];

  // Open editors: null is a new entry. Drafts left by a lock or a screen change reopen.
  const [acik, setAcik] = useState<(string | null)[]>(() => taslakIdleri(gun));
  useEffect(() => setAcik(taslakIdleri(gun)), [gun]);

  // "?yeni=1" (the command palette, the button on another day) opens a new entry on today.
  useEffect(() => {
    if (params.get("yeni") !== "1") return;
    setAcik((a) => (a.includes(null) ? a : [...a, null]));
    setParams({ gun: bugun }, { replace: true });
  }, [params, setParams, bugun]);

  const git = (yeniGun: string) => setParams(yeniGun === bugun ? {} : { gun: yeniGun });
  const duzenle = (id: string | null) => setAcik((a) => (a.includes(id) ? a : [...a, id]));
  const kapat = (id: string | null) => setAcik((a) => a.filter((x) => x !== id));

  const yeniKayit = () => {
    if (gun === bugun) duzenle(null);
    else navigate(`/gunluk?gun=${bugun}&yeni=1`);
  };

  const sil = (k: Kayit) =>
    silVeBildir({
      metin: "Kayıt silindi.",
      sil: () => kayitSil(gun, k.id).then(() => true),
      geriKoy: () => kayitYaz(gun, k).then(() => true),
    });

  const tekli = kayitlar.length === 1 && !acik.includes(kayitlar[0]!.id);

  return (
    <>
      <EkranBasi
        baslik="Günlük"
        sag={
          <Dugme tur="dolu" ikon={<Plus size={15} />} onClick={yeniKayit}>
            Yeni kayıt
          </Dugme>
        }
      />

      <div className={s.gunBasi}>
        <div className={s.gunGezinti}>
          <Dugme tur="sade" ikon={<ChevronLeft size={18} />} aria-label="Önceki gün" onClick={() => git(gunEkle(gun, -1))} />
          <label className={s.gunTarih}>
            <span>{uzunTarih(gun)}</span>
            <input
              type="date"
              className={s.gunSecici}
              value={gun}
              max={bugun}
              aria-label="Gün seç"
              onChange={(e) => gecerliGun(e.target.value) && git(e.target.value)}
            />
          </label>
          <Dugme
            tur="sade"
            ikon={<ChevronRight size={18} />}
            aria-label="Sonraki gün"
            disabled={gun >= bugun}
            onClick={() => git(gunEkle(gun, 1))}
          />
          {gun !== bugun && (
            <Dugme tur="sade" onClick={() => git(bugun)}>
              Bugün
            </Dugme>
          )}
        </div>
        <OlcumSecici gun={gun} olcum={g?.olcum ?? bosOlcum()} />
      </div>

      {!yuklendi ? (
        <Yuklenirken satir={3} />
      ) : (
        <div className={s.kayitlar}>
          {g && g.okunamayan > 0 && (
            <p className={s.uyariSerit}>
              Bu günde {g.okunamayan} kayıt bu anahtarla açılamadı (başka bir kasayla yazılmış olabilir). Dosyada
              duruyor, silinmedi.
            </p>
          )}

          {kayitlar.length === 0 && !acik.includes(null) && (
            <BosDurum
              ikon={<NotebookPen size={20} />}
              baslik={gun === bugun ? "Bugün için henüz kayıt yok" : "Bu gün için kayıt yok"}
              metin={gun === bugun ? undefined : "Yeni kayıt her zaman bugüne yazılır."}
              eylem={
                <Dugme tur="dolu" ikon={<Plus size={15} />} onClick={yeniKayit}>
                  {gun === bugun ? "Yaz" : "Bugüne yaz"}
                </Dugme>
              }
            />
          )}

          {tekli ? (
            <TekKayit kayit={kayitlar[0]!} onDuzenle={() => duzenle(kayitlar[0]!.id)} onSil={() => sil(kayitlar[0]!)} />
          ) : (
            kayitlar.map((k) =>
              acik.includes(k.id) ? (
                <div key={k.id} className={s.kayitKart}>
                  <KayitDuzenleyici gun={gun} kayit={k} onBitti={() => kapat(k.id)} />
                </div>
              ) : (
                <KayitKarti key={k.id} kayit={k} onDuzenle={() => duzenle(k.id)} onSil={() => sil(k)} />
              ),
            )
          )}

          {acik.includes(null) && (
            <div className={s.kayitKart}>
              <KayitDuzenleyici gun={gun} onBitti={() => kapat(null)} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

function Eylemler({ onDuzenle, onSil }: { onDuzenle: () => void; onSil: () => void }) {
  return (
    <div className={s.kayitEylem}>
      <Dugme tur="sade" ikon={<Pencil size={15} />} aria-label="Düzenle" onClick={onDuzenle} />
      <Dugme tur="sade" ikon={<Trash2 size={15} />} aria-label="Sil" onClick={onSil} />
    </div>
  );
}

function Etiketler({ etiketler }: { etiketler: string[] }) {
  if (etiketler.length === 0) return null;
  return (
    <div className={s.etiketler}>
      {etiketler.map((e) => (
        <Etiket key={e}>#{e}</Etiket>
      ))}
    </div>
  );
}

const zamanMetni = (k: Kayit) => saat(k.zaman) + (k.duzenlendi ? " · düzenlendi" : "");

/** The only entry of the day: no card, just the writing. */
function TekKayit({ kayit, onDuzenle, onSil }: { kayit: Kayit; onDuzenle: () => void; onSil: () => void }) {
  return (
    <article className={s.tekKayit}>
      <div className={s.kayitUst}>
        <span className={s.kayitSaat}>{zamanMetni(kayit)}</span>
        <Eylemler onDuzenle={onDuzenle} onSil={onSil} />
      </div>
      {kayit.baslik && <h2 className={s.kayitBaslik}>{kayit.baslik}</h2>}
      <Markdown metin={kayit.metin} />
      <Etiketler etiketler={kayit.etiketler} />
    </article>
  );
}

function KayitKarti({ kayit, onDuzenle, onSil }: { kayit: Kayit; onDuzenle: () => void; onSil: () => void }) {
  return (
    <article className={s.kayitKart}>
      <div className={s.kayitUst}>
        <span className={s.kayitSaat}>{saat(kayit.zaman)}</span>
        {kayit.baslik && <h2 className={s.kayitKartBaslik}>{kayit.baslik}</h2>}
        {kayit.duzenlendi && <span className={s.ipucu}>düzenlendi</span>}
        <Eylemler onDuzenle={onDuzenle} onSil={onSil} />
      </div>
      <Markdown metin={kayit.metin} />
      <Etiketler etiketler={kayit.etiketler} />
    </article>
  );
}

/** The day's mood and energy, 1–5 each. Tapping the chosen score again clears it. */
function OlcumSecici({ gun, olcum }: { gun: string; olcum: Olcum }) {
  const yaz = (yeni: Olcum) =>
    void olcumYaz(gun, yeni).catch((e: unknown) =>
      bildir({ metin: `Kaydedilemedi: ${e instanceof Error ? e.message : String(e)}`, tur: "hata" }),
    );
  return (
    <div className={s.olcumler}>
      <PuanSatiri
        ad="Ruh hali"
        adlar={RUH_ADLARI}
        deger={olcum.ruh}
        onSec={(v) => yaz({ ...olcum, ruh: v })}
      />
      <PuanSatiri
        ad="Enerji"
        duz
        adlar={ENERJI_ADLARI}
        deger={olcum.enerji}
        onSec={(v) => yaz({ ...olcum, enerji: v })}
      />
    </div>
  );
}

function PuanSatiri({
  ad,
  duz = false,
  adlar,
  deger,
  onSec,
}: {
  ad: string;
  /** Plain accent instead of the mood colours: low energy is not "bad". */
  duz?: boolean;
  adlar: readonly string[];
  deger: number | null;
  onSec: (v: number | null) => void;
}) {
  return (
    <div className={s.puanSatiri} role="radiogroup" aria-label={ad}>
      <span className={s.puanAd}>{ad}</span>
      <div className={s.puanlar}>
        {adlar.map((etiket, i) => {
          const v = i + 1;
          const secili = deger === v;
          return (
            <button
              key={v}
              type="button"
              role="radio"
              aria-checked={secili}
              title={etiket}
              aria-label={`${ad}: ${v}, ${etiket}`}
              className={secili ? `${s.puan} ${s.puanSecili}` : s.puan}
              data-puan={duz ? undefined : v}
              onClick={() => onSec(secili ? null : v)}
            >
              {v}
            </button>
          );
        })}
      </div>
      <span className={s.puanEtiket}>{deger ? adlar[deger - 1] : "—"}</span>
    </div>
  );
}
