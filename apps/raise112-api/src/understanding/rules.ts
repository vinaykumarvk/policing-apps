// The first reading of a call, by word lists on our own server. It needs no AI and no network, takes milliseconds, and is
// the safety net: a weapon or an attack that is named is caught even when the AI is slow, down or wrong.
import * as L from "./lexicon";
import { sentences, type Category, type FactName, type StatedFact, type Understanding } from "./vocabulary";

export const RULES_VERSION = "rules-7";

const LATIN = /^[\x20-\x7e]+$/;
const START = "(?<![\\p{L}\\p{M}\\p{N}])";
const END = "(?![\\p{L}\\p{M}\\p{N}])";
const cache = new Map<string, RegExp>();
const norm = (s: string) => s.normalize("NFC").replace(/[\u200b-\u200d\ufeff]/g, "").replace(/[\u2018\u2019]/g, "'").toLowerCase();

function pattern(list: string): RegExp {
  let re = cache.get(list);
  if (!re) {
    const one = (p: string) => {
      const open = p.endsWith("*") || !LATIN.test(p);
      return norm(p.replace(/\*$/, "")).replace(/[.+?^${}()[\]\\]/g, "\\$&").replace(/ /g, "[\\s-]+") + (open ? "" : END);
    };
    re = new RegExp(`${START}(?:${[...new Set(list.split("|"))].sort((a, b) => b.length - a.length).map(one).join("|")})`, "gu");
    cache.set(list, re);
  }
  re.lastIndex = 0;
  return re;
}

const has = (text: string, list: string) => pattern(list).test(text);
export const says = (text: string, list: string): boolean => has(norm(text), list);
const NEGATED_AFTER = new RegExp(`^[\\p{L}\\p{M}]*(?:-[\\p{L}\\p{M}]+)?(?:[\\s]+[\\p{L}\\p{M}]+){0,2}?[\\s]+${pattern(L.NOT_AFTER).source}`, "u");
const NEGATED_BEFORE = new RegExp(`${pattern(L.NOT_BEFORE).source}(?:\\s+[\\p{L}\\p{M}']+){0,2}\\s+$`, "u");

/** Matches that are not denied ("no knife", "కత్తి లేదు", "चोट नहीं"). Only words of the same clause can deny. */
function stated(sentence: string, list: string): boolean {
  for (const clause of norm(sentence).split(/[,;:]|\.\.+|…/)) {
    for (const m of clause.matchAll(pattern(list))) {
      const after = clause.slice(m.index + m[0].length);
      if (!NEGATED_BEFORE.test(clause.slice(0, m.index)) && !NEGATED_AFTER.test(after)) return true;
    }
  }
  return false;
}

/** The weapon is named, and it is a real one: "toy gun" is taken out first, unless the caller says that it is no toy. */
function names(sentence: string, list: string): boolean {
  const s = norm(sentence);
  if (!has(s, L.TOY)) return stated(sentence, list);
  const denied = L.MAYBE_REAL.test(s) || !stated(sentence, L.TOY) || new RegExp(`(?:${pattern(L.TOY).source})[\\p{L}\\p{M}]*\\s+(?:కాదు|kaadu|kadu)`, "u").test(s);
  return denied ? has(s, list) : stated(s.replace(pattern(L.TOY), " "), list);
}

const DIGITS = /(?<![\p{L}\p{N}])(?:([a-z]{2}\s?\d{1,2}\s?[a-z]{0,3})\s?)?(\d{4}|\d{2})(?![\p{N}])/gu;

export function understand(text: string): Understanding {
  const said = sentences(text);
  const whole = norm(text);
  const facts = new Map<FactName, StatedFact>();
  const add = (name: FactName, value: string, quote: string) => void (facts.has(name) || facts.set(name, { name, value, quote }));
  // Nothing is left out because of a date: words cannot tell an old crime from a fresh one beside an old quarrel. The AI judges that
  const first = (list: string) => said.find((s) => stated(s, list));
  // the owner's lock is taken out of the sentence, and what remains is looked at
  const held = said.find((s) => stated(L.OWNERS_LOCK.test(norm(s)) && !L.SOMEONE_THERE.test(norm(s)) ? norm(s).replace(L.LOCK, " ") : s, L.YES_WORDS.person_held!));

  const burnsOrSinks = has(whole, L.BURNS_OR_SINKS);
  for (const [name, list] of Object.entries(L.YES_WORDS) as [FactName, string][]) {
    // whoever "is still inside" a burning house is no offender near by
    const s = name === "person_held" ? held : name === "offender_nearby" && burnsOrSinks ? said.find((x) => stated(x, list) && !stated(x, L.PEOPLE_INSIDE)) : first(list);
    if (s) add(name, "yes", s);
  }
  const trapped = first(L.TRAPPED);
  if (trapped && has(whole, L.FIRE_OR_WATER)) add("serious_injury", "yes", trapped);
  const inside = first(L.PEOPLE_INSIDE);
  if (inside && burnsOrSinks) add("serious_injury", "yes", inside);
  if (facts.has("child_in_danger")) add("attack_in_progress", "yes", facts.get("child_in_danger")!.quote);
  const fled = first(L.FLED);
  if (fled && has(whole, L.JUST_NOW)) add("offender_fled_recently", "yes", fled);

  for (const [weapon, list] of Object.entries(L.WEAPONS)) {
    const s = said.find((x) => names(x, list) && !has(norm(x), L.WEAPON_AS_GOODS));
    if (!s) continue;
    add("weapon_seen", "yes", s);
    add("weapon_type", weapon, s);
  }
  const means = (s: string) => /(తో|tho|से|\bse|\bwith)(?![\p{L}\p{M}])/u.test(norm(s));
  const used = first(L.WEAPON_USED) ?? said.find((s) => stated(s, Object.values(L.WEAPONS).join("|")) && means(s) && stated(s, L.HIT));
  if (used && (facts.has("weapon_seen") || has(norm(used), "stabbed|slashed|shot him|shot her|పొడిచ|నరికి|నరికే|podich*|nariki*|गोली मार|goli maar*"))) {
    add("weapon_seen", "yes", used);
    add("weapon_used", "yes", used);
  }

  // the vehicle named first is usually the offender's; its colour and number come from the same or a nearby sentence
  for (const [type, list] of Object.entries(L.VEHICLES)) {
    const s = first(list);
    if (s) add("vehicle_type", type, s);
  }
  if (facts.has("vehicle_type")) {
    const vehicles = Object.values(L.VEHICLES).join("|") + "|బండి|bandi|गाड़ी|gaadi|gadi|colour|color";
    for (const s of said) {
      const t = norm(s);
      if (!has(t, vehicles)) continue;
      for (const [colour, list] of Object.entries(L.COLOURS)) {
        for (const m of t.matchAll(pattern(list))) if (has(t.slice(m.index + m[0].length).split(/\s+/).slice(0, 4).join(" "), vehicles)) add("vehicle_colour", colour, s);
      }
    }
    const numbered = said.find((s) => has(norm(s), "number|no|last|నంబర్|నెంబర్|नंबर|నంబరు") || /[a-z]{2}\s?\d{2}\s?[a-z]*\s?\d{4}/i.test(s));
    const n = numbered && [...norm(numbered).matchAll(DIGITS)].at(-1);
    if (n) add("vehicle_number", `${n[1] ?? ""} ${n[2]}`.trim().replace(/\s+/g, " ").toUpperCase(), numbered);
  }

  let offenders = 0;
  for (const s of said) {
    const t = norm(s);
    for (const [n, list] of Object.entries(L.NUMBERS)) {
      for (const m of t.matchAll(pattern(list))) {
        const bareEnglish = /^(two|three|four|five|six|seven|eight|ten)$/.test(m[0]);
        if (bareEnglish && !has(t.slice(m.index + m[0].length).split(/\s+/).slice(0, 5).join(" "), L.PEOPLE)) continue;
        if (Number(n) > offenders) {
          offenders = Number(n);
          facts.set("offender_count", { name: "offender_count", value: n, quote: s });
        }
      }
    }
  }

  return { ...categorise(said, whole, facts, offenders), facts: [...facts.values()] };
}

function categorise(said: string[], whole: string, facts: Map<FactName, StatedFact>, offenders: number): Pick<Understanding, "first" | "second"> {
  const score = new Map<Category, number>();
  const plus = (c: Category, n: number) => void score.set(c, (score.get(c) ?? 0) + n);
  for (const [category, lists] of Object.entries(L.CATEGORY_WORDS) as [Category, [number, string][]][]) {
    for (const [weight, list] of lists) {
      const hits = said.filter((s) => stated(s, list)).length;
      if (hits) plus(category, weight + Math.min(hits - 1, 2));
    }
  }
  const bicycle = has(whole, "bicycle|cycle chain|cycle|సైకిల్|साइकिल");
  if (!bicycle && said.some((s) => stated(s, L.ORNAMENT_PULLED.ornament)) && has(whole, L.ORNAMENT_PULLED.pull)) plus("chain_snatching", 8);
  // a vehicle counts only when it stands or circles, and nothing worse is described
  if (score.has("suspicious_vehicle")) score.set("suspicious_vehicle", has(whole, L.VEHICLE_WAITING) && [...score].every(([c, n]) => c === "suspicious_vehicle" || n < 4) ? 6 : 0.5);
  if (facts.has("being_followed_now")) plus("stalking", 4);
  if (facts.has("attack_in_progress")) plus("bodily_offence", 3);
  // taken by force or threat: money and goods words together with a weapon, a threat or violence
  const taken = (score.get("robbery") ?? 0) >= 2;
  if (taken && (facts.has("weapon_seen") || facts.has("offender_threatening") || (score.get("bodily_offence") ?? 0) >= 4)) plus("robbery", 5);
  if (taken && offenders >= 5) {
    plus("dacoity", (score.get("robbery") ?? 0) + 2);
  }
  const ranked = [...score].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return { first: null, second: null };
  // what the words leave open goes to "other", so one weak word never looks certain
  const total = ranked.reduce((n, [, s]) => n + s, 0) + 2;
  const at = (i: number) => ({ category: ranked[i][0], confidence: Math.round((100 * ranked[i][1]) / total) });
  const second = ranked[1] ? at(1) : ranked[0][0] === "other" ? null : { category: "other" as const, confidence: Math.round(200 / total) };
  return { first: at(0), second };
}
