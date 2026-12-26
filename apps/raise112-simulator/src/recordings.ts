// The demo's telephone calls, made by scripts/make-recordings.py: stereo, left the caller, right the call taker.
import fs from "node:fs";
import path from "node:path";

const DIR = path.join(__dirname, "..", "data", "calls");
export interface Recording {
  place: { text: string; latitude: number; longitude: number; accuracyM: number };
  stationPath: string;
  /** what is said, by whom: for making the sound and for measuring how well it is understood */
  lines: ["caller" | "taker", string][];
}
export const RECORDINGS: Record<string, Recording> = JSON.parse(fs.readFileSync(path.join(DIR, "calls.json"), "utf8"));

const HEAD = 44;
const PER_MS = 8 * 4; // 8000 a second, two sides of 16 bit
const read = new Map<string, Buffer>();

export function readWav(name: string): Buffer {
  let wav = read.get(name);
  if (!wav) {
    wav = fs.readFileSync(path.join(DIR, `${name}.wav`));
    if (wav.toString("latin1", 36, 40) !== "data" || wav.readUInt16LE(22) !== 2 || wav.readUInt32LE(24) !== 8000 || wav.readUInt16LE(34) !== 16) throw new Error(`${name}.wav is not a stereo telephone recording`);
    read.set(name, wav);
  }
  return wav;
}
export const lengthMs = (wav: Buffer): number => (wav.length - HEAD) / PER_MS;

/** The caller's side alone. The call taker's questions ("Did he have a knife?") must not be read as facts. */
export function callerFrom(wav: Buffer, fromMs: number, toMs: number): Buffer {
  const both = wav.subarray(HEAD + Math.min(fromMs, Math.ceil(lengthMs(wav))) * PER_MS, HEAD + Math.floor(Math.min(toMs, lengthMs(wav))) * PER_MS);
  const caller = Buffer.alloc(both.length / 2);
  for (let i = 0; i < caller.length; i += 2) both.copy(caller, i, i * 2, i * 2 + 2);
  return caller;
}
