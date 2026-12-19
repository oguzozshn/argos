import { useEffect, useRef, useState } from "react";
import { EN_UZUN_METIN, etiketAyir, yeniKayitId, type Kayit } from "@ortak/gunluk";
import { Dugme } from "@/ui/bilesenler";
import { bildir } from "@/ui/toast";
import { kayitYaz } from "./depo";
import { simdiYerel } from "./zaman";
import s from "./gunluk.module.css";

interface Taslak {
  baslik: string;
  metin: string;
  etiketler: string;
}

/**
 * Unsaved drafts, kept outside the component: leaving the screen or the
 * phone locking Günlük in the background does not throw the text away.
 * Memory only; they are gone when the app closes.
 */
const taslaklar = new Map<string, Taslak>();
const taslakAnahtari = (gun: string, id: string | null) => `${gun}:${id ?? "yeni"}`;

/** Entries of the day with an open draft: `null` is a new entry. Reopens editors after a lock. */
export function taslakIdleri(gun: string): (string | null)[] {
  const out: (string | null)[] = [];
  for (const k of taslaklar.keys()) {
    if (!k.startsWith(gun + ":")) continue;
    const id = k.slice(gun.length + 1);
    out.push(id === "yeni" ? null : id);
  }
  return out;
}

/** Writes a new entry (`kayit` absent) or edits one. Ctrl+Enter saves, Esc cancels. */
export function KayitDuzenleyici({
  gun,
  kayit,
  onBitti,
}: {
  gun: string;
  kayit?: Kayit;
  onBitti: () => void;
}) {
  const anahtar = taslakAnahtari(gun, kayit?.id ?? null);
  const [t, setT] = useState<Taslak>(
    () =>
      taslaklar.get(anahtar) ?? {
        baslik: kayit?.baslik ?? "",
        metin: kayit?.metin ?? "",
        etiketler: kayit?.etiketler.join(" ") ?? "",
      },
  );
  const [mesgul, setMesgul] = useState(false);
  const metinRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    taslaklar.set(anahtar, t);
  }, [anahtar, t]);

  // The text box grows with its content instead of scrolling inside itself.
  useEffect(() => {
    const el = metinRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + 2}px`;
  }, [t.metin]);

  const bos = !t.metin.trim() && !t.baslik.trim();
  const uzun = t.metin.length > EN_UZUN_METIN;

  const vazgec = () => {
    taslaklar.delete(anahtar);
    onBitti();
  };

  const kaydet = async () => {
    if (bos || uzun || mesgul) return;
    setMesgul(true);
    const yeni: Kayit = {
      id: kayit?.id ?? yeniKayitId(),
      zaman: kayit?.zaman ?? simdiYerel(),
      baslik: t.baslik.trim(),
      metin: t.metin.replace(/\s+$/, ""),
      etiketler: etiketAyir(t.etiketler),
      ...(kayit ? { duzenlendi: simdiYerel() } : {}),
    };
    try {
      await kayitYaz(gun, yeni);
      taslaklar.delete(anahtar);
      onBitti();
    } catch (e) {
      bildir({ metin: `Kaydedilemedi: ${e instanceof Error ? e.message : String(e)}`, tur: "hata" });
      setMesgul(false);
    }
  };

  return (
    <div
      className={s.duzenleyici}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
          e.preventDefault();
          void kaydet();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          vazgec();
        }
      }}
    >
      <input
        className={s.baslikGiris}
        placeholder="Başlık (isteğe bağlı)"
        aria-label="Başlık"
        value={t.baslik}
        enterKeyHint="next"
        onChange={(e) => setT({ ...t, baslik: e.target.value })}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) {
            e.preventDefault();
            metinRef.current?.focus();
          }
        }}
      />
      <textarea
        ref={metinRef}
        className={s.metinGiris}
        placeholder="Bugün neler oldu? Markdown kullanabilirsin: **kalın**, *eğik*, - liste, # başlık"
        aria-label="Kayıt"
        value={t.metin}
        rows={6}
        autoFocus={!kayit}
        onChange={(e) => setT({ ...t, metin: e.target.value })}
      />
      <input
        className={s.etiketGiris}
        placeholder="Etiketler: aile okul spor"
        aria-label="Etiketler"
        autoCapitalize="none"
        value={t.etiketler}
        onChange={(e) => setT({ ...t, etiketler: e.target.value })}
      />
      {uzun && <p className={s.kilitHata}>Kayıt çok uzun; en fazla {EN_UZUN_METIN.toLocaleString("tr-TR")} karakter.</p>}
      <div className={s.duzenleyiciAlt}>
        <span className={s.ipucu}>Ctrl+Enter kaydeder</span>
        <Dugme tur="sade" onClick={vazgec}>
          Vazgeç
        </Dugme>
        <Dugme tur="dolu" onClick={() => void kaydet()} disabled={bos || uzun || mesgul}>
          {mesgul ? "Kaydediliyor…" : "Kaydet"}
        </Dugme>
      </div>
    </div>
  );
}
