"""Convert the generated / rendered raw images into the D-IMG fixture files (metadata stripped), plus the two
non-manifest D-IMG edge files (10.1 MiB JPEG, GIF). usage: python3 -I finalize_images.py <raw-dir> <out-dir>"""
import io, struct, sys
from PIL import Image

raw, out = sys.argv[1], sys.argv[2]
PLAN = [  # raw name, output file, format, max side
    ("raw01.png", "img01-street-car-plate.jpg", "JPEG", 1024),
    ("raw02.png", "img02-motorcycle-rear-plate.webp", "WEBP", 1024),
    ("raw03.png", "img03-bus-stop-people.jpg", "JPEG", 1024),
    ("raw04.png", "img04-weapon-exhibits.jpg", "JPEG", 1024),
    ("raw05.png", "img05-seized-packets.png", "PNG", 1024),
    ("raw06.png", "img06-seizure-memo-document.jpg", "JPEG", 1300),
    ("raw07.png", "img07-sms-screenshot.png", "PNG", 1100),
    ("raw08.png", "img08-police-station-signboard.webp", "WEBP", 1200),
    ("raw09.png", "img09-road-accident-scene.jpg", "JPEG", 1024),
    ("raw10.png", "img10-liquor-seizure.jpg", "JPEG", 1024),
]
for src, dst, fmt, side in PLAN:
    im = Image.open(f"{raw}/{src}").convert("RGB")
    im.thumbnail((side, side))
    clean = Image.new("RGB", im.size)
    clean.putdata(list(im.getdata()))  # drop every metadata chunk
    kw = {"JPEG": {"quality": 90, "optimize": True}, "WEBP": {"quality": 88, "method": 6}, "PNG": {"optimize": True}}[fmt]
    clean.save(f"{out}/{dst}", fmt, **kw)
    print(dst, clean.size)

# Edge file 1: a valid JPEG of exactly 10.1 MiB (10,590,618 bytes > the 10,485,760-byte limit), made from img01 by
# inserting APP15 segments filled with zeros after SOI (decoders skip APPn), so it stays a real, decodable JPEG.
TARGET = 10_590_618
base = open(f"{out}/img01-street-car-plate.jpg", "rb").read()
assert base[:2] == b"\xff\xd8"
need = TARGET - len(base)
segs = []
while need > 0:
    n = min(65535 + 2, need)            # marker(2) + length(2) + payload; length field <= 65535
    if need - n in (1, 2, 3):           # never leave a remainder smaller than a minimal segment
        n -= 4
    payload = n - 4
    segs.append(b"\xff\xef" + struct.pack(">H", payload + 2) + b"\x00" * payload)
    need -= n
big = base[:2] + b"".join(segs) + base[2:]
assert len(big) == TARGET, len(big)
open(f"{out}/edge-oversize-10.1mib.jpg", "wb").write(big)
Image.open(io.BytesIO(big)).load()
print("edge-oversize-10.1mib.jpg", len(big))

# Edge file 2: a GIF (unsupported type) made from img10.
g = Image.open(f"{raw}/raw10.png").convert("RGB")
g.thumbnail((400, 400))
g.convert("P", palette=Image.ADAPTIVE).save(f"{out}/edge-unsupported.gif", "GIF")
print("edge-unsupported.gif")
