import { contextBridge, ipcRenderer } from "electron";
import {
  KANAL,
  type DegisimOlayi,
  type ArgosApi,
  type OdakMiniDurum,
  type OdakMiniKomut,
  type Okuma,
  type Ortam,
  type TodoistDurum,
  type TodoistProjectPatch,
  type TodoistSyncStatus,
  type TodoistTaskPatch,
  type Yazma,
} from "../ortak/tipler";

const argos: ArgosApi = {
  ortam: (): Promise<Ortam> => ipcRenderer.invoke(KANAL.ortam),
  klasorSec: (): Promise<Ortam | null> => ipcRenderer.invoke(KANAL.ayarKlasor),
  gizliSec: (): Promise<TodoistDurum | null> => ipcRenderer.invoke(KANAL.ayarGizli),

  veri: {
    oku: <T = unknown,>(yol: string): Promise<Okuma<T>> => ipcRenderer.invoke(KANAL.veriOku, yol),
    yaz: (yol: string, icerik: unknown, mtime: number | null): Promise<Yazma> =>
      ipcRenderer.invoke(KANAL.veriYaz, yol, icerik, mtime),
    listele: (klasor: string): Promise<string[]> => ipcRenderer.invoke(KANAL.veriListele, klasor),
    sil: (yol: string): Promise<{ ok: boolean }> => ipcRenderer.invoke(KANAL.veriSil, yol),
  },

  gunlukAnahtari: {
    oku: (): Promise<string | null> => ipcRenderer.invoke(KANAL.gunlukAnahtarOku),
    yaz: (ham: string): Promise<void> => ipcRenderer.invoke(KANAL.gunlukAnahtarYaz, ham),
    sil: (): Promise<void> => ipcRenderer.invoke(KANAL.gunlukAnahtarSil),
  },

  temaUygula: (tema: "acik" | "koyu"): Promise<void> => ipcRenderer.invoke(KANAL.tema, tema),

  todoist: {
    durum: () => ipcRenderer.invoke(KANAL.tdDurum),
    projeler: () => ipcRenderer.invoke(KANAL.tdProjeler),
    gorevler: (projeId: string) => ipcRenderer.invoke(KANAL.tdGorevler, projeId),
    bugunVeGecikmis: () => ipcRenderer.invoke(KANAL.tdBugun),
    tarihAraligi: (basIso: string, sonIso: string) =>
      ipcRenderer.invoke(KANAL.tdAralik, basIso, sonIso),
    onemliler: () => ipcRenderer.invoke(KANAL.tdOnemliler),
    onemliYap: (id: string, onemli: boolean) => ipcRenderer.invoke(KANAL.tdOnemliYap, id, onemli),
    allTasks: () => ipcRenderer.invoke(KANAL.tdAllTasks),
    recurringTasks: () => ipcRenderer.invoke(KANAL.tdRecurring),
    updateTask: (id: string, patch: TodoistTaskPatch) => ipcRenderer.invoke(KANAL.tdUpdateTask, id, patch),
    deleteTask: (id: string) => ipcRenderer.invoke(KANAL.tdDeleteTask, id),
    deleteProject: (id: string) => ipcRenderer.invoke(KANAL.tdDeleteProject, id),
    sync: () => ipcRenderer.invoke(KANAL.tdSync),
    syncStatus: () => ipcRenderer.invoke(KANAL.tdSyncStatusGet),
    onSyncStatus: (f: (s: TodoistSyncStatus) => void) => {
      const wrap = (_e: unknown, s: TodoistSyncStatus) => f(s);
      ipcRenderer.on(KANAL.tdSyncDurum, wrap);
      return () => {
        ipcRenderer.off(KANAL.tdSyncDurum, wrap);
      };
    },
    moveTask: (id: string, projectId: string) => ipcRenderer.invoke(KANAL.tdMoveTask, id, projectId),
    setProjectFavorite: (id: string, favorite: boolean) =>
      ipcRenderer.invoke(KANAL.tdProjectFavorite, id, favorite),
    updateProject: (id: string, patch: TodoistProjectPatch) =>
      ipcRenderer.invoke(KANAL.tdUpdateProject, id, patch),
    ekle: (g: {
      icerik: string;
      projeId: string;
      tarihMetni?: string;
      oncelik?: number;
      description?: string;
      labels?: string[];
    }) =>
      ipcRenderer.invoke(KANAL.tdEkle, g),
    kapat: (id: string) => ipcRenderer.invoke(KANAL.tdKapat, id),
    ac: (id: string) => ipcRenderer.invoke(KANAL.tdAc, id),
    tarihVer: (id: string, tarihMetni: string | null) =>
      ipcRenderer.invoke(KANAL.tdTarih, id, tarihMetni),
    hizliEkle: (metin: string) => ipcRenderer.invoke(KANAL.tdHizli, metin),
  },

  todoistDegisimDinle: (geriCagri: () => void): (() => void) => {
    const sarmal = () => geriCagri();
    ipcRenderer.on(KANAL.tdDegisti, sarmal);
    return () => {
      ipcRenderer.off(KANAL.tdDegisti, sarmal);
    };
  },

  botAl: (): Promise<string[]> => ipcRenderer.invoke(KANAL.botAl),
  yedekAc: (): Promise<void> => ipcRenderer.invoke(KANAL.yedekAc),
  bildirimGoster: (baslik: string, govde: string): Promise<void> =>
    ipcRenderer.invoke(KANAL.bildirim, baslik, govde),
  odakTepsi: (metin: string | null): Promise<void> => ipcRenderer.invoke(KANAL.odakTepsi, metin),
  botAktarildiDinle: (geriCagri: () => void): (() => void) => {
    const sarmal = () => geriCagri();
    ipcRenderer.on(KANAL.botAktarildi, sarmal);
    return () => {
      ipcRenderer.off(KANAL.botAktarildi, sarmal);
    };
  },

  odakMini: {
    ac: (): Promise<void> => ipcRenderer.invoke(KANAL.odakMiniAc),
    kapat: (): Promise<void> => ipcRenderer.invoke(KANAL.odakMiniKapat),
    durumGonder: (d: OdakMiniDurum) => ipcRenderer.send(KANAL.odakMiniDurum, d),
    durumDinle: (geriCagri: (d: OdakMiniDurum) => void) => {
      const sarmal = (_o: unknown, d: OdakMiniDurum) => geriCagri(d);
      ipcRenderer.on(KANAL.odakMiniDurum, sarmal);
      return () => {
        ipcRenderer.off(KANAL.odakMiniDurum, sarmal);
      };
    },
    komut: (k: OdakMiniKomut) => ipcRenderer.send(KANAL.odakMiniKomut, k),
    komutDinle: (geriCagri: (k: OdakMiniKomut) => void) => {
      const sarmal = (_o: unknown, k: OdakMiniKomut) => geriCagri(k);
      ipcRenderer.on(KANAL.odakMiniKomut, sarmal);
      return () => {
        ipcRenderer.off(KANAL.odakMiniKomut, sarmal);
      };
    },
  },

  yakala: {
    gizle: (): Promise<void> => ipcRenderer.invoke(KANAL.yakalaGizle),
    acildiDinle: (geriCagri: () => void): (() => void) => {
      const sarmal = () => geriCagri();
      ipcRenderer.on(KANAL.yakalaAcildi, sarmal);
      return () => {
        ipcRenderer.off(KANAL.yakalaAcildi, sarmal);
      };
    },
  },

  degisimDinle: (geriCagri: (olay: DegisimOlayi) => void): (() => void) => {
    const sarmal = (_o: unknown, olay: DegisimOlayi) => geriCagri(olay);
    ipcRenderer.on(KANAL.degisim, sarmal);
    return () => {
      ipcRenderer.off(KANAL.degisim, sarmal);
    };
  },
};

contextBridge.exposeInMainWorld("argos", argos);
