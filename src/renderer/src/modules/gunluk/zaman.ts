import { isoyaTarih } from "@ortak/gun";

/** Local time now as "2026-12-19T21:04", the form entries store. */
export function simdiYerel(d = new Date()): string {
  const iki = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${iki(d.getMonth() + 1)}-${iki(d.getDate())}T${iki(d.getHours())}:${iki(d.getMinutes())}`;
}

/** "21:04" from "2026-12-19T21:04". */
export const saat = (zaman: string): string => zaman.slice(11, 16);

/** "19 Aralık 2026, Cumartesi". */
export function uzunTarih(gun: string): string {
  const d = isoyaTarih(gun);
  const tarih = d.toLocaleDateString("tr-TR", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
  const haftaGunu = d.toLocaleDateString("tr-TR", { weekday: "long", timeZone: "UTC" });
  return `${tarih}, ${haftaGunu}`;
}

/** "19 Ara 2026". */
export const kisaTarih = (gun: string): string =>
  isoyaTarih(gun).toLocaleDateString("tr-TR", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export const RUH_ADLARI = ["Çok kötü", "Kötü", "İdare eder", "İyi", "Çok iyi"] as const;
export const ENERJI_ADLARI = ["Bitkin", "Düşük", "Orta", "İyi", "Dolu"] as const;
