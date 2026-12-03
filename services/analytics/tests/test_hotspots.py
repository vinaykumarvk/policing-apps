"""TC-006..TC-011 (lld/FR-010-tests.md; LLD §6.1, AC-010-1)."""
from __future__ import annotations

import pandas as pd
import shapely
from shapely.geometry import Point

from kavach_analytics import hotspots
from kavach_analytics.common.geo import geom_wkt, haversine_m

from .factories import GUNTUR, fir_frame, offset, planted_cluster, rng, uniform_points


def test_tc006_dbscan_finds_planted_cluster():
    r = rng(0)
    pts = planted_cluster(r, GUNTUR, 30, 300.0) + uniform_points(r, 200, GUNTUR, 10.0)
    rows = hotspots.dbscan(fir_frame(pts), eps_m=250, min_pts=8)
    assert len(rows) == 1
    assert rows[0].geom.contains(Point(GUNTUR[1], GUNTUR[0]))
    assert 28 <= rows[0].fir_count <= 32


def test_tc007_dbscan_eps_in_metres():
    a = GUNTUR
    b390 = offset(a[0], a[1], 0, 390)
    b410 = offset(a[0], a[1], 0, 410)
    assert abs(haversine_m(*a, *b390) - 390) < 1.0
    assert len(hotspots.dbscan(fir_frame([a, b390]), eps_m=400, min_pts=2)) == 1
    assert hotspots.dbscan(fir_frame([a, b410]), eps_m=400, min_pts=2) == []


def test_tc008_kmeans_k_rule_and_small_clusters_dropped():
    assert hotspots.kmeans_k(200, 40) == 5
    r = rng(0)
    # 4 tight groups of 49 + 4 isolated points far apart → k = 5; the cluster(s) holding < 5 points are dropped
    pts = []
    for i in range(4):
        pts += planted_cluster(r, offset(GUNTUR[0], GUNTUR[1], 6000 * i, 0), 49, 200.0)
    pts += [offset(GUNTUR[0], GUNTUR[1], -15000, 15000 + 50 * i) for i in range(4)]
    rows = hotspots.kmeans(fir_frame(pts), k_div=40)
    assert len(rows) >= 1
    assert all(row.fir_count >= 5 for row in rows)
    assert sum(row.fir_count for row in rows) <= 200


def test_tc009_polygon_degenerate_cases():
    same = [GUNTUR, GUNTUR]
    rows = hotspots.dbscan(fir_frame(same), eps_m=100, min_pts=2)
    assert len(rows) == 1 and shapely.is_valid(rows[0].geom) and rows[0].geom.area > 0
    line = [GUNTUR, offset(GUNTUR[0], GUNTUR[1], 0, 50), offset(GUNTUR[0], GUNTUR[1], 0, 100)]
    rows = hotspots.dbscan(fir_frame(line), eps_m=100, min_pts=2)
    assert len(rows) == 1 and shapely.is_valid(rows[0].geom) and rows[0].geom.area > 0


def test_tc010_kde_top_cells():
    r = rng(0)
    pts = uniform_points(r, 1000, GUNTUR, 30.0)
    rows = hotspots.kde_cells(fir_frame(pts), bandwidth_m=500)
    assert 0 < len(rows) <= 500
    assert rows[0].cluster_no == 1
    dens = [row.density for row in rows]
    assert dens == sorted(dens, reverse=True)
    for row in rows[:20]:
        minx, miny, maxx, maxy = row.geom.bounds
        assert abs((maxx - minx) - 0.01) < 1e-9 and abs((maxy - miny) - 0.01) < 1e-9


def _snapshot(rows):
    return [(r.cluster_no, geom_wkt(r.geom), r.fir_count) for r in rows]


def test_tc011_hotspot_determinism():
    r = rng(0)
    pts = planted_cluster(r, GUNTUR, 40, 400.0) + uniform_points(r, 300, GUNTUR, 10.0)
    f = fir_frame(pts)
    for method, params in (("DBSCAN", {"eps_m": 300, "min_pts": 8}), ("KMEANS", {"k_div": 40}), ("KDE", {"bandwidth_m": 500})):
        a = _snapshot(hotspots.compute(method, f, params))
        b = _snapshot(hotspots.compute(method, f.sample(frac=1.0, random_state=1).sort_values("fir_id"), params))
        assert a == b and len(a) > 0


def test_only_occurrence_points_are_clustered():
    pts = planted_cluster(rng(0), GUNTUR, 20, 200.0)
    f = pd.concat([fir_frame(pts), fir_frame(pts, precision="STATION", first_id=100)])
    assert len(hotspots.occurrence_points(f)) == 20


def test_effective_params_override_within_method():
    p = hotspots.effective_params("DBSCAN", {"eps_m": 400, "min_pts": 8, "window_weeks": 8}, {"eps_m": 600, "k_div": 99})
    assert p["eps_m"] == 600 and p["min_pts"] == 8 and "k_div" not in p
