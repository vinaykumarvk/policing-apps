"""Fetch one pinned Wikipedia revision (Parsoid HTML via the REST API) and write a sanitised, self-contained HTML
file with a CC BY-SA attribution header, ready for headless-Chrome print-to-PDF (JavaScript disabled).
usage: python3 -I wiki2html.py <lang> <title> <revid> <out.html> <retrieved-date>
Downloaded HTML is treated as untrusted data: scripts, styles, links, images, iframes and event attributes are dropped.
"""
import html, re, sys, time, urllib.parse, urllib.request

lang, title, revid, out, date = sys.argv[1:6]
api = f"https://{lang}.wikipedia.org/api/rest_v1/page/html/{urllib.parse.quote(title.replace(' ', '_'), safe='')}/{revid}"
req = urllib.request.Request(api, headers={"User-Agent": "kavach-evalsets-fixture-builder/1.0 (test fixture build)"})
for attempt in range(5):
    try:
        raw = urllib.request.urlopen(req, timeout=60).read().decode("utf-8")
        break
    except Exception as e:  # rate limit: back off
        if attempt == 4:
            raise
        time.sleep(10 * (attempt + 1))

body = re.search(r"<body[^>]*>(.*)</body>", raw, re.S).group(1)
# drop active / external content and non-article furniture
for tag in ["script", "style", "link", "meta", "iframe", "object", "embed", "noscript", "figure", "figure-inline", "img", "audio", "video", "math", "svg"]:
    body = re.sub(rf"<{tag}\b[^>]*>.*?</{tag}>", "", body, flags=re.S | re.I)
    body = re.sub(rf"<{tag}\b[^>]*/?>", "", body, flags=re.I)
body = re.sub(r"<table[^>]*class=\"[^\"]*(infobox|navbox|metadata|ambox|sidebar|vertical-navbox)[^\"]*\"[^>]*>.*?</table>", "", body, flags=re.S | re.I)
body = re.sub(r"<div[^>]*class=\"[^\"]*(navbox|reflist|hatnote|shortdescription)[^\"]*\"[^>]*>.*?</div>", "", body, flags=re.S | re.I)
body = re.sub(r"<ol[^>]*class=\"[^\"]*references[^\"]*\"[^>]*>.*?</ol>", "", body, flags=re.S | re.I)
body = re.sub(r"<sup[^>]*class=\"[^\"]*reference[^\"]*\"[^>]*>.*?</sup>", "", body, flags=re.S | re.I)
body = re.sub(r"\s(on\w+|style|srcset|src|data-mw|about|typeof|resource)=\"[^\"]*\"", "", body, flags=re.I)
body = re.sub(r"<a\b[^>]*>", "", body, flags=re.I).replace("</a>", "")
src = f"https://{lang}.wikipedia.org/w/index.php?title={urllib.parse.quote(title.replace(' ', '_'))}&oldid={revid}"
header = (
    f"<div class='attr'><p><strong>{html.escape(title)}</strong> — Wikipedia ({lang}), revision {revid}.</p>"
    f"<p>Source: {html.escape(src)} (retrieved {date}). Text licensed under the Creative Commons Attribution-ShareAlike 4.0 "
    f"International licence (CC BY-SA 4.0, https://creativecommons.org/licenses/by-sa/4.0/); authors: Wikipedia contributors "
    f"(see the page history at the source URL).</p><p>Changes: rendered to PDF for the AP KAVACH test corpus; images, infoboxes, "
    f"navigation boxes, reference markers and the reference list were removed; the article text is otherwise unchanged. "
    f"This PDF is distributed under the same licence (CC BY-SA 4.0).</p></div>"
)
css = ("body{font-family:'Noto Sans','Noto Sans Telugu','Kohinoor Telugu','Telugu Sangam MN',Arial,sans-serif;font-size:11pt;"
       "line-height:1.45;margin:0 1.5cm}.attr{border:1px solid #888;padding:6pt;font-size:9pt;margin-bottom:12pt}"
       "h1,h2,h3{line-height:1.2}table{border-collapse:collapse;font-size:9pt}td,th{border:1px solid #aaa;padding:2pt}")
doc = (f"<!doctype html><html lang='{lang}'><head><meta charset='utf-8'><title>{html.escape(title)}</title><style>{css}</style></head>"
       f"<body><h1>{html.escape(title)}</h1>{header}{body}</body></html>")
open(out, "w", encoding="utf-8").write(doc)
print(out, len(doc))
