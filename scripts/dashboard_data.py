"""Builds the numbers-dashboard files in stats/dashboard/ from the repo's stats (no API calls):
daily.csv, weekly.csv, offers.csv, totals.csv."""
import csv, json, os, re
from collections import defaultdict
from datetime import date, timedelta

S = "stats"
OUT = os.path.join(S, "dashboard")
os.makedirs(OUT, exist_ok=True)
num = lambda v: int(float(v)) if str(v or "").strip() not in ("",) else 0

# offers, one per agent + address + amount
offers, seen = [], set()
if os.path.exists(f"{S}/offers_all.json"):
    for a in json.load(open(f"{S}/offers_all.json")):
        for o in a.get("offers", []):
            text = o.get("text") or ""
            m = re.search(r"Offer on:\s*(.+)", text)
            addr = m.group(1).strip() if m else ""
            p = re.search(r"Purchase Price:\s*\$?([\d,.]+)\s*([kK])?", text) or re.search(r"\$?([\d,.]+)\s*([kK])?", o.get("amount") or "")
            amt = 0
            if p:
                amt = float(p.group(1).replace(",", "")) * (1000 if p.group(2) else 1)
                if amt < 1000: amt *= 1000
            key = (a.get("contact_id"), addr.lower(), int(amt))
            if key in seen: continue
            seen.add(key)
            offers.append({"date": o.get("date", ""), "agent": a.get("name", ""), "address": addr, "amount": int(amt)})
offers.sort(key=lambda r: r["date"], reverse=True)
for i, o in enumerate(offers): o["id"] = len(offers) - i
with open(f"{OUT}/offers.csv", "w", newline="") as f:
    w = csv.DictWriter(f, fieldnames=["id", "date", "agent", "address", "amount"]); w.writeheader(); w.writerows(offers)
offers_by_day = defaultdict(int)
for o in offers: offers_by_day[o["date"]] += 1

# daily
day = defaultdict(lambda: defaultdict(int))
for r in csv.DictReader(open(f"{S}/history.csv")):
    d = day[r["date"]]
    d["scraped"] += num(r["scraped"]); d["sent_to_ghl"] += num(r["sent"])
    d["office_only"] += num(r.get("only office numbers")); d["already_texted"] += num(r.get("already texted by pipeline"))
    d["dnd"] += num(r.get("DND in GHL")); d["not_sent"] += num(r.get("text not sent by GHL (skipped or failed)"))
th = json.load(open(f"{S}/text_history.json")) if os.path.exists(f"{S}/text_history.json") else {"days": []}
for r in th["days"]:
    d = day[r["date"]]
    d["new_texts"] = r["new"]; d["follow_ups"] = r["follow_up"]; d["conversation_texts"] = r["conversation"]
    d["total_texts"] = r["total"]; d["replies"] = r["replies"]; d["agents_replied"] = r["agents_replied"]
for k, v in offers_by_day.items(): day[k]["offers"] += v
cols = ["date", "scraped", "sent_to_ghl", "new_texts", "follow_ups", "conversation_texts", "total_texts", "replies",
        "agents_replied", "offers", "office_only", "already_texted", "dnd", "not_sent"]
with open(f"{OUT}/daily.csv", "w", newline="") as f:
    w = csv.writer(f); w.writerow(cols)
    for k in sorted(day):
        if k < "2026-10-16": continue
        w.writerow([k] + [day[k].get(c, 0) for c in cols[1:]])

# weekly, from the Monday tag snapshots (+ the latest totals as the week in progress)
snaps = {}
for r in csv.DictReader(open(f"{S}/scorecard.csv")):
    if date.fromisoformat(r["date"]).weekday() == 0: snaps[r["date"]] = r
if os.path.exists(f"{S}/tag_totals.json"):
    t = json.load(open(f"{S}/tag_totals.json")); snaps[t["date"]] = {k: str(v) for k, v in t.items()}
keys = sorted(snaps)
tags = [("texted", "apify-daily-lead"), ("replied", "agent-replied"), ("warm", "warm-lead"), ("qualified", "qualified-lead"),
        ("not_qualified", "not-qualified"), ("hot", "hot-lead"), ("opted_out", "opted-out")]
with open(f"{OUT}/weekly.csv", "w", newline="") as f:
    dsum = ["scraped", "sent_to_ghl", "total_texts", "follow_ups"]
    monday = lambda k: str(date.fromisoformat(k) - timedelta(days=date.fromisoformat(k).weekday()))
    byweek = defaultdict(lambda: defaultdict(int))
    for k, v in day.items():
        for c in dsum + ["offers"]: byweek[monday(k)][c] += v.get(c, 0)
    w = csv.writer(f); w.writerow(["week_of", "days", "in_progress"] + [n for n, _ in tags] + dsum + ["offers"])
    for a, b in zip(keys, keys[1:]):
        da, db = date.fromisoformat(a), date.fromisoformat(b)
        w.writerow([a, (db - da).days, "yes" if (db - da).days < 7 or db.weekday() != 0 else "no"]
                   + [num(snaps[b][t]) - num(snaps[a][t]) for _, t in tags]
                   + [("" if c in ("total_texts", "follow_ups") and a < th.get("from", "9999") else byweek[a][c]) for c in dsum + ["offers"]])

last = snaps[keys[-1]]
with open(f"{OUT}/totals.csv", "w", newline="") as f:
    w = csv.writer(f)
    w.writerow(["as_of"] + [n for n, _ in tags] + ["offers"])
    w.writerow([keys[-1]] + [num(last[t]) for _, t in tags] + [len(offers)])
print(open(f"{OUT}/weekly.csv").read()); print(open(f"{OUT}/totals.csv").read())

# deal results, all-time, from the latest GHL tag counts
if os.path.exists(f"{S}/tag_totals.json"):
    t = json.load(open(f"{S}/tag_totals.json"))
    with open(f"{OUT}/deals.csv", "w", newline="") as f:
        w = csv.writer(f); w.writerow(["as_of", "offers", "countered", "accepted", "under_contract", "closed"])
        w.writerow([t["date"], len(offers), t.get("offer-countered", 0), t.get("offer-accepted", 0), t.get("under-contract", 0), t.get("deal-closed", 0)])
