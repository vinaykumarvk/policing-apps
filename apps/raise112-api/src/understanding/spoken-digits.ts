// Digits as people say them. Used to hide phone numbers from the AI and to check a number the AI reports against the call.
const WORDS = `zero oh sunna shunya jeero సున్నా జీరో शून्य ज़ीरो जीरो सिफर
one okati ek ఒకటి వన్ एक वन
two rendu do రెండు టూ दो टू
three moodu mudu teen మూడు త్రీ तीन थ्री
four naalugu nalugu chaar char నాలుగు ఫోర్ चार फोर
five aidu ayidu paanch panch ఐదు అయిదు ఫైవ్ पाँच पांच फाइव
six aaru chhe che chhah ఆరు సిక్స్ छह छः छे सिक्स
seven edu yedu saat ఏడు సెవెన్ सात सेवन
eight enimidi aath ఎనిమిది ఎయిట్ आठ एट
nine tommidi thommidi nau తొమ్మిది నైన్ नौ नाइन`;
const plain = (w: string) => w.normalize("NFC").toLowerCase();
const DIGIT = new Map<string, string>(WORDS.split("\n").flatMap((line, n) => line.trim().split(/\s+/).map((w) => [plain(w), String(n)] as const)));
const REPEAT = new Set(["double", "triple", "dabal", "tripal", "డబల్", "ట్రిపుల్", "डबल", "ट्रिपल"].map(plain));
const TOKEN = /[\p{L}\p{M}]+|\p{Nd}+/gu;
const zeroOf = (c: string) => { let z = c.codePointAt(0)!; while (/\p{Nd}/u.test(String.fromCodePoint(z - 1)) && c.codePointAt(0)! - z < 9) z--; return z; };
const ascii = (s: string) => [...s].map((c) => (/[0-9]/.test(c) ? c : String(c.codePointAt(0)! - zeroOf(c)))).join("");

/** The digits a token stands for; "" for a repeat word; null when it is no digit. */
function digitsOf(token: string): string | null {
  if (/^\p{Nd}/u.test(token)) return ascii(token);
  const w = plain(token);
  return DIGIT.get(w) ?? (REPEAT.has(w) ? "" : null);
}

/** Runs of digits, written or spoken, joined across spaces and punctuation. */
function runs(text: string): { from: number; to: number; digits: string; repeat: boolean }[] {
  const out: { from: number; to: number; digits: string; repeat: boolean }[] = [];
  let open = false;
  for (const m of text.matchAll(TOKEN)) {
    const d = digitsOf(m[0]);
    if (d === null) {
      open = false;
      continue;
    }
    const to = m.index + m[0].length;
    const last = out.at(-1);
    if (open && last) Object.assign(last, { to, digits: last.digits + d, repeat: last.repeat || d === "" });
    else out.push({ from: m.index, to, digits: d, repeat: d === "" });
    // the start of a plate ("TS09") is not the start of a phone number
    open = !(/^\p{Nd}{2}$/u.test(m[0]) && /(^|[^\p{L}])[a-z]{2}$/iu.test(text.slice(0, m.index)));
  }
  return out;
}

/** A vehicle's four digits stay readable, also when said and then repeated as a number; anything longer is hidden with #. */
export function hideLongNumbers(text: string): string {
  let out = text;
  for (const r of runs(text).reverse()) {
    const twice = r.digits.length === 8 && r.digits.slice(0, 4) === r.digits.slice(4);
    if (twice || (r.digits.length < 5 && !r.repeat)) continue;
    out = out.slice(0, r.from) + text.slice(r.from, r.to).replace(TOKEN, "#") + out.slice(r.to);
  }
  return out;
}

export const saysDigits = (text: string, digits: string): boolean => runs(text).some((r) => r.digits.includes(digits)) || runs(text).map((r) => r.digits).join("").includes(digits);
export const saysCount = (text: string, n: number): boolean => runs(text).some((r) => r.digits === String(n)) || [...text.matchAll(TOKEN)].some((m) => digitsOf(m[0]) === String(n));
