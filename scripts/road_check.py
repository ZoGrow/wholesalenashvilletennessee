"""Busy-road check test (Zack 2026-12-02): geocode addresses with the US Census geocoder, then list the
OpenStreetMap roads near each house with their class and distance. Writes stats/road_check.json."""
import json, math, sys, time, urllib.parse, urllib.request

UA = {"User-Agent": "wholesale-lead-bot/1.0"}


def get(url, data=None):
    req = urllib.request.Request(url, data=data, headers=UA)
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def geocode(addr):
    q = urllib.parse.urlencode({"address": addr, "benchmark": "Public_AR_Current", "format": "json"})
    m = get(f"https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?{q}")["result"]["addressMatches"]
    return (m[0]["coordinates"]["y"], m[0]["coordinates"]["x"], m[0]["matchedAddress"]) if m else None


def dist_m(lat, lon, geom):
    # distance from point to polyline, flat-earth approximation (fine at this scale)
    kx, ky = 111320 * math.cos(math.radians(lat)), 110540
    best = 1e9
    pts = [((g["lon"] - lon) * kx, (g["lat"] - lat) * ky) for g in geom]
    for (x1, y1), (x2, y2) in zip(pts, pts[1:]):
        dx, dy = x2 - x1, y2 - y1
        t = max(0, min(1, -(x1 * dx + y1 * dy) / (dx * dx + dy * dy or 1)))
        best = min(best, math.hypot(x1 + t * dx, y1 + t * dy))
    return round(best)


out = []
for addr in sys.argv[1].split("|"):
    addr = addr.strip()
    try:
        g = (float(addr.split(",")[0]), float(addr.split(",")[1]), "coords") if addr.replace(",", "").replace(".", "").replace("-", "").replace(" ", "").isdigit() else geocode(addr)
    except Exception as e:
        out.append({"address": addr, "error": f"geocode {e}"}); continue
    if not g:
        out.append({"address": addr, "error": "no geocode"}); continue
    lat, lon, matched = g
    q = f'[out:json][timeout:25];way(around:120,{lat},{lon})["highway"]["highway"!~"footway|service|path|cycleway|steps|track"];out tags geom;'
    data = None
    for mirror in ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter"] * 2:
        try:
            data = get(mirror, urllib.parse.urlencode({"data": q}).encode()); break
        except Exception as e:
            print("overpass", mirror, e); time.sleep(3)
    if data is None:
        out.append({"address": addr, "error": "overpass failed"}); continue
    roads = sorted(({"name": w["tags"].get("name") or w["tags"].get("ref"), "ref": w["tags"].get("ref"), "class": w["tags"]["highway"],
                     "lanes": w["tags"].get("lanes"), "maxspeed": w["tags"].get("maxspeed"), "m": dist_m(lat, lon, w["geometry"])}
                    for w in data.get("elements", [])), key=lambda r: r["m"])
    # Zack 2026-12-19/20 "too rural": an established subdivision around the house = named residential streets nearby.
    sq = f'[out:json][timeout:25];way(around:400,{lat},{lon})["highway"~"^(residential|living_street)$"]["name"];out tags;'
    sub = None
    for mirror in ["https://overpass-api.de/api/interpreter", "https://overpass.private.coffee/api/interpreter", "https://overpass.kumi.systems/api/interpreter"] * 2:
        try:
            sd = get(mirror, urllib.parse.urlencode({"data": sq}).encode())
            names = sorted({w["tags"]["name"] for w in sd.get("elements", [])})
            sub = {"streets": len(names), "names": names[:12]}; break
        except Exception as e:
            print("overpass", mirror, e); time.sleep(3)
    out.append({"address": addr, "matched": matched, "lat": lat, "lon": lon, "subdivision": sub, "roads": roads})
    time.sleep(2)
json.dump(out, open("stats/road_check.json", "w"), indent=1)
print(json.dumps(out, indent=1))
