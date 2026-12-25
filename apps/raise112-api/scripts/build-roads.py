#!/usr/bin/env python3
"""Makes data/roads-*.json.gz, the road map the route engine loads, from an Overpass answer (`out body; >; out skel;`).

Usage: python3 -I build-roads.py overpass.json out.json.gz "lat,lng,lat,lng"
Road data (c) OpenStreetMap contributors, ODbL 1.0. Only junctions, simplified shapes, class, one-way and name are kept.
"""
import collections, gzip, json, math, sys

CLASSES = ["motorway", "trunk", "primary", "secondary", "tertiary", "unclassified", "residential", "living_street"]
CLOSED = {"private", "no", "military"}


def simplify(pts, tol=6.0):
    """Douglas-Peucker in metres; pts are 1e-5 degree integers."""
    if len(pts) < 3:
        return pts
    k = math.cos(math.radians(pts[0][0] / 1e5))
    xy = [(p[1] * 1.11195 * k, p[0] * 1.11195) for p in pts]
    keep, todo = {0, len(pts) - 1}, [(0, len(pts) - 1)]
    while todo:
        a, b = todo.pop()
        (ax, ay), (bx, by) = xy[a], xy[b]
        dx, dy = bx - ax, by - ay
        n = dx * dx + dy * dy
        far, at = 0.0, None
        for i in range(a + 1, b):
            t = 0 if n == 0 else max(0, min(1, ((xy[i][0] - ax) * dx + (xy[i][1] - ay) * dy) / n))
            d = math.hypot(xy[i][0] - ax - t * dx, xy[i][1] - ay - t * dy)
            if d > far:
                far, at = d, i
        if at is not None and far > tol:
            keep.add(at)
            todo += [(a, at), (at, b)]
    return [pts[i] for i in sorted(keep)]


def main(src, out, box):
    data = json.load(open(src, encoding="utf8"))
    where = {e["id"]: (round(e["lat"] * 1e5), round(e["lon"] * 1e5)) for e in data["elements"] if e["type"] == "node"}
    ways = [e for e in data["elements"] if e["type"] == "way" and next((e["tags"][k] for k in ("motor_vehicle", "vehicle", "access") if k in e["tags"]), None) not in CLOSED and e["tags"].get("oneway") not in ("reversible", "alternating")]  # the most specific rule counts
    used = collections.Counter(n for w in ways for n in w["nodes"])
    for w in ways:
        used[w["nodes"][0]] += 1
        used[w["nodes"][-1]] += 1
    ids, nodes, names, name_at, edges = {}, [], [""], {"": 0}, []

    def node(n):
        if n not in ids:
            ids[n] = len(nodes)
            nodes.append(where[n])
        return ids[n]

    for w in ways:
        t = w["tags"]
        kind = t["highway"]
        one = t.get("oneway")
        way = -1 if one in ("-1", "reverse") else 1 if one in ("yes", "1", "true") or (one != "no" and (t.get("junction") in ("roundabout", "circular") or kind in ("motorway", "motorway_link"))) else 0
        name = t.get("name:en") or t.get("name") or t.get("ref") or ""
        if name not in name_at:
            name_at[name] = len(names)
            names.append(name)
        cls = CLASSES.index(kind.replace("_link", "")) + (10 if kind.endswith("_link") else 0)
        ns = w["nodes"][::-1] if way < 0 else w["nodes"]
        start = 0
        for i in range(1, len(ns)):
            if used[ns[i]] < 2 and i < len(ns) - 1:
                continue
            part = [where[n] for n in ns[start:i + 1]]
            k = math.cos(math.radians(part[0][0] / 1e5))
            metres = sum(math.hypot((b[1] - a[1]) * 1.11195 * k, (b[0] - a[0]) * 1.11195) for a, b in zip(part, part[1:]))
            mid = simplify(part)[1:-1]
            edges.append([node(ns[start]), node(ns[i]), round(metres), cls, abs(way), name_at[name], [c for p in mid for c in p]])
            start = i
    result = {"source": "OpenStreetMap contributors, ODbL 1.0", "asOf": data["osm3s"]["timestamp_osm_base"], "box": [float(x) for x in box.split(",")], "classes": CLASSES, "names": names, "nodes": [c for n in nodes for c in n], "edges": edges}
    with open(out, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, compresslevel=9) as f:
        f.write(json.dumps(result, separators=(",", ":"), ensure_ascii=False).encode())
    print(len(nodes), "junctions,", len(edges), "roads,", sum(e[4] for e in edges), "one-way")


main(*sys.argv[1:4])
