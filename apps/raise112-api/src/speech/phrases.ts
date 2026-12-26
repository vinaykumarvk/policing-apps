// Finds where the caller pauses, so that whole phrases are turned into text and "he has not … hurt me" is not cut in two.
export const PER_MS = 16; // 8000 a second, 16 bit
const FRAME_MS = 20;
/** Average loudness of a frame that counts as a voice: well above the line's own noise, so that a whisper on a quiet line counts too. */
const [LEAST_VOICE, SURE_VOICE] = [120, 300];
const voiceLevel = (loud: number[]) => Math.min(SURE_VOICE, Math.max(LEAST_VOICE, 4 * ([...loud].sort((a, b) => a - b)[Math.floor(loud.length / 10)] ?? 0)));
const PAUSE_MS = 700;
const LONGEST_MS = 12_000;
const MARGIN_MS = 200;
/** A click or a cough is no phrase. */
const LEAST_VOICE_MS = 100;

const ms = (frames: number) => frames * FRAME_MS;

/** The next phrase in the sound so far. null: none is finished yet. `fromMs` and `toMs` count from the start of `sound`. */
export function nextPhrase(sound: Buffer, over: boolean): { fromMs: number; toMs: number } | null {
  const size = FRAME_MS * PER_MS;
  const loud: number[] = [];
  for (let at = 0; at + size <= sound.length; at += size) {
    let sum = 0;
    for (let i = at; i < at + size; i += 2) sum += Math.abs(sound.readInt16LE(i));
    loud.push(sum / (size / 2));
  }
  const level = voiceLevel(loud);
  const phrase = (from: number, to: number) => ({ fromMs: Math.max(0, ms(from) - MARGIN_MS), toMs: Math.min(ms(loud.length), ms(to) + MARGIN_MS) });
  let from = -1;
  let last = -1;
  let voiced = 0;
  for (let i = 0; i < loud.length; i++) {
    if (loud[i] > level) {
      if (from < 0) from = i;
      last = i;
      voiced++;
    } else if (from >= 0 && ms(i - last) >= PAUSE_MS) {
      if (ms(voiced) >= LEAST_VOICE_MS) return phrase(from, last + 1);
      [from, voiced] = [-1, 0];
    }
    if (from >= 0 && ms(i - from) >= LONGEST_MS) {
      // no pause at all: cut at the quietest moment of the last three seconds, and nothing twice
      let cut = i;
      for (let k = i - 3000 / FRAME_MS; k < i; k++) if (loud[k] < loud[cut]) cut = k;
      return { fromMs: phrase(from, cut).fromMs, toMs: ms(cut) };
    }
  }
  return over && from >= 0 && ms(voiced) >= LEAST_VOICE_MS ? phrase(from, last + 1) : null;
}

/** The sound as a file that a speech service reads. */
export function asWav(sound: Buffer): Buffer {
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(36 + sound.length, 4);
  head.write("WAVEfmt ", 8, "latin1");
  head.writeUInt32LE(16, 16);
  head.writeUInt16LE(1, 20);
  head.writeUInt16LE(1, 22);
  head.writeUInt32LE(8000, 24);
  head.writeUInt32LE(8000 * 2, 28);
  head.writeUInt16LE(2, 32);
  head.writeUInt16LE(16, 34);
  head.write("data", 36, "latin1");
  head.writeUInt32LE(sound.length, 40);
  return Buffer.concat([head, sound]);
}
