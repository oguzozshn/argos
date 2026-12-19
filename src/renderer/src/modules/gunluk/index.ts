import { NotebookPen } from "lucide-react";
import type { Modul } from "@/modules";
import { AraEkrani } from "./AraEkrani";
import { GenelEkrani } from "./GenelEkrani";
import { GunEkrani } from "./GunEkrani";

export const gunlukModulu: Modul = {
  id: "gunluk",
  ad: "Günlük",
  ikon: NotebookPen,
  aciklama: "Uçtan uca şifreli günlük",
  rotalar: [
    { yol: "", ad: "Gün", Ekran: GunEkrani },
    { yol: "ara", ad: "Ara", Ekran: AraEkrani },
    { yol: "genel", ad: "Genel bakış", Ekran: GenelEkrani },
  ],
  komutlar: [
    {
      id: "gunluk-yeni",
      ad: "Günlüğe yaz",
      ikon: NotebookPen,
      anahtarlar: ["günlük", "yeni kayıt", "journal"],
      calistir: (_a, o) => o.git("/gunluk?yeni=1"),
    },
  ],
};
