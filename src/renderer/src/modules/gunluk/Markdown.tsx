import type { ReactNode } from "react";
import s from "./gunluk.module.css";

/**
 * A small Markdown reader for journal entries: headings, paragraphs, lists,
 * quotes, code blocks, horizontal rules, and bold / italic / strike / code
 * inline. It builds React elements only, never HTML strings, so nothing in an
 * entry can run as markup. Links show their text without navigating: the
 * journal is offline and an entry should not open pages.
 */

const SATIR_ICI = /(\*\*[^*]+\*\*|__[^_]+__|~~[^~]+~~|`[^`]+`|\*[^*\s][^*]*\*|_[^_\s][^_]*_|\[[^\]]+\]\([^)]+\))/;

function satirIci(metin: string, anahtar: string): ReactNode[] {
  const out: ReactNode[] = [];
  let kalan = metin;
  let i = 0;
  while (kalan) {
    const m = SATIR_ICI.exec(kalan);
    if (!m) {
      out.push(kalan);
      break;
    }
    if (m.index > 0) out.push(kalan.slice(0, m.index));
    const t = m[0];
    const k = `${anahtar}-${i++}`;
    if (t.startsWith("**") || t.startsWith("__")) out.push(<strong key={k}>{satirIci(t.slice(2, -2), k)}</strong>);
    else if (t.startsWith("~~")) out.push(<s key={k}>{satirIci(t.slice(2, -2), k)}</s>);
    else if (t.startsWith("`")) out.push(<code key={k} className={s.mdKod}>{t.slice(1, -1)}</code>);
    else if (t.startsWith("[")) out.push(<span key={k} className={s.mdBag}>{t.slice(1, t.indexOf("]("))}</span>);
    else out.push(<em key={k}>{satirIci(t.slice(1, -1), k)}</em>);
    kalan = kalan.slice(m.index + t.length);
  }
  return out;
}

/** Joins wrapped lines of one paragraph, keeping a line break where the writer put one. */
function satirlar(liste: string[], anahtar: string): ReactNode[] {
  return liste.flatMap((l, i) => (i === 0 ? satirIci(l, `${anahtar}-${i}`) : [<br key={`${anahtar}-br${i}`} />, ...satirIci(l, `${anahtar}-${i}`)]));
}

export function Markdown({ metin }: { metin: string }) {
  const bloklar: ReactNode[] = [];
  const sat = metin.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let n = 0;
  while (i < sat.length) {
    const l = sat[i]!;
    const k = `b${n++}`;
    if (!l.trim()) {
      i++;
      continue;
    }
    if (l.startsWith("```")) {
      const kod: string[] = [];
      i++;
      while (i < sat.length && !sat[i]!.startsWith("```")) kod.push(sat[i++]!);
      i++;
      bloklar.push(
        <pre key={k} className={s.mdBlokKod}>
          {kod.join("\n")}
        </pre>,
      );
      continue;
    }
    const baslik = /^(#{1,3})\s+(.*)$/.exec(l);
    if (baslik) {
      const Etiket = (["h3", "h4", "h5"] as const)[baslik[1]!.length - 1]!;
      bloklar.push(<Etiket key={k} className={s.mdBaslik}>{satirIci(baslik[2]!, k)}</Etiket>);
      i++;
      continue;
    }
    if (/^(-{3,}|\*{3,})\s*$/.test(l)) {
      bloklar.push(<hr key={k} className={s.mdCizgi} />);
      i++;
      continue;
    }
    if (l.startsWith(">")) {
      const alinti: string[] = [];
      while (i < sat.length && sat[i]!.startsWith(">")) alinti.push(sat[i++]!.replace(/^>\s?/, ""));
      bloklar.push(<blockquote key={k} className={s.mdAlinti}>{satirlar(alinti, k)}</blockquote>);
      continue;
    }
    const madde = /^\s*([-*+]|\d+[.)])\s+/;
    if (madde.test(l)) {
      const sirali = /^\s*\d/.test(l);
      const ogeler: string[] = [];
      while (i < sat.length && madde.test(sat[i]!)) ogeler.push(sat[i++]!.replace(madde, ""));
      const Liste = sirali ? "ol" : "ul";
      bloklar.push(
        <Liste key={k} className={s.mdListe}>
          {ogeler.map((o, j) => {
            const yapildi = /^\[[xX ]\]\s/.exec(o);
            return (
              <li key={j}>
                {yapildi && <input type="checkbox" checked={o[1] !== " "} readOnly className={s.mdKutu} />}
                {satirIci(yapildi ? o.slice(4) : o, `${k}-${j}`)}
              </li>
            );
          })}
        </Liste>,
      );
      continue;
    }
    const paragraf: string[] = [];
    while (
      i < sat.length &&
      sat[i]!.trim() &&
      !sat[i]!.startsWith("```") &&
      !sat[i]!.startsWith(">") &&
      !/^#{1,3}\s/.test(sat[i]!) &&
      !madde.test(sat[i]!)
    ) {
      paragraf.push(sat[i++]!);
    }
    bloklar.push(<p key={k} className={s.mdParagraf}>{satirlar(paragraf, k)}</p>);
  }
  return <div className={s.md}>{bloklar}</div>;
}
