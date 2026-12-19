import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Fingerprint, KeyRound, Lock } from "lucide-react";
import { YanlisParola } from "@ortak/gunluk";
import { Dugme, Giris, Kart, Yuklenirken } from "@/ui/bilesenler";
import { kopru, mobilMi } from "@/veri/kanca";
import { baslat, disDegisim, kasaKilidiniAc, kasaKur, kilitle, tekrarDogrula, useGunluk } from "./depo";
import s from "./gunluk.module.css";

/** Shortest passphrase accepted when the vault is made. */
const EN_KISA_PAROLA = 8;

/**
 * Shows its children only while Günlük is unlocked. Otherwise: the first
 * passphrase (new vault), the passphrase to open it, or the phone's lock.
 * On the phone, Günlük locks again whenever the app goes to the background.
 */
export function KilitKapisi({ children }: { children: ReactNode }) {
  const durum = useGunluk((d) => d.durum);
  const hata = useGunluk((d) => d.hata);

  useEffect(() => {
    void baslat();
    const k = kopru();
    const birak = k?.degisimDinle((olay) => disDegisim(olay.yol));
    const gorunurluk = () => {
      if (!mobilMi()) return;
      const d = useGunluk.getState();
      if (document.visibilityState === "hidden") {
        // Only an open journal locks: the screen-lock prompt itself hides the app.
        if (d.durum === "acik") void kilitle(false);
      } else if (d.durum === "kilitli" && !d.dogrulanmadi) {
        void baslat();
      }
    };
    document.addEventListener("visibilitychange", gorunurluk);
    return () => {
      birak?.();
      document.removeEventListener("visibilitychange", gorunurluk);
    };
  }, []);

  if (durum === "acik") return <>{children}</>;
  if (durum === "bakiliyor") return <Yuklenirken satir={2} />;
  if (durum === "hata") {
    return (
      <Kart baslik="Günlük açılamadı">
        <p className={s.kilitMetin}>{hata}</p>
        <Dugme onClick={() => void baslat()}>Tekrar dene</Dugme>
      </Kart>
    );
  }
  return durum === "yok" ? <Kurulum /> : <ParolaIle />;
}

function Kurulum() {
  const [parola, setParola] = useState("");
  const [tekrar, setTekrar] = useState("");
  const [mesgul, setMesgul] = useState(false);
  const [hata, setHata] = useState<string | null>(null);

  const kisa = parola.length < EN_KISA_PAROLA;
  const farkli = tekrar.length > 0 && parola !== tekrar;

  const gonder = async (e: FormEvent) => {
    e.preventDefault();
    if (kisa || parola !== tekrar) return;
    setMesgul(true);
    setHata(null);
    try {
      await kasaKur(parola);
    } catch (err) {
      setHata(err instanceof Error ? err.message : String(err));
      setMesgul(false);
    }
  };

  return (
    <form className={s.kilit} onSubmit={(e) => void gonder(e)}>
      <span className={s.kilitIkon}>
        <KeyRound size={22} />
      </span>
      <h2 className={s.kilitBaslik}>Günlüğün için bir parola belirle</h2>
      <p className={s.kilitMetin}>
        Kayıtlar bu parolayla şifrelenir; bilgisayarda, telefonda ve eşitleme sunucusunda yalnızca şifreli
        hâlleri durur. Her cihazda parolayı bir kez girersin, sonra cihaz hatırlar.
      </p>
      <p className={s.kilitUyari}>
        Parolayı unutursan kayıtlar açılamaz. Kimse, Argos da dahil, kurtaramaz. Bir yere not et.
      </p>
      <p className={s.kilitMetin}>
        Günlüğü başka bir cihazda zaten kurduysan burada yeni parola belirleme: önce eşitlemenin bitmesini
        bekle, sonra o parolayla aç.
      </p>
      <Giris
        type="password"
        autoComplete="new-password"
        placeholder={`Parola (en az ${EN_KISA_PAROLA} karakter)`}
        aria-label="Parola"
        value={parola}
        onChange={(e) => setParola(e.target.value)}
        autoFocus
      />
      <Giris
        type="password"
        autoComplete="new-password"
        placeholder="Parola (tekrar)"
        aria-label="Parola tekrar"
        enterKeyHint="done"
        value={tekrar}
        onChange={(e) => setTekrar(e.target.value)}
      />
      {farkli && <p className={s.kilitHata}>Parolalar aynı değil.</p>}
      {hata && <p className={s.kilitHata}>{hata}</p>}
      <Dugme tur="dolu" type="submit" disabled={mesgul || kisa || parola !== tekrar}>
        {mesgul ? "Kuruluyor…" : "Günlüğü kur"}
      </Dugme>
    </form>
  );
}

function ParolaIle() {
  const dogrulanmadi = useGunluk((d) => d.dogrulanmadi);
  const [parola, setParola] = useState("");
  const [mesgul, setMesgul] = useState(false);
  const [hata, setHata] = useState<string | null>(null);

  const gonder = async (e: FormEvent) => {
    e.preventDefault();
    if (!parola) return;
    setMesgul(true);
    setHata(null);
    try {
      await kasaKilidiniAc(parola);
    } catch (err) {
      setHata(err instanceof YanlisParola ? "Parola yanlış." : err instanceof Error ? err.message : String(err));
      setMesgul(false);
    }
  };

  return (
    <form className={s.kilit} onSubmit={(e) => void gonder(e)}>
      <span className={s.kilitIkon}>
        <Lock size={22} />
      </span>
      <h2 className={s.kilitBaslik}>Günlük kilitli</h2>
      {dogrulanmadi ? (
        <>
          <p className={s.kilitMetin}>Kimlik doğrulanmadı. Tekrar dene ya da parolanı gir.</p>
          <Dugme ikon={<Fingerprint size={16} />} onClick={() => void tekrarDogrula()}>
            Tekrar dene
          </Dugme>
        </>
      ) : (
        <p className={s.kilitMetin}>
          Bu cihazda günlüğü açmak için parolanı bir kez gir; sonra cihaz hatırlar.
        </p>
      )}
      <Giris
        type="password"
        autoComplete="current-password"
        placeholder="Parola"
        aria-label="Parola"
        enterKeyHint="go"
        value={parola}
        onChange={(e) => setParola(e.target.value)}
        autoFocus={!dogrulanmadi}
      />
      {hata && <p className={s.kilitHata}>{hata}</p>}
      <Dugme tur="dolu" type="submit" disabled={mesgul || !parola}>
        {mesgul ? "Açılıyor…" : "Aç"}
      </Dugme>
    </form>
  );
}
