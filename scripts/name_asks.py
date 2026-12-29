"""Read-only: find agents (last N days) who asked who we are (last name, full name, company, website, LLC,
"who is this"), what we answered, and whether the talk kept going. Saves stats/name_asks.json."""
import json, os, re, sys, time, urllib.error, urllib.parse, urllib.request
from collections import Counter
from datetime import datetime, timedelta, timezone

H = {"Authorization": f"Bearer {os.environ['GHL_TOKEN']}", "Version": "2021-07-28", "Accept": "application/json",
     "User-Agent": "Mozilla/5.0"}
GHL, loc = "https://services.leadconnectorhq.com", os.environ["GHL_LOCATION_ID"]
DAYS = int(sys.argv[1]) if len(sys.argv) > 1 and sys.argv[1] else 45
now = datetime.now(timezone.utc)
since = now - timedelta(days=DAYS)
ASK = re.compile(r"last name|full name|your name|who (is|are) (this|you)|what company|which company|company name|"
                 r"your company|business name|llc|website|web site|look you up|google you|linkedin|who do you work|"
                 r"who are you with|what('?s| is) the name|entity|are you (a )?(real|legit)|proof of funds|pof", re.I)

def get(path):
    for attempt in range(4):
        try:
            return json.load(urllib.request.urlopen(urllib.request.Request(GHL + path, headers=H), timeout=60))
        except urllib.error.HTTPError as e:
            if e.code in (429, 500, 502, 503) and attempt < 3:
                time.sleep(2 ** attempt); continue
            if e.code in (400, 404): return {}
            raise

def when(v):
    if isinstance(v, (int, float)): return datetime.fromtimestamp(v / 1000, tz=timezone.utc)
    return datetime.fromisoformat(str(v).replace("Z", "+00:00"))

START = time.time()
seen = 0
def save():
    os.makedirs("stats", exist_ok=True)
    json.dump({**out, "outcomes": dict(out["outcomes"])}, open("stats/name_asks.json", "w"), indent=1)

out = {"days": DAYS, "checked_back_to": None, "finished": False, "agents_replied": 0, "asked": 0, "kept_talking": 0, "went_quiet": 0, "outcomes": Counter(), "rows": []}
after, done = None, False
while not done:
    q = {"locationId": loc, "limit": 100, "sortBy": "last_message_date", "sort": "desc"}
    if after: q["startAfterDate"] = after
    convs = get("/conversations/search?" + urllib.parse.urlencode(q)).get("conversations", [])
    if not convs: break
    for c in convs:
        if when(c.get("lastMessageDate") or 0) < since: done = True; break
        if time.time() - START > 130 * 60: done = True; break  # leave time to save before the job limit
        seen += 1
        if seen % 200 == 0: out["checked_back_to"] = str(when(c.get("lastMessageDate") or 0))[:16]; save()
        m = get(f"/conversations/{c['id']}/messages?limit=80").get("messages", {})
        ms = sorted([x for x in (m.get("messages", []) if isinstance(m, dict) else m)
                     if x.get("messageType") == "TYPE_SMS" or x.get("type") == 2], key=lambda x: x["dateAdded"])
        if not any(x.get("direction") == "inbound" and when(x["dateAdded"]) >= since for x in ms): continue
        out["agents_replied"] += 1
        i = next((k for k, x in enumerate(ms) if x.get("direction") == "inbound" and ASK.search(x.get("body") or "")), None)
        if i is None: continue
        contact = get(f"/contacts/{c['contactId']}").get("contact", {})
        tags = {t.lower() for t in contact.get("tags") or []}
        if "apify-daily-lead" not in tags: continue
        out["asked"] += 1
        ours = next((x for x in ms[i + 1:] if x.get("direction") == "outbound"), None)
        later_in = [x for x in ms[i + 1:] if x.get("direction") == "inbound" and ours and x["dateAdded"] > ours["dateAdded"]]
        kept = bool(later_in)
        out["kept_talking" if kept else "went_quiet"] += 1
        outcome = next((t for t in ["offer-accepted", "offer-countered", "qualified-lead", "hot-lead", "not-qualified", "warm-lead", "opted-out"] if t in tags), "none")
        out["outcomes"][outcome] += 1
        out["rows"].append({"name": f"{contact.get('firstName') or ''} {contact.get('lastName') or ''}".strip(),
            "city": contact.get("city"), "state": contact.get("state"), "outcome": outcome, "kept_talking": kept,
            "ask": (ms[i].get("body") or "")[:200], "ask_at": ms[i]["dateAdded"][:10], "our_answer": ((ours or {}).get("body") or "")[:250],
            "after": [f"{'US' if x.get('direction') == 'outbound' else 'AGENT'}: {(x.get('body') or '[photo]')[:160]}" for x in ms[i + 1:i + 5]]})
    if done: break
    after = convs[-1].get("lastMessageDate")
    if not after: break
out["finished"] = time.time() - START <= 130 * 60
save()
print(json.dumps({k: v for k, v in out.items() if k != "rows"}, indent=1))
