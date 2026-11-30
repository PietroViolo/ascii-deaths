"""
One day of deaths, placed where people live.

Same idea as globalbirths.R, but for a full day and in Python:
  1. WPP 2024 gives each country's deaths per year -> deaths per day.
  2. Kontur population (H3 resolution-4 hexagons) says where people live.
  3. Each hexagon is assigned to a country (Natural Earth 50m, via world-atlas).
  4. Each country's daily deaths are spread over its hexagons in proportion
     to population, jittered inside the hexagon, and given a random time
     between 0 and 60 seconds (60 s on screen = 24 hours).

Usage (from the repo root):
    pip install h3==4.1.2 shapely==2.0.6 pandas numpy
    python Scripts/deaths_day.py

Writes static/data/deaths_day.csv with columns longitude, latitude, time, continent
(1 Africa, 2 Asia, 3 Europe, 4 North America, 5 South America, 6 Oceania).
"""
import json
import math
import sqlite3
from pathlib import Path

import h3
import numpy as np
import pandas as pd
from shapely import STRtree, points
from shapely.geometry import MultiPolygon, Polygon

ROOT = Path(__file__).resolve().parent.parent
KONTUR = ROOT / "Data" / "kontur_population_20231101_r4.gpkg"
WPP = ROOT / "Data" / "WPP2024_Demographic_Indicators_Medium.csv"
COUNTRIES = ROOT / "static" / "data" / "countries-50m.json"
OUT = ROOT / "static" / "data" / "deaths_day.csv"

YEAR = "2024"
DAYS_PER_YEAR = 365.25
SECONDS = 60.0
SEED = 2024
MAX_NEAREST_DEG = 1.0  # coastal hexagons whose centre is in the sea snap to a country this close

rng = np.random.default_rng(SEED)


# ---------------------------------------------------------------------------
# Countries: TopoJSON -> shapely polygons keyed by ISO 3166 numeric code
# ---------------------------------------------------------------------------
def load_countries(path):
    topo = json.loads(path.read_text())
    sx, sy = topo["transform"]["scale"]
    tx, ty = topo["transform"]["translate"]
    arcs = []
    for arc in topo["arcs"]:
        x = y = 0
        pts = []
        for dx, dy in arc:
            x += dx
            y += dy
            pts.append((x * sx + tx, y * sy + ty))
        arcs.append(pts)

    def ring(indices):
        out = []
        for i in indices:
            a = arcs[i] if i >= 0 else arcs[~i][::-1]
            out.extend(a if not out else a[1:])
        # unwrap rings that cross the date line so they stay continuous
        unwrapped, shift = [], 0.0
        for k, (lon, lat) in enumerate(out):
            if k:
                d = lon - out[k - 1][0]
                if d > 180:
                    shift -= 360
                elif d < -180:
                    shift += 360
            unwrapped.append((lon + shift, lat))
        return unwrapped

    def polygons(rings_list):
        result = []
        for rings in rings_list:
            shell, *holes = [ring(r) for r in rings]
            poly = Polygon(shell, holes).buffer(0)
            minx, _, maxx, _ = poly.bounds
            result.append(poly)
            # copies shifted by 360 so points on either side of the date line match
            if maxx > 180:
                result.append(Polygon([(x - 360, y) for x, y in shell]).buffer(0))
            if minx < -180:
                result.append(Polygon([(x + 360, y) for x, y in shell]).buffer(0))
        return result

    geoms, codes = [], []
    for g in topo["objects"]["countries"]["geometries"]:
        code = g.get("id")
        if code is None:
            continue
        if g["type"] == "Polygon":
            parts = polygons([g["arcs"]])
        elif g["type"] == "MultiPolygon":
            parts = polygons(g["arcs"])
        else:
            continue
        geoms.append(MultiPolygon([p for p in parts if p.geom_type == "Polygon"] +
                                  [q for p in parts if p.geom_type == "MultiPolygon" for q in p.geoms]))
        codes.append(int(code))
    return geoms, np.array(codes)


# ---------------------------------------------------------------------------
# Hexagons with population
# ---------------------------------------------------------------------------
with sqlite3.connect(KONTUR) as con:
    hex_df = pd.read_sql("select h3, population from population where population > 0", con)
centres = np.array([h3.cell_to_latlng(c) for c in hex_df.h3])  # (lat, lon)
hex_df["lat"] = centres[:, 0]
hex_df["lon"] = centres[:, 1]
# Typical distance from centre to corner, used for jitter
hex_df["radius_km"] = [h3.average_hexagon_edge_length(4, unit="km")] * len(hex_df)

geoms, codes = load_countries(COUNTRIES)
tree = STRtree(geoms)
pts = points(hex_df.lon.values, hex_df.lat.values)

pt_idx, geom_idx = tree.query(pts, predicate="within")
country = np.full(len(hex_df), -1)
country[pt_idx] = codes[geom_idx]

missing = np.where(country < 0)[0]
near_pt, near_geom = tree.query_nearest(pts[missing], max_distance=MAX_NEAREST_DEG, all_matches=False)
country[missing[near_pt]] = codes[near_geom]
hex_df["loc_id"] = country
unassigned = hex_df[hex_df.loc_id < 0]
hex_df = hex_df[hex_df.loc_id >= 0]

# ---------------------------------------------------------------------------
# Deaths per day per country (WPP: thousands per year)
# ---------------------------------------------------------------------------
wpp_all = pd.read_csv(WPP, dtype=str, encoding="utf-8-sig", low_memory=False)
wpp_all = wpp_all[wpp_all.Time == YEAR]
wpp = wpp_all[wpp_all.ISO3_code.notna()].copy()
wpp["loc_id"] = wpp.LocID.astype(int)
wpp["per_day"] = wpp.Deaths.astype(float) * 1000 / DAYS_PER_YEAR

# Continent of each country, by walking up the UN hierarchy (country -> subregion -> region).
# Codes used in the CSV: 1 Africa, 2 Asia, 3 Europe, 4 North America, 5 South America, 6 Oceania.
# Central America and the Caribbean count as North America; Russia is in Europe and Turkiye in Asia (UN regions).
# 918 is the "Northern America" subregion code that USA/Canada point to (no row of its own in WPP)
CONTINENT_OF_UN_ID = {903: 1, 935: 2, 908: 3, 905: 4, 918: 4, 915: 4, 916: 4, 931: 5, 909: 6}
_tree = wpp_all.dropna(subset=["ParentID"])
parent_of = dict(zip(_tree.LocID.astype(int), _tree.ParentID.astype(int)))


def continent_of(loc_id):
    seen = set()
    while loc_id in parent_of and loc_id not in seen:
        if loc_id in CONTINENT_OF_UN_ID:
            return CONTINENT_OF_UN_ID[loc_id]
        seen.add(loc_id)
        loc_id = parent_of[loc_id]
    return CONTINENT_OF_UN_ID.get(loc_id, 0)


rows = []
matched_deaths = 0.0
for loc_id, group in hex_df.groupby("loc_id"):
    match = wpp[wpp.loc_id == loc_id]
    if match.empty:
        continue
    per_day = match.per_day.iloc[0]
    matched_deaths += per_day
    # stochastic rounding keeps small countries' expected totals right
    n = int(math.floor(per_day) + (rng.random() < per_day - math.floor(per_day)))
    if n == 0:
        continue
    weights = group.population.values / group.population.values.sum()
    picks = rng.choice(len(group), size=n, p=weights)
    lat0 = group.lat.values[picks]
    lon0 = group.lon.values[picks]
    # uniform jitter inside a disc the size of the hexagon
    r_km = group.radius_km.values[picks] * np.sqrt(rng.random(n))
    theta = rng.random(n) * 2 * np.pi
    lat = lat0 + (r_km * np.sin(theta)) / 111.32
    lon = lon0 + (r_km * np.cos(theta)) / (111.32 * np.cos(np.radians(lat0)))
    lon = (lon + 180) % 360 - 180
    t = rng.random(n) * SECONDS
    rows.append(np.column_stack([lon, lat, t, np.full(n, continent_of(int(loc_id)))]))

out = np.vstack(rows)
out = out[np.argsort(out[:, 2])]
pd.DataFrame({
    "longitude": np.round(out[:, 0], 3),
    "latitude": np.round(out[:, 1], 3),
    "time": np.round(out[:, 2], 3),
    "continent": out[:, 3].astype(int),
}).to_csv(OUT, index=False)

world_per_day = wpp.per_day.sum()
print(f"hexagons: {len(hex_df):,} assigned, {len(unassigned):,} unassigned "
      f"({unassigned.population.sum():,.0f} people)")
print(f"WPP deaths per day: {world_per_day:,.0f}; in matched countries: {matched_deaths:,.0f}")
print(f"wrote {len(out):,} deaths to {OUT.relative_to(ROOT)}")
names = {0: "unknown", 1: "Africa", 2: "Asia", 3: "Europe", 4: "North America", 5: "South America", 6: "Oceania"}
counts = pd.Series(out[:, 3].astype(int)).value_counts().sort_index()
print("by continent: " + ", ".join(f"{names[k]} {v:,}" for k, v in counts.items()))
unmatched = wpp[~wpp.loc_id.isin(hex_df.loc_id.unique())]
print(f"WPP countries with no hexagons ({len(unmatched)}): "
      f"{unmatched.per_day.sum():,.0f} deaths/day, e.g. "
      + ", ".join(unmatched.sort_values('per_day', ascending=False).Location.head(8)))
