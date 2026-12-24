// The shared masker hides every word in Devanagari, because it cannot tell a Hindi name from a Hindi word. Here ordinary
// words are spelled in Latin letters first, as people type Hindi on a phone; all other words, names included, are left in
// Devanagari and so stay hidden.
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

// Ordinary words that are also common names, or that the endings above turn into one: always hidden.
const ALSO_NAMES = new Set("सोना सोनी सोनू हंसा हँसा रोशनी माला पायल चमकी चमेली मोती राजा रानी सूरज बादल ज्योति आशा किरण पूजा गुलाब गुलाबी मिली तारा सीता गीता लता कमल सागर शांत शांति हीरा बिजली बरखा वर्षा मिलन जीवन ख़ुशी खुशी मेला होली ईद दीवाली गुड्डू छोटू छोटी छोटा बाबू बाबा मुन्ना मुन्नी राखी झूमा लाला हरी नीली".split(" ").map(plain));
// Colours that are also names (मोहन लाल): spelled out only between ordinary words, before a thing that has a colour.
const COLOUR_NAMES = new Set("लाल काली काले हरा नीला भूरा सफ़ेद".split(" ").map(plain));
const COLOURED = new Set("बाइक मोटरसाइकिल स्कूटी स्कूटर कार वैन गाड़ी ऑटो ट्रक टेम्पो जीप शर्ट टीशर्ट पैंट जैकेट टोपी कपड़े कपड़ा साड़ी दुपट्टा हेलमेट बैग रंग".split(" ").map(plain));
const SELF = new Set("मैं हम वो वह ये यह कोई मुझे उसने आप नहीं भी से को पर".split(" ").map(plain));
const NAME_ENDS = new Set("है हैं था थी थे और लेकिन पर".split(" ").map(plain));

/** Works clause by clause: what follows "नाम", and up to two words before "बोल रहा/रही" ("... speaking"), may be a name. */
function latinClause(clause: string): string {
  const words = [...clause.matchAll(WORD)].map((m) => m[0]);
  const bare = words.map(plain);
  const show = bare.map((w, i) => ORDINARY.has(w) && !ALSO_NAMES.has(w) && (!COLOUR_NAMES.has(w) || (COLOURED.has(bare[i + 1]) && (i === 0 || ORDINARY.has(bare[i - 1])))));
  for (let i = 0; i < bare.length; i++) {
    if (bare[i] === "नाम") for (let k = i + 1; k < bare.length && !NAME_ENDS.has(bare[k]); k++) show[k] = false;
    if (bare[i] === "बोल" && /^रह/.test(bare[i + 1] ?? "")) for (let k = i - 1; k >= Math.max(0, i - 2) && !SELF.has(bare[k]); k--) show[k] = false;
  }
  let n = 0;
  return clause.replace(WORD, (w) => (show[n++] ? spell(w) : w));
}

export const latinHindi = (text: string): string => text.normalize("NFC").split(/([,;:।.!?…]+)/u).map((part, i) => (i % 2 ? part : latinClause(part))).join("");
