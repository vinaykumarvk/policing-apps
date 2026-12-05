"""Generate one synthetic image with a Gemini image model. Key from env GEMINI_API_KEY only (never printed).
usage: python3 -I gemini_img.py <model> <out-file-without-ext> <prompt>
Writes <out>.<ext> from the first inline image part and prints only the path, mime type and byte count."""
import base64, json, os, sys, urllib.request

model, out, prompt = sys.argv[1], sys.argv[2], sys.argv[3]
key = os.environ.get("GEMINI_API_KEY")
if not key:
    sys.exit("GEMINI_API_KEY not set")
url = f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
body = {"contents": [{"parts": [{"text": prompt}]}], "generationConfig": {"responseModalities": ["IMAGE", "TEXT"]}}
req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"Content-Type": "application/json", "x-goog-api-key": key})
try:
    resp = json.load(urllib.request.urlopen(req, timeout=180))
except urllib.error.HTTPError as e:
    sys.exit(f"HTTP {e.code}: {e.read().decode()[:400]}")
for c in resp.get("candidates", []):
    for p in c.get("content", {}).get("parts", []):
        d = p.get("inlineData") or p.get("inline_data")
        if d:
            mime = d.get("mimeType") or d.get("mime_type")
            ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"}.get(mime, "bin")
            data = base64.b64decode(d["data"])
            open(f"{out}.{ext}", "wb").write(data)
            print(f"{out}.{ext}", mime, len(data))
            sys.exit(0)
print("no image in response:", json.dumps(resp)[:400])
sys.exit(1)
