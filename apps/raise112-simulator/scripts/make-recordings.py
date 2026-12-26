"""Makes the demo's telephone calls from data/calls/calls.json: python3 scripts/make-recordings.py [call ...]
Needs GEMINI_API_KEY and ffmpeg. Every voice is a computer's and every word is made up. Each file is stereo, 8000 Hz, 16 bit:
left is the caller, right the call taker, as a telephone exchange records the two ends of a line."""
import array, base64, concurrent.futures as cf, json, os, pathlib, random, subprocess, sys, time, urllib.error, urllib.request, wave

DIR = pathlib.Path(__file__).parent.parent / "data" / "calls"
MODEL = os.environ.get("TTS_MODEL", "gemini-3.8-flash-tts")
RATE = 8000

def speak(voice, text):
    # the words alone: this model reads an instruction about the manner aloud
    body = {"contents": [{"parts": [{"text": text}]}],
            "generationConfig": {"responseModalities": ["AUDIO"], "speechConfig": {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": voice}}}}}
    req = urllib.request.Request(f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent", json.dumps(body).encode(),
                                 {"Content-Type": "application/json", "x-goog-api-key": os.environ["GEMINI_API_KEY"]})
    for tries in range(4):
        try:
            part = json.load(urllib.request.urlopen(req, timeout=60))["candidates"][0]["content"]["parts"][0]["inlineData"]
            break
        except (urllib.error.HTTPError, KeyError, TimeoutError) as e:
            if tries == 3: raise
            print("again:", e.read()[:200] if isinstance(e, urllib.error.HTTPError) else repr(e), file=sys.stderr)
            time.sleep(3 * (tries + 1))
    # telephone sound: narrow band, no silence at either end
    trim = "silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse"
    src = ["-f", "s16le", "-ar", "24000", "-ac", "1"] if "L16" in part["mimeType"] or "pcm" in part["mimeType"].lower() else []
    raw = subprocess.run(["ffmpeg", "-v", "error", *src, "-i", "-", "-af", f"{trim},highpass=f=300,lowpass=f=3400,loudnorm=I=-20:TP=-3", "-ar", str(RATE), "-ac", "1", "-f", "s16le", "-"],
                         input=base64.b64decode(part["data"]), capture_output=True, check=True).stdout
    return array.array("h", raw)

def make(name, call):
    with cf.ThreadPoolExecutor(4) as pool:
        said = list(pool.map(lambda l: speak(call["voices"][l[0]], l[1]), call["lines"]))
    rnd = random.Random(name)
    ends = {"caller": array.array("h"), "taker": array.array("h")}
    for (who, _), sound in zip(call["lines"], said):
        for end, track in ends.items():
            track.extend(sound if end == who else [0] * len(sound))
            track.extend([0] * int(RATE * (0.5 if who == "taker" else 0.9)))
    left, right = ([max(-32768, min(32767, s + int(rnd.gauss(0, 40)))) for s in ends[e]] for e in ("caller", "taker"))  # line noise
    both = array.array("h", [0]) * (2 * len(left))
    both[0::2], both[1::2] = array.array("h", left), array.array("h", right)
    with wave.open(str(DIR / f"{name}.wav"), "wb") as w:
        w.setnchannels(2); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(both.tobytes())
    print(name, round(len(left) / RATE, 1), "s")

calls = json.loads((DIR / "calls.json").read_text())
names = sys.argv[1:] or list(calls)
with cf.ThreadPoolExecutor(4) as pool:
    list(pool.map(lambda n: make(n, calls[n]), names))
