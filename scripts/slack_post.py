"""Post to #wholesaling-hot-lead as Iris, the one Slack bot (Zack 2026-12-04: "one person doing everything").
Uses SLACK_BOT_TOKEN (chat.postMessage); falls back to the old SLACK_WEBHOOK_URL if the token isn't set.
CLI: python scripts/slack_post.py "text"   or   python scripts/slack_post.py --json payload.json"""
import json, os, sys, urllib.request

CHANNEL = "C0C9A8D6AS2"  # #wholesaling-hot-lead
NAME = os.environ.get("SLACK_BOT_NAME") or "Iris"


def post(payload) -> bool:
    if isinstance(payload, str):
        payload = {"text": payload}
    token = os.environ.get("SLACK_BOT_TOKEN")
    if token:
        for body in ({**payload, "channel": CHANNEL, "username": NAME}, {**payload, "channel": CHANNEL}):
            req = urllib.request.Request("https://slack.com/api/chat.postMessage", data=json.dumps(body).encode(),
                                         headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json; charset=utf-8"})
            out = json.loads(urllib.request.urlopen(req, timeout=30).read())
            if out.get("ok"):
                return True
            print("Slack post failed:", out.get("error"))
            if out.get("error") not in ("missing_scope", "not_allowed", "invalid_arguments"):
                break
    hook = os.environ.get("SLACK_WEBHOOK_URL")
    if hook:
        req = urllib.request.Request(hook, data=json.dumps(payload).encode(), headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=30).read()
        return True
    return False


if __name__ == "__main__":
    if sys.argv[1] == "--json":
        ok = post(json.load(open(sys.argv[2])))
    else:
        ok = post(sys.argv[1])
    sys.exit(0 if ok else 1)
