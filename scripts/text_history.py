"""Read-only: every SMS in GHL since a start date (Central time), bucketed by day, for the numbers dashboard.
Each outbound text is one of: new (first text to that agent), follow_up (we texted again and they haven't
answered since our last text), conversation (we answered something they said: the bot or Zack).
Saves stats/text_history.json. Usage: python scripts/text_history.py [YYYY-MM-DD start, default 35 days ago]"""
import json, os, sys, threading, time, urllib.error, urllib.parse, urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

H = {"Authorization": f"Bearer {os.environ['GHL_TOKEN']}", "Version": "2021-07-28", "Accept": "application/json",
     "User-Agent": "Mozilla/5.0"}
GHL, loc = "https://services.leadconnectorhq.com", os.environ["GHL_LOCATION_ID"]
CT = ZoneInfo("America/Chicago")
today = datetime.now(CT).date()
first = datetime.strptime(sys.argv[1], "%Y-%m-%d").date() if len(sys.argv) > 1 and sys.argv[1] else today - timedelta(days=35)
start = datetime(first.year, first.month, first.day, tzinfo=CT)

_lock, _last = threading.Lock(), [0.0]
def get(path):
    for attempt in range(6):
        with _lock:  # ~5 requests a second, leaving room under GHL's 100 / 10 s for the live SMS bot
            wait = _last[0] + 0.2 - time.time()
            if wait > 0: time.sleep(wait)
            _last[0] = time.time()
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(GHL + path, headers=H), timeout=60))
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503, 504) and attempt < 5:
                time.sleep(2 ** attempt); continue
            raise
        except (urllib.error.URLError, TimeoutError):
            if attempt < 5: time.sleep(2 ** attempt); continue
            raise

def when(v):
    if isinstance(v, (int, float)): return datetime.fromtimestamp(v / 1000, tz=CT)
    return datetime.fromisoformat(str(v).replace("Z", "+00:00")).astimezone(CT)

convs, after = [], None
while True:
    q = {"locationId": loc, "limit": 100, "sortBy": "last_message_date", "sort": "desc"}
    if after: q["startAfterDate"] = after
    page = get("/conversations/search?" + urllib.parse.urlencode(q)).get("conversations", [])
    if not page: break
    done = False
    for c in page:
        if when(c.get("lastMessageDate") or 0) < start: done = True; break
        convs.append(c)
    if done: break
    after = page[-1].get("lastMessageDate") or page[-1].get("sort", [None])[0]
    if not after: break
print("conversations", len(convs), flush=True)

days = defaultdict(lambda: {"new": 0, "follow_up": 0, "conversation": 0, "failed": 0, "replies": 0,
                            "agents_texted": set(), "agents_replied": set()})
dl = threading.Lock()

def one(c):
    try:
        m = get(f"/conversations/{c['id']}/messages?limit=100").get("messages", {})
    except Exception as e:
        print("skip", c.get("id"), e); return
    msgs = [x for x in (m.get("messages", []) if isinstance(m, dict) else m)
            if x.get("messageType") == "TYPE_SMS" or x.get("type") == 2]
    msgs.sort(key=lambda x: when(x["dateAdded"]))
    seen_out, prev = False, None
    with dl:
        for x in msgs:
            t = when(x["dateAdded"]); d = days[str(t.date())] if t >= start else None
            if x.get("direction") == "outbound":
                kind = "new" if not seen_out else ("conversation" if prev == "inbound" else "follow_up")
                seen_out, prev = True, "outbound"
                if d is not None:
                    d[kind] += 1; d["agents_texted"].add(c["contactId"])
                    if (x.get("status") or "") in ("failed", "undelivered"): d["failed"] += 1
            else:
                prev = "inbound"
                if d is not None:
                    d["replies"] += 1; d["agents_replied"].add(c["contactId"])

with ThreadPoolExecutor(4) as ex:
    for i, _ in enumerate(ex.map(one, convs)):
        if i % 2000 == 0: print(i, flush=True)

rows = []
for k in sorted(days):
    d = days[k]
    rows.append({"date": k, "new": d["new"], "follow_up": d["follow_up"], "conversation": d["conversation"],
                 "total": d["new"] + d["follow_up"] + d["conversation"], "failed": d["failed"],
                 "replies": d["replies"], "agents_texted": len(d["agents_texted"]), "agents_replied": len(d["agents_replied"])})
os.makedirs("stats", exist_ok=True)
json.dump({"from": str(first), "run_at": datetime.now(ZoneInfo("UTC")).isoformat(timespec="seconds"),
           "conversations": len(convs), "days": rows}, open("stats/text_history.json", "w"), indent=1)
print(json.dumps(rows[-10:], indent=1))
