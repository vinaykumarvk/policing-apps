// The shared masker hides every word in Devanagari, because it cannot tell a Hindi name from a Hindi word. Here ordinary
// words are spelled in Latin letters first, as people type Hindi on a phone; all other words, names included, are left in
// Devanagari and so stay hidden. The word after "नाम" (name) is always left.
import { HINDI_ORDINARY, HINDI_VERBS } from "./hindi-words";

const WORD = /[\u0900-\u0963\u0966-\u097f]+/gu;
const ENDINGS =
  "|ा|ी|े|ो|ीं|ें|ों|ू|ूँ|ूं|ना|ने|नी|ता|ते|ती|तीं|या|ये|यी|ए|ई|ईं|ओ|इए|िए|ाया|ाई|ाए|वाया|वाई|कर|के|ाकर|ूँगा|ूंगा|ूँगी|ूंगी|ेगा|ेगी|ेंगे|एगा|एगी|एँगे|एंगे|ऊँगा|ऊंगा|ऊँगी|ऊंगी|ोगे|ओगे|ाना|ाने|ाता|ाते|ाती|ाओ|ाव".normalize("NFC").split("|");
/** The nukta dot is often left out in typing. */
const plain = (w: string) => w.normalize("NFD").replace(/\u093c/g, "").normalize("NFC").replace(/ँ/g, "ं");
const ORDINARY = new Set([...HINDI_ORDINARY, ...HINDI_VERBS.flatMap((v) => ENDINGS.map((e) => v + e))].map(plain));

const C: Record<string, string> = Object.fromEntries(
  "क k,ख kh,ग g,घ gh,ङ n,च ch,छ chh,ज j,झ jh,ञ n,ट t,ठ th,ड d,ढ dh,ण n,त t,थ th,द d,ध dh,न n,प p,फ ph,ब b,भ bh,म m,य y,र r,ल l,ळ l,व v,श sh,ष sh,स s,ह h".split(",").map((x) => x.split(" ")),
);
const V: Record<string, string> = Object.fromEntries("अ a,आ aa,इ i,ई ee,उ u,ऊ oo,ऋ ri,ए e,ऐ ai,ओ o,औ au,ऑ o,ऍ e".split(",").map((x) => x.split(" ")));
const M: Record<string, string> = Object.fromEntries("ा aa,ि i,ी ee,ु u,ू oo,ृ ri,े e,ै ai,ो o,ौ au,ॉ o,ॅ e".split(",").map((x) => x.split(" ")));

export function spell(word: string): string {
  const w = [...plain(word)];
  let out = "";
  w.forEach((c, i) => {
    if (C[c]) {
      const next = w[i + 1];
      // the unwritten "a" is not spoken at the end of a word
      out += C[c] + (next === undefined || next === "्" || M[next] ? "" : "a");
    } else if (V[c] || M[c]) out += V[c] ?? M[c];
    else if (c === "ं") out += "n";
    else if (c >= "०" && c <= "९") out += String(c.charCodeAt(0) - 0x966);
  });
  return out;
}

export function latinHindi(text: string): string {
  let afterName = false;
  return text.normalize("NFC").replace(WORD, (w) => {
    const keep = afterName;
    afterName = plain(w) === "नाम";
    return !keep && ORDINARY.has(plain(w)) ? spell(w) : w;
  });
}
