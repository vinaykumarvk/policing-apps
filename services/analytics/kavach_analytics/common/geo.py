"""Geometry helpers (LLD FR-010 §6.1, §7.1; THR-MODEL-HOTSPOT v2 / requirements §9 AMB-15).

- local equirectangular projection around a centroid (km) and its inverse, cluster polygons;
- 0.01° grid cells (KDE heat cells, LLD §6.1);
- haversine distances;
- H3 resolution-8 cells (the AMB-15 evaluation unit) computed in pure Python.

H3 note. The contract unit is the H3 resolution-8 cell. No Python H3 binding is in the dependency register, so the
cell is computed here with the published H3 grid definition (Uber H3, Apache-2.0 reference algorithm: icosahedron
faces in the Dymaxion orientation, gnomonic projection onto the closest face, aperture-7 Class II grid at even
resolutions, hex2d -> IJK quantisation). `h3_cell(lat, lon)` returns the key "<face>:<i>:<j>:<k>" of the containing
cell on its home face; two points share a key iff they lie in the same H3 res-8 cell (except for the few cells that
straddle an icosahedron edge, none of which lie in Andhra Pradesh — every AP point is on face 5). Partition equality
with the reference implementation is asserted by tests/test_geo_h3.py against recorded reference vectors.
"""
from __future__ import annotations

import math
from typing import Iterable

import numpy as np
from shapely import wkt as shp_wkt
from shapely.geometry import MultiPoint, MultiPolygon, Point, Polygon
from shapely.ops import unary_union

EARTH_RADIUS_M = 6_371_008.8
KM_PER_DEG_LAT = 110.574
KM_PER_DEG_LON_EQ = 111.320
GRID_DEG = 0.01

# ───────────── haversine ─────────────


def haversine_m(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    dp = p2 - p1
    dl = math.radians(lon2 - lon1)
    a = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(a)))


def haversine_m_vec(lat: np.ndarray, lon: np.ndarray, lat0: float, lon0: float) -> np.ndarray:
    p1 = np.radians(lat)
    p2 = math.radians(lat0)
    dp = p2 - p1
    dl = np.radians(lon0 - lon)
    a = np.sin(dp / 2) ** 2 + np.cos(p1) * math.cos(p2) * np.sin(dl / 2) ** 2
    return 2 * EARTH_RADIUS_M * np.arcsin(np.minimum(1.0, np.sqrt(a)))


# ───────────── local projection (§6.1) ─────────────


class LocalProjection:
    """x = (lon − λ0)·111.320·cos φ0 km, y = (lat − φ0)·110.574 km."""

    def __init__(self, lat0: float, lon0: float):
        self.lat0 = float(lat0)
        self.lon0 = float(lon0)
        self.kx = KM_PER_DEG_LON_EQ * math.cos(math.radians(self.lat0))
        self.ky = KM_PER_DEG_LAT

    @classmethod
    def around(cls, lat: np.ndarray, lon: np.ndarray) -> "LocalProjection":
        return cls(float(np.mean(lat)), float(np.mean(lon)))

    def forward(self, lat: np.ndarray, lon: np.ndarray) -> np.ndarray:
        lat = np.asarray(lat, dtype=float)
        lon = np.asarray(lon, dtype=float)
        return np.column_stack(((lon - self.lon0) * self.kx, (lat - self.lat0) * self.ky))

    def inverse_xy(self, x: float, y: float) -> tuple[float, float]:
        """(x, y) km → (lon, lat)."""
        return (self.lon0 + x / self.kx, self.lat0 + y / self.ky)


def _to_wgs84(geom, proj: LocalProjection):
    def ring(coords):
        return [proj.inverse_xy(x, y) for x, y in coords]

    if isinstance(geom, Polygon):
        return Polygon(ring(geom.exterior.coords), [ring(i.coords) for i in geom.interiors])
    if isinstance(geom, MultiPolygon):
        return MultiPolygon([_to_wgs84(g, proj) for g in geom.geoms])
    raise TypeError(f"unexpected geometry {geom.geom_type}")


def cluster_polygon(xy: np.ndarray, proj: LocalProjection, buffer_km: float = 0.05):
    """§6.1: convex hull (≥ 3 non-collinear points) buffered 0.05 km, else the union of 0.05 km point buffers;
    returned in WGS84 together with the area in km² (computed in the local projection)."""
    pts = MultiPoint([tuple(p) for p in np.asarray(xy, dtype=float)])
    hull = pts.convex_hull
    if isinstance(hull, Polygon) and hull.area > 0:
        shape = hull.buffer(buffer_km, quad_segs=8)
    else:
        shape = unary_union([Point(tuple(p)).buffer(buffer_km, quad_segs=8) for p in np.asarray(xy, dtype=float)])
    area_km2 = float(shape.area)
    return _to_wgs84(shape, proj), area_km2


def geom_wkt(geom) -> str:
    return shp_wkt.dumps(geom, rounding_precision=7)


# ───────────── 0.01° grid (KDE heat cells) ─────────────


def grid_cell(lat: float, lon: float, deg: float = GRID_DEG) -> tuple[int, int]:
    return (int(math.floor(lat / deg + 1e-9)), int(math.floor(lon / deg + 1e-9)))


def grid_cell_centre(cell: tuple[int, int], deg: float = GRID_DEG) -> tuple[float, float]:
    return ((cell[0] + 0.5) * deg, (cell[1] + 0.5) * deg)


def grid_cell_polygon(cell: tuple[int, int], deg: float = GRID_DEG) -> Polygon:
    la, lo = cell[0] * deg, cell[1] * deg
    return Polygon([(lo, la), (lo + deg, la), (lo + deg, la + deg), (lo, la + deg), (lo, la)])


def grid_cell_id(cell: tuple[int, int]) -> str:
    return f"{cell[0]}:{cell[1]}"


# ───────────── H3 resolution-8 cells (AMB-15) ─────────────

_M_SQRT3_2 = 0.8660254037844386467637231707529361834714
_M_RSIN60 = 1.0 / _M_SQRT3_2
_RES0_U_GNOMONIC = 0.38196601125010500003
_M_SQRT7 = 2.6457513110645905905016157536392604257102
_M_AP7_ROT_RADS = 0.333473172251832115336090755351601070065900389
_EPS = 0.0000000000000001
_TWO_PI = 2.0 * math.pi

# icosahedron face centres (lat, lng radians) and the Class II i-axis azimuth of each face (H3 reference tables)
_FACE_CENTER_GEO = (
    (0.803582649718989942, 1.248397419617396099),
    (1.307747883455638156, 2.536945009877921159),
    (1.054751253523952054, -1.347517358900396623),
    (0.600191595538186799, -0.450603909469755746),
    (0.491715428198773866, 0.401988202911306943),
    (0.172745327415618701, 1.678146885280433686),
    (0.605929321571350690, 2.953923329812411617),
    (0.427370518328979641, -1.888876200336285401),
    (-0.079066118549212831, -0.733429513380867741),
    (-0.230961644455383637, 0.506495587332349035),
    (0.079066118549212831, 2.408163140208925497),
    (0.230961644455383637, -2.635097066257444203),
    (-0.172745327415618701, -1.463445768309359553),
    (-0.605929321571350690, -0.187669323777381622),
    (-0.427370518328979641, 1.252716453253507838),
    (-0.600191595538186799, 2.690988744120037492),
    (-0.491715428198773866, -2.739604450678486295),
    (-0.803582649718989942, -1.893195233972397139),
    (-1.307747883455638156, -0.604647643711872080),
    (-1.054751253523952054, 1.794075294689396615),
)
_FACE_AXES_AZ_CII0 = (
    5.619958268523939882, 5.760339081714187279, 0.780213654393430055, 0.430469363979999913,
    6.130269123335111400, 2.692877706530642877, 2.982963003477243874, 3.532912002790141181,
    3.494305004259568154, 3.003214169499538391, 5.930472956509811562, 0.138378484090254847,
    0.448714947059150361, 0.158629650112549365, 5.891865957979238535, 2.711123289609793325,
    3.294508837434268316, 3.804819692245439833, 3.664438879055192436, 2.361378999196363184,
)
_FACE_CENTER_XYZ = tuple(
    (math.cos(la) * math.cos(lo), math.cos(la) * math.sin(lo), math.sin(la)) for la, lo in _FACE_CENTER_GEO
)
H3_RES = 8


def _pos_angle(a: float) -> float:
    t = math.fmod(a, _TWO_PI)
    return t + _TWO_PI if t < 0 else t


def _azimuth(lat1: float, lng1: float, lat2: float, lng2: float) -> float:
    return math.atan2(
        math.cos(lat2) * math.sin(lng2 - lng1),
        math.cos(lat1) * math.sin(lat2) - math.sin(lat1) * math.cos(lat2) * math.cos(lng2 - lng1),
    )


def _ijk_normalize(i: int, j: int, k: int) -> tuple[int, int, int]:
    if i < 0:
        j -= i
        k -= i
        i = 0
    if j < 0:
        i -= j
        k -= j
        j = 0
    if k < 0:
        i -= k
        j -= k
        k = 0
    m = min(i, j, k)
    if m > 0:
        i, j, k = i - m, j - m, k - m
    return i, j, k


def _hex2d_to_ijk(x: float, y: float) -> tuple[int, int, int]:
    a1 = abs(x)
    a2 = abs(y)
    x2 = a2 * _M_RSIN60
    x1 = a1 + x2 / 2.0
    m1 = int(x1)
    m2 = int(x2)
    r1 = x1 - m1
    r2 = x2 - m2
    if r1 < 0.5:
        if r1 < 1.0 / 3.0:
            i = m1
            j = m2 if r2 < (1.0 + r1) / 2.0 else m2 + 1
        else:
            j = m2 if r2 < (1.0 - r1) else m2 + 1
            i = m1 + 1 if ((1.0 - r1) <= r2 and r2 < (2.0 * r1)) else m1
    else:
        if r1 < 2.0 / 3.0:
            j = m2 if r2 < (1.0 - r1) else m2 + 1
            i = m1 if ((2.0 * r1 - 1.0) < r2 and r2 < (1.0 - r1)) else m1 + 1
        else:
            if r2 < (r1 / 2.0):
                i, j = m1 + 1, m2
            else:
                i, j = m1 + 1, m2 + 1
    if x < 0.0:
        if j % 2 == 0:
            axisi = j // 2
            diff = i - axisi
            i = i - 2 * diff
        else:
            axisi = (j + 1) // 2
            diff = i - axisi
            i = i - (2 * diff + 1)
    if y < 0.0:
        i = i - (2 * j + 1) // 2
        j = -j
    return _ijk_normalize(i, j, 0)


def _closest_face(lat: float, lng: float) -> tuple[int, float]:
    v = (math.cos(lat) * math.cos(lng), math.cos(lat) * math.sin(lng), math.sin(lat))
    best, best_sqd = 0, 5.0
    for f, c in enumerate(_FACE_CENTER_XYZ):
        sqd = (c[0] - v[0]) ** 2 + (c[1] - v[1]) ** 2 + (c[2] - v[2]) ** 2
        if sqd < best_sqd:
            best, best_sqd = f, sqd
    return best, best_sqd


def h3_face_ijk(lat_deg: float, lon_deg: float, res: int = H3_RES) -> tuple[int, int, int, int]:
    """(face, i, j, k) of the H3 cell at `res` containing the point, on the point's closest icosahedron face."""
    lat, lng = math.radians(lat_deg), math.radians(lon_deg)
    face, sqd = _closest_face(lat, lng)
    r = math.acos(max(-1.0, min(1.0, 1.0 - sqd / 2.0)))
    if r < _EPS:
        return (face, 0, 0, 0)
    fc = _FACE_CENTER_GEO[face]
    theta = _pos_angle(_FACE_AXES_AZ_CII0[face] - _pos_angle(_azimuth(fc[0], fc[1], lat, lng)))
    if res % 2 == 1:
        theta = _pos_angle(theta - _M_AP7_ROT_RADS)
    r = math.tan(r) / _RES0_U_GNOMONIC * (_M_SQRT7 ** res)
    i, j, k = _hex2d_to_ijk(r * math.cos(theta), r * math.sin(theta))
    return (face, i, j, k)


def h3_cell(lat_deg: float, lon_deg: float, res: int = H3_RES) -> str:
    f, i, j, k = h3_face_ijk(lat_deg, lon_deg, res)
    return f"{f}:{i}:{j}:{k}"


def h3_cell_centre(cell: str, res: int = H3_RES) -> tuple[float, float]:
    """(lat, lon) degrees of the centre of a cell key returned by h3_cell."""
    f, i, j, k = (int(p) for p in cell.split(":"))
    x = (i - k) - 0.5 * (j - k)
    y = (j - k) * _M_SQRT3_2
    fc = _FACE_CENTER_GEO[f]
    r = math.hypot(x, y)
    if r < _EPS:
        return (math.degrees(fc[0]), math.degrees(fc[1]))
    theta = math.atan2(y, x)
    r = math.atan(r / (_M_SQRT7 ** res) * _RES0_U_GNOMONIC)
    if res % 2 == 1:
        theta = _pos_angle(theta + _M_AP7_ROT_RADS)
    az = _pos_angle(_FACE_AXES_AZ_CII0[f] - theta)
    sinlat = math.sin(fc[0]) * math.cos(r) + math.cos(fc[0]) * math.sin(r) * math.cos(az)
    sinlat = max(-1.0, min(1.0, sinlat))
    lat = math.asin(sinlat)
    sinlng = math.sin(az) * math.sin(r) / math.cos(lat)
    coslng = (math.cos(r) - math.sin(fc[0]) * math.sin(lat)) / math.cos(fc[0]) / math.cos(lat)
    sinlng = max(-1.0, min(1.0, sinlng))
    coslng = max(-1.0, min(1.0, coslng))
    lng = fc[1] + math.atan2(sinlng, coslng)
    lng = (lng + math.pi) % _TWO_PI - math.pi
    return (math.degrees(lat), math.degrees(lng))


def h3_cells(lat: Iterable[float], lon: Iterable[float], res: int = H3_RES) -> list[str]:
    return [h3_cell(float(a), float(b), res) for a, b in zip(lat, lon)]


# mean H3 res-8 hexagon edge (km) — the half-diagonal used where a cell must "intersect" a disc
H3_R8_EDGE_KM = 0.461354684
