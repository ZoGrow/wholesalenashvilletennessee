import { SIGNATURE_PNG_B64 } from "./signature";
const SIGNATURE_URL = "https://nashville-sms-bot.holy-resonance-dc00.workers.dev/signature.png";
// SMS reply bot: GoHighLevel sends a webhook when a lead texts back, this Worker
// reads the SMS thread from GHL, asks Claude for the next reply, and texts it back.
// When the lead is ready for a human (or asks for one), it tags them and goes quiet.
import Anthropic from "@anthropic-ai/sdk";
import { SYSTEM_PROMPT } from "./prompt";

export interface Env {
  ANTHROPIC_API_KEY: string;
  AUTO_OFFERS?: string; // "on": send the opening offer by itself ~1 hour after a qualified card (Zack 2026-11-29)
  BUSY_ROAD_CHECK?: string; // "on" = pass houses on a busy road (off since Zack 2026-12-30)
  RURAL_MIN_STREETS?: string; // "too rural" = fewer named neighborhood streets than this within 400 m (Zack 2026-12-20; default 5)
  OUTBOUND_PAUSED?: string; // "on" = no check-ins or offer follow-ups (Zack 2027-01-01)
  OFF_DAYS?: string; // comma/space separated Central dates (YYYY-MM-DD) with no outbound check-ins or follow-ups
  SLACK_BOT_NAME?: string;
  SLACK_WEBHOOK_URL?: string; // optional: qualified leads are posted to this Slack channel
  APIFY_TOKEN?: string; // Zillow lookups through Apify (exact Zestimate + Zillow link)
  GHL_TOKEN: string;
  GHL_LOCATION_ID: string;
  WEBHOOK_SECRET: string; // must match ?key= on the webhook URL set in GHL
  BOT_GOAL: string; // plain-English goal, set in wrangler.toml
  SENDER_NAME: string; // the first name the bot signs as
  SENDER_EMAIL?: string; // given only when an agent would rather email documents than text them
  ARV_PERCENT: string; // max offer = ARV x this % - repairs - fee
  ASSIGNMENT_FEE: string; // our wholesale fee in dollars
  PROPERTY_TYPES: string; // what we buy
  QUALIFY_PERCENT: string; // qualified = asking at or under this % of Zestimate (off-market)
  LISTED_QUALIFY_PERCENT?: string; // listed on the MLS: seller must take this % of Zestimate or less
  DRY_RUN?: string; // "true" = log the reply instead of texting it
  SLACK_BOT_TOKEN?: string; // Slack app "Offer Bot": reads Zack's replies on lead cards (Zack 2026-10-29)
  SLACK_SIGNING_SECRET?: string;
  SLACK_ZACK_USER?: string;
  PROPERTY_PINGS?: string; // "on" = Slack ping when an agent first says they have a house (off: Zack 2026-11-02) // only this Slack user's "yes" / number sends an offer
}

const GHL = "https://services.leadconnectorhq.com";
const MODEL = "claude-sonnet-5-5"; // Zack 2026-10-20: keep API costs down
const HANDOFF_TAG = "hot-lead"; // bot stops and you take over
const WARM_TAG = "warm-lead"; // has something coming later; bot keeps talking
const OPTED_OUT_TAG = "opted-out"; // asked us to stop: never text again
const BOT_OFF_TAGS = ["hot-lead", "bot-off", "dnd-skipped", OPTED_OUT_TAG]; // bot never replies to these
// Clear opt-outs ("STOP", "remove me", "don't text me", ...). Subtler ones are caught by Claude (optout).
const OPT_OUT =
  /^\s*(stop\w*|stop all|unsubscribe|cancel|end|quit|opt[\s-]?out|remove)\s*[.!]*\s*$|\b(remove me|take me off|unsubscribe|opt(ed)?[\s-]?out|stop (texting|messaging|contacting)|(do not|don'?t) (text|message|contact)|lose (this|my) number|wrong number)\b/i;
const QUALIFIED_TAG = "qualified-lead"; // asking under Zestimate, seller vetted
const NOT_QUALIFIED_TAG = "not-qualified";
const MAX_HISTORY = 40;
const REPLIED_TAG = "agent-replied"; // anyone who has texted back; counted in the weekly scorecard
const REPLY_DELAY_MS = 20_000; // replies go out no sooner than this after their text
// Check-ins: "maybe next month" / "let me see what I can find" gets a tag like follow-up-2026-10-23 (Central date).
// A cron (wrangler.toml) texts everyone whose date has come, if they haven't texted since.
const FOLLOW_UP_PREFIX = "follow-up-";
const CHECKED_IN_TAG = "checked-in"; // got a check-in and hasn't replied yet
const CHECKED_IN_2_TAG = "checked-in-2"; // second unanswered check-in
const CHECKED_IN_3_TAG = "checked-in-3"; // third unanswered check-in
const CHECKED_IN_4_TAG = "checked-in-4"; // fourth unanswered check-in; the fifth is the last
const CHECKINS_PER_RUN = 20; // each check-in uses ~8 Cloudflare subrequests (paid plan allows 1,000 per run)
const LOOKBACK_DAYS = 14; // also catch check-ins a missed or full run left behind

type Sms = { direction: "inbound" | "outbound"; body: string; at: string; media?: string[] };
const MAX_PHOTOS = 6; // newest photos the bot looks at each reply (each costs ~1-2k tokens)

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/signature.png") {
      const bytes = Uint8Array.from(atob(SIGNATURE_PNG_B64), (c) => c.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400" } });
    }
    if (url.pathname === "/slack") return slackEvent(req, env, ctx);
    if (url.pathname === "/slack-poll" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
      try { return new Response(JSON.stringify(await pollSlackOffers(env, Number(url.searchParams.get("hours")) || 3))); } catch (e) { return new Response(`error: ${e}`, { status: 500 }); }
    }
    if (url.pathname === "/map-check" && url.searchParams.get("key") === env.WEBHOOK_SECRET) {
      // Debug the map checks from inside the Worker (Zack 2026-12-21: every card said "couldn't check the map").
      const address = url.searchParams.get("address") || "", out: Record<string, unknown> = { address };
      let pt: any = null;
      try { pt = await housePoint(address, env); out.point = pt; } catch (e) { out.pointError = String(e); }
      if (pt) {
        try { out.streets = await neighborhoodStreets(pt); } catch (e) { out.streetsError = String(e); }
        try { out.road = await busyRoad(address, env, null, pt); } catch (e) { out.roadError = String(e); }
        const raw: any[] = [];
        for (const u of ["https://maps.mail.ru/osm/tools/overpass/api/interpreter", "https://overpass.openstreetmap.fr/api/interpreter", "https://overpass.openstreetmap.ru/api/interpreter", "https://z.overpass-api.de/api/interpreter", "https://lz4.overpass-api.de/api/interpreter"]) {
          try {
            const r = await fetch(u, { method: "POST", headers: { "User-Agent": "wholesale-lead-bot/1.0", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ data: `[out:json];way(around:50,${pt.lat},${pt.lon})["highway"];out tags;` }), signal: AbortSignal.timeout(25000) });
            raw.push({ u, status: r.status, body: (await r.text()).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").slice(0, 600) });
          } catch (e) { raw.push({ u, error: String(e) }); }
        }
        out.raw = raw;
      }
      return new Response(JSON.stringify(out, null, 1), { headers: { "content-type": "application/json" } });
    }
    if (req.method === "GET") return new Response("sms bot ok");
    if (req.method !== "POST" || url.searchParams.get("key") !== env.WEBHOOK_SECRET) {
      return new Response("not found", { status: 404 });
    }
    const payload = (await req.json().catch(() => ({}))) as Record<string, any>;
    const contactId: string | undefined =
      payload.contact_id ?? payload.contactId ?? payload.contact?.id ?? payload.customData?.contact_id;
    if (!contactId) return new Response("no contact id", { status: 400 });
    // Handled before answering GHL: a listing lookup can take longer than background work is
    // allowed to run. If GHL retries meanwhile, the retry sees our reply already sent and skips.
    try {
      await handleReply(contactId, env);
    } catch (e) {
      console.error("reply failed", contactId, e);
      return new Response(`error: ${String(e).slice(0, 1500)}`, { status: 500 });
    }
    return new Response("ok");
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const outbound = event.cron !== SLACK_CRON && event.cron !== SWEEP_CRON; // check-ins and offer follow-ups
    const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
    // Zack 2027-01-01 "stop outreach in general for now": OUTBOUND_PAUSED=on stops check-ins and offer nudges
    // (Iris still answers agents who text in).
    if (outbound && env.OUTBOUND_PAUSED === "on") { console.log("outbound paused"); return; }
    if (outbound && (env.OFF_DAYS || "").includes(today)) { console.log("day off, no outbound texts", today); return; }
    ctx.waitUntil(event.cron === SLACK_CRON ? pollSlackOffers(env).then((r) => console.log("slack poll", JSON.stringify(r))) : event.cron === SWEEP_CRON ? answerMissed(env)
      : event.cron === OFFER_CRON ? runOfferFollowUps(env) : runCheckIns(env));
  },
};

const OUTREACH_TAG = "apify-daily-lead"; // the GHL bot workflow only fires for these contacts
const SWEEP_CRON = "*/3 * * * *"; // must match wrangler.toml
const SLACK_CRON = "* * * * *"; // must match wrangler.toml: checks Zack's Slack replies for offers
const SWEEP_PER_RUN = 3; // replies per sweep (stays within Cloudflare's per-run request limit)
const SWEEP_LOOKUPS = 15; // contact reads per sweep, for conversations GHL returns without tags
const PINGED_TAG = "pinged-property"; // Slack got the "agent has a house" ping
const SEEN_PREFIX = "bot-seen-"; // + the time of the last text the sweep handled
const OFFER_CRON = "5 14-23 * * *"; // must match wrangler.toml
// Zack's offer texts ("Offer on: ... Purchase Price: $46,500"). The bot itself never names a price.
const OFFER_RE = /purchase price|offer on:|\b(my|our) offer\b.{0,40}\$\s?\d|\boffer(ing)? (of |is |at )?\$\s?\d|\$\s?\d[\d,.]*k?\s+(cash )?offer\b/i;
const OFFER_CHECKS_PER_RUN = 12; // handed-off leads checked per hourly run (2 requests each)
const OFFER_NUDGES_PER_RUN = 5;

/** 2026-11-16: the Claude API key died Friday and nobody noticed until Monday. When a reply fails because a
 *  key or the account is broken, tell Zack in Slack, once an hour (only the sweep run in the first 3 minutes). */
async function alertBroken(env: Env, err: string): Promise<void> {
  if (!/authentication_error|invalid x-api-key|credit balance|permission_error|billing/i.test(err)) return;
  if (new Date().getUTCMinutes() >= 3 || !(env.SLACK_BOT_TOKEN || env.SLACK_WEBHOOK_URL)) return;
  const text = `:rotating_light: *SMS bot is down:* Claude API refused the key, so agent replies aren't being answered. ` +
    `Make a new key at console.anthropic.com (check billing), save it as ANTHROPIC_API_KEY in the GitHub repo secrets, and tell Claude to redeploy.\n> ${err.slice(0, 200)}`;
  await postToChannel(env, text).catch(() => {});
}

/** Zack 2026-12-04: one Slack bot (Iris) does everything. Posts to #wholesaling-hot-lead with the bot token;
 *  the old "Wholesale Lead Bot" webhook is only a fallback if the token is missing. */
async function postToChannel(env: Env, text: string): Promise<boolean> {
  if (env.SLACK_BOT_TOKEN) {
    const out = await slack(env, "chat.postMessage", { channel: OFFER_CHANNEL, text, unfurl_links: false });
    if (out.ok) return true;
  }
  if (!env.SLACK_WEBHOOK_URL) return false;
  const res = await fetch(env.SLACK_WEBHOOK_URL, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }) });
  if (!res.ok) console.error("slack webhook failed", res.status, await res.text());
  return res.ok;
}

/** Safety net: answer agents whose text never reached us (GHL webhook missed or failed). */
async function answerMissed(env: Env): Promise<void> {
  const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }));
  if (hour < 8 || hour >= 21) return; // no texts late at night
  // Ask GHL for conversations whose last message is an inbound text. The newest 40 conversations of any
  // kind weren't enough: right after the daily blast, 1,000 outbound texts push every reply out of that
  // window, and replies went unanswered for hours (Tajuania Lawson's off-market house, 2026-10-23).
  const base = `/conversations/search?locationId=${env.GHL_LOCATION_ID}&sortBy=last_message_date&sort=desc&limit=100`;
  let convs: any[] = [];
  try {
    convs = (await ghl(env, `${base}&lastMessageDirection=inbound`)).conversations ?? [];
  } catch (e) {
    console.warn("inbound filter refused, paging instead", e);
  }
  // If GHL ignored or refused the filter, page back through the last day of conversations instead.
  if (!convs.length || convs.some((c) => c.lastMessageDirection !== "inbound")) {
    convs = [];
    let after = "";
    for (let page = 0; page < 6; page++) {
      const batch: any[] = (await ghl(env, base + (after ? `&startAfterDate=${after}` : ""))).conversations ?? [];
      convs.push(...batch);
      const last = batch[batch.length - 1];
      if (batch.length < 100 || !last || Date.now() - Number(last.lastMessageDate) > 96 * 3600_000) break;
      after = String(last.lastMessageDate);
    }
  }
  // Only texts the bot actually worked on count toward the per-run limit, and each one is worked on once:
  // afterwards the sweep tags the contact bot-seen-<time of that text> and skips texts it already tagged.
  // Before (2026-10-23) the newest few (an opted-out "Stop", a hot lead, an "ok" the bot lets go) used up
  // every run's slots and were re-sent to Claude every 3 minutes, so older real replies went unanswered.
  // It used to mark the conversation read instead, but Zack uses unread to see who he hasn't answered
  // (2026-10-26), so the sweep never touches GHL's read status.
  let answered = 0;
  let lookups = 0;
  for (const c of convs) {
    if (answered >= SWEEP_PER_RUN || lookups >= SWEEP_LOOKUPS) break;
    const age = Date.now() - Number(c.lastMessageDate);
    if (c.lastMessageDirection !== "inbound" || !/SMS/i.test(c.lastMessageType ?? "")) continue;
    // Give the live webhook time first. A reply with Zillow and comp lookups can run past GHL's webhook
    // timeout and get cut off (David Lorrison, 2026-10-20), so this sweep is the backstop.
    if (!(age > 4 * 60_000 && age < 96 * 3600_000)) continue; // a late answer beats none; Claude skips "ok"/"thanks"
    if (c.tags && !c.tags.some((t: string) => t.toLowerCase() === OUTREACH_TAG)) continue;
    let tags: string[] = c.tags ?? [];
    if (!c.tags) {
      lookups++;
      try {
        tags = (await ghl(env, `/contacts/${c.contactId}`)).contact?.tags ?? [];
      } catch (e) {
        console.error("sweep couldn't read contact", c.contactId, e);
        continue;
      }
      if (!tags.some((t) => t.toLowerCase() === OUTREACH_TAG)) continue;
    }
    const seen = `${SEEN_PREFIX}${c.lastMessageDate}`;
    if (tags.includes(seen)) continue;
    try {
      console.log("sweep: answering missed text from", c.contactId);
      if (await handleReply(c.contactId, env, true)) answered++;
    } catch (e) {
      // Not tagged as seen, so the next sweep retries it (2026-11-16: during the dead-key outage every
      // failed reply was tagged seen and never retried).
      console.error("sweep reply failed", c.contactId, e);
      await alertBroken(env, String(e));
      answered++; // a failed try still uses up this run's request budget
      if (/too many subrequests/i.test(String(e))) break;
      continue;
    }
    try {
      const old = tags.filter((t) => t.startsWith(SEEN_PREFIX));
      if (old.length) await ghl(env, `/contacts/${c.contactId}/tags`, "DELETE", { tags: old });
      await ghl(env, `/contacts/${c.contactId}/tags`, "POST", { tags: [seen] });
    } catch (e) {
      console.error("couldn't tag contact as seen", c.contactId, e);
    }
  }
}

/** Offer follow-ups. Zack 2026-12-06 (replaces the 2-nudge rule of 2026-10-20): if the agent doesn't answer an
 *  offer, follow up after ~24 hours, then every few days (OFFER_NUDGE_GAP_H) up to OFFER_MAX_NUDGES. If the agent
 *  said they'd talk to the seller / get back on a day (offer-wait-YYYY-MM-DD, set by offerResponseCheck) and then
 *  went quiet, follow up the day after, then on the same cadence. Any other reply, a counter, a yes or a no is
 *  Zack's turn. Each hourly run checks a slice of offered leads in rotation. */
// Zack 2026-12-15 "follow up with my deals more": every 2 days (was 3), up to 10 (was 6), 60 days (was 45),
// and stalled deal talks (agent went quiet after we answered them, counters too) get nudged the same way.
const OFFER_MAX_NUDGES = 10, OFFER_NUDGE_GAP_H = 48, OFFER_FOLLOW_DAYS = 60;
const OFFER_WAIT_PREFIX = "offer-wait-";
// Zack 2026-12-06: only offers sent from now on get the new follow-ups; older ones keep the old rule
// (2 nudges at ~24h and +2 days, within 10 days), since some weren't good fits.
const OFFER_NEW_RULE_FROM = "2026-12-06T22:00";
const OFFER_DONE_TAGS = ["offer-accepted", "offer-declined", "under-contract", "deal-closed"];
async function runOfferFollowUps(env: Env): Promise<void> {
  const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }));
  if (hour < 9 || hour >= 18) return;
  await sendPendingOffers(env).catch((e) => console.error("pending offers failed", e));
  // Everyone with an offer (offer-sent, all pages) plus the newest hand-offs (offers Zack typed in GHL himself).
  const byId = new Map<string, any>();
  for (const [tag, pages] of [[OFFER_TAG, 4], [HANDOFF_TAG, 1]] as const)
    for (let page = 1; page <= pages; page++) {
      const res = await ghl(env, "/contacts/search", "POST", {
        locationId: env.GHL_LOCATION_ID, page, pageLimit: 100,
        filters: [{ field: "tags", operator: "contains", value: tag }],
      });
      for (const c of res.contacts ?? []) byId.set(c.id, c);
      if ((res.contacts ?? []).length < 100) break;
    }
  const all = [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  // Rotate by the hour count (not the hour of day) so every lead gets its turn across days.
  const start = all.length ? (Math.floor(Date.now() / 3600_000) * OFFER_CHECKS_PER_RUN) % all.length : 0;
  const slice = [...all.slice(start), ...all.slice(0, start)].slice(0, OFFER_CHECKS_PER_RUN);
  let sent = 0;
  for (const c of slice) {
    if (sent >= OFFER_NUDGES_PER_RUN) break;
    try {
      if (await offerFollowUp(c, env)) sent++;
    } catch (e) {
      console.error("offer follow-up failed", c.id, e);
    }
  }
  console.log("offer follow-ups sent:", sent, "of", slice.length, "checked");
}

async function offerFollowUp(contact: any, env: Env): Promise<boolean> {
  const tags: string[] = (contact.tags ?? []).map((t: string) => t.toLowerCase());
  if (["bot-off", "dnd-skipped", OPTED_OUT_TAG].some((t) => tags.includes(t)) || contact.dnd ||
      contact.dndSettings?.SMS?.status === "active") return false;
  const thread = await smsThread(contact.id, env);
  let i = thread.length - 1;
  while (i >= 0 && !(thread[i].direction === "outbound" && OFFER_RE.test(thread[i].body))) i--;
  if (i < 0) return false; // no offer yet
  // Offers Zack types in GHL himself get starred too (Zack 2026-10-29: only offers from now on).
  if (!tags.includes(OFFER_TAG) && thread[i].at >= STAR_FROM) {
    await starConversation(contact.id, env);
    await ghl(env, `/contacts/${contact.id}/tags`, "POST", { tags: [OFFER_TAG] });
  }
  if (OFFER_DONE_TAGS.some((t) => tags.includes(t))) return false; // they answered yes/no/counter: Zack's turn
  if (Date.now() - Date.parse(thread[i].at) > OFFER_FOLLOW_DAYS * 86400_000) return false;
  const after = thread.slice(i + 1);
  if (thread[i].at < OFFER_NEW_RULE_FROM) {
    if (after.some((m) => m.direction === "inbound") || after.length >= 2) return false;
    const quiet = Date.now() - Date.parse(thread[thread.length - 1].at);
    if (quiet < (after.length === 0 ? 22 : 48) * 3600_000 || quiet > 10 * 86400_000) return false;
  }
  let lastIn = after.length - 1;
  while (lastIn >= 0 && after[lastIn].direction !== "inbound") lastIn--;
  let waited = false, stalled = false;
  const lastIsTheirs = thread[thread.length - 1].direction === "inbound";
  if (lastIn >= 0 && lastIsTheirs) {
    // They texted last. Only follow up if they promised to get back by a day that has now passed;
    // otherwise it's Zack's turn to answer them.
    const wait = tags.find((t) => t.startsWith(OFFER_WAIT_PREFIX))?.slice(OFFER_WAIT_PREFIX.length);
    if (!wait || centralDate(0) <= wait) return false;
    waited = true;
  } else if (lastIn >= 0) {
    stalled = true; // we answered them (a counter, a question) and they went quiet
  } else if (tags.includes("offer-countered")) return false;
  const since = after.slice(lastIn + 1);
  // When stalled, our own answer to them is the first text "since", so it doesn't count as a nudge.
  const nudges = since.filter((m) => m.direction === "outbound").length - (stalled ? 1 : 0);
  if (nudges >= OFFER_MAX_NUDGES) return false;
  const quietFor = Date.now() - Date.parse(thread[thread.length - 1].at);
  if (quietFor < (nudges === 0 && !stalled ? 20 : OFFER_NUDGE_GAP_H) * 3600_000) return false;
  const first = (contact.firstName || "").trim().split(/\s+/)[0] || "there";
  const name = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  const addr = (thread[i].body.match(/offer on:?\s*([^\n]+)/i)?.[1] || "").replace(/,?\s*[A-Z]{2}\s*\d{5}.*$/, "").trim();
  const on = addr ? ` on ${addr}` : "", it = addr || "the house";
  const lines = [
    waited ? `Hi ${name}, were you able to talk with the seller about my offer${on}? Curious what they thought.`
      : `Hi ${name}, just following up on my offer${on}. Has the seller had a chance to look at it?`,
    `Hi ${name}, checking back on ${addr || "my offer"}. Is the seller open to it, or is there a number that would get it done?`,
    `Hi ${name}, any update from the seller on ${it}? I'm still ready to move on it.`,
    `Hi ${name}, just circling back on ${it}. Is it still available?`,
    `Hi ${name}, still interested in ${it} if the seller is. Happy to work around their timing.`,
    `Hi ${name}, last check on ${it}. If it's not a fit right now, no worries. I'm still a buyer if anything changes.`,
  ];
  const middle = lines.slice(1, -1);
  const text = stalled && nudges === 0 ? `Hi ${name}, following up on ${it}. Any update on your end?`
    : nudges === 0 ? lines[0]
    : nudges >= OFFER_MAX_NUDGES - 1 ? lines[lines.length - 1]
    : middle[(nudges - 1) % middle.length];
  if (env.DRY_RUN === "true") {
    await ghl(env, `/contacts/${contact.id}/notes`, "POST", { body: `SMS bot (test mode, not sent) offer follow-up: ${text}` });
  } else await sendSms(contact.id, text, thread, contact, env);
  return true;
}

/** YYYY-MM-DD in Central time, `days` from now. */
function centralDate(days = 0): string {
  return new Date(Date.now() + days * 86400000).toLocaleDateString("en-CA", { timeZone: "America/Chicago" });
}

async function runCheckIns(env: Env): Promise<void> {
  let sent = 0;
  for (let back = LOOKBACK_DAYS; back >= 0 && sent < CHECKINS_PER_RUN; back--) {
    const tag = FOLLOW_UP_PREFIX + centralDate(-back);
    const res = await ghl(env, "/contacts/search", "POST", {
      locationId: env.GHL_LOCATION_ID, page: 1, pageLimit: CHECKINS_PER_RUN,
      filters: [{ field: "tags", operator: "contains", value: tag }],
    });
    for (const c of res.contacts ?? []) {
      if (sent >= CHECKINS_PER_RUN) break;
      try {
        if (await checkIn(c.id, tag, env)) sent++;
      } catch (e) {
        console.error("check-in failed", c.id, e);
      }
    }
  }
  console.log("check-ins sent:", sent);
}

/** Text a scheduled check-in to one contact. Returns true if a text went out. */
async function checkIn(contactId: string, dueTag: string, env: Env): Promise<boolean> {
  const contact = (await ghl(env, `/contacts/${contactId}`)).contact ?? {};
  const tags: string[] = (contact.tags ?? []).map((t: string) => t.toLowerCase());
  const followUps = tags.filter((t) => t.startsWith(FOLLOW_UP_PREFIX));
  await ghl(env, `/contacts/${contactId}/tags`, "DELETE", { tags: followUps.length ? followUps : [dueTag] });
  if (BOT_OFF_TAGS.some((t) => tags.includes(t)) || contact.dnd || contact.dndSettings?.SMS?.status === "active") return false;
  const thread = await smsThread(contactId, env);
  // If their last text is still unanswered, the reply webhook handles it instead.
  if (!thread.length || thread[thread.length - 1].direction !== "outbound") return false;

  const decision = await nextReply(thread, contact, env, true);
  if (!decision?.reply.trim() || decision.optout || decision.handoff) return false;
  if (env.DRY_RUN === "true") {
    await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `SMS bot (test mode, not sent) check-in: ${decision.reply.trim()}` });
  } else {
    await sendSms(contactId, decision.reply.trim(), thread, contact, env);
  }
  // Zack 2026-11-19: follow-ups on "maybe / soon" agents bring the best leads, so keep at them longer:
  // up to five check-ins in a row if they stay quiet, spaced out more each time (about 4, 7, 10, 14 days),
  // then stop so nobody gets chased forever.
  const level = tags.includes(CHECKED_IN_4_TAG) ? 4 : tags.includes(CHECKED_IN_3_TAG) ? 3 : tags.includes(CHECKED_IN_2_TAG) ? 2 : tags.includes(CHECKED_IN_TAG) ? 1 : 0;
  const minGap = [4, 7, 10, 14, 14][level];
  const days = Math.min(Math.max(decision.follow_up_days || minGap, minGap), 120);
  const levelTags = [CHECKED_IN_TAG, CHECKED_IN_2_TAG, CHECKED_IN_3_TAG, CHECKED_IN_4_TAG];
  const add = [...(level < 4 ? [levelTags[level]] : []), ...(level < 4 ? [FOLLOW_UP_PREFIX + centralDate(days)] : [])];
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: add });
  return true;
}

/** Text them, and if the carrier blocks it as spam (error 30007), rewrite it plainly and try once more. */
async function sendSms(contactId: string, text: string, thread: Sms[], contact: Record<string, any>, env: Env): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    const sent = await ghl(env, "/conversations/messages", "POST", { type: "SMS", contactId, message: text });
    const status = await deliveryStatus(sent.conversationId, sent.messageId, env);
    if (!status || !/30007|carrier/i.test(status.error ?? "")) return;
    console.warn("carrier blocked text to", contactId, ":", text);
    await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `SMS bot: carrier blocked this text as spam (30007): "${text}"` });
    await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: ["carrier-blocked"] });
    if (attempt >= 1) return;
    const redo = await nextReply(thread, contact, env, false, text);
    if (!redo?.reply.trim() || redo.optout) return;
    text = redo.reply.trim();
  }
}

/** Wait for the carrier's verdict on a message we just sent (it lands a few seconds later). */
async function deliveryStatus(conversationId: string, messageId: string, env: Env): Promise<{ status: string; error?: string } | null> {
  if (!conversationId || !messageId) return null;
  for (let i = 0; i < 4; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const data = await ghl(env, `/conversations/${conversationId}/messages?limit=5`);
    const m = (data.messages?.messages ?? data.messages ?? []).find((x: any) => x.id === messageId);
    if (m && m.status !== "pending" && m.status !== "sent" && m.status !== "queued") return { status: m.status, error: m.error };
    if (m?.error) return { status: m.status, error: m.error };
  }
  return null;
}

/** Answer the agent's newest text. outreachOnly: skip anyone not in the outreach (used by the sweep). */
async function handleReply(contactId: string, env: Env, outreachOnly = false): Promise<boolean> {
  const contact = (await ghl(env, `/contacts/${contactId}`)).contact ?? {};
  const tags: string[] = (contact.tags ?? []).map((t: string) => t.toLowerCase());
  if (outreachOnly && !tags.includes(OUTREACH_TAG)) return false;
  // Runs even when the bot is off for them (hot leads): Zack wants offer answers in Slack (2026-11-02).
  await offerResponseCheck(contact, contactId, env).catch((e) => console.error("offer response check failed", contactId, e));
  if (BOT_OFF_TAGS.some((t) => tags.includes(t)) || contact.dnd || contact.dndSettings?.SMS?.status === "active") {
    console.log("skip: bot off for", contactId);
    return false;
  }

  const thread = await smsThread(contactId, env);
  const last = thread[thread.length - 1];
  if (!last || last.direction !== "inbound") {
    console.log("skip: nothing new from", contactId); // already answered (duplicate webhook)
    return false;
  }
  if (OPT_OUT.test(last.body)) {
    await optOut(contactId, env, last.body);
    return true;
  }

  if (!tags.includes(REPLIED_TAG)) await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [REPLIED_TAG] });
  // They texted back: any planned check-in is replaced by whatever this reply decides.
  const stale = tags.filter((t) => t.startsWith(FOLLOW_UP_PREFIX) || t.startsWith(CHECKED_IN_TAG));
  if (stale.length) await ghl(env, `/contacts/${contactId}/tags`, "DELETE", { tags: stale });

  // Zack 2026-12-26 (Hayden, 105 January St Copperas Cove: Zillow's pin sat 11 m from N Main St, "isn't on a
  // busy road"): GHL tag road-ok = Zack checked the map himself. Skip the busy-road check and pick the deal back up.
  const roadOk = tags.includes(ROAD_OK_TAG);
  let decision = await nextReply(thread, contact, env, false, "", roadOk ? ROAD_OK_FIX : "");
  if (!decision) return true;
  applyDealRules(decision, contactId, env);
  // Zack 2026-11-12: "don't ever send leads to Slack without a listing address". No house number and
  // street = no card: the bot asks for the exact address instead and keeps vetting.
  if (decision.deal === "qualified" && !hasStreetAddress(decision.lead?.address)) {
    console.log("qualified without a street address, asking for it", contactId, decision.lead?.address);
    decision = (await nextReply(thread, contact, env, false, "", NO_ADDRESS_FIX)) ?? decision;
    applyDealRules(decision, contactId, env);
    if (decision.deal === "qualified" && !hasStreetAddress(decision.lead?.address)) {
      decision.deal = "unknown";
      decision.handoff = false;
      if (PROMISED_NUMBERS.test(decision.reply || "")) decision.reply = "What's the exact address (house number and street)?";
    }
  }
  // Zack 2026-11-18: every lead gets checked on Zillow for the Zestimate (the bot sometimes sent "unknown"
  // when Zillow had one), and asking over QUALIFY_PERCENT (75%) of the Zestimate is a pass.
  if (decision.deal === "qualified") {
    const zest = await ensureZestimate(decision, contactId, env);
    // Zack 2026-11-19: no Zestimate on Zillow (cards that only had a tax assessed value) = pass. Only the
    // off-market houses that have a Zestimate go to Slack. A lookup that errored isn't a pass: hold and retry later.
    if (zest !== "found") {
      console.log("no Zestimate, not sending the lead", contactId, zest, decision.lead?.address);
      decision.deal = zest === "none" ? "not_qualified" : "unknown";
      decision.handoff = false;
      decision.note = `${zest === "none" ? "No Zestimate on Zillow, Zack only takes houses with one" : "Zillow lookup failed, not sent yet"}. ${decision.note || ""}`;
      if (PROMISED_NUMBERS.test(decision.reply || "")) decision.reply = zest === "none" ? "Got it, thanks for sending it over. I'll pass on this one." : "";
    }
    // Zack 2026-12-02: houses that sit on a busy road (a corner on a highway or main road instead of inside
    // a neighborhood) are leads he doesn't want. Check the map (OpenStreetMap road classes) before any card.
    // One Zillow read for both checks below (year built, and the house's map point for the road check).
    let zhouse: any = null;
    if (decision.deal === "qualified" && decision.lead?.address)
      for (const a of addressVariants(decision.lead.address)) { zhouse = await zillowFetch(a, env).catch(() => null); if (zhouse) break; }
    // Zack 2026-12-03: "DQ any properties before 1950, they are too old to do a deal on". Zillow's year
    // built wins over what the agent or the bot wrote.
    if (decision.deal === "qualified") {
      const year = Number(zhouse?.yearBuilt) || Number(String(decision.lead?.year_built || "").match(/\b(1[6-9]\d\d|20\d\d)\b/)?.[1]) || 0;
      if (year && year < 1950) {
        console.log("built before 1950, passing", contactId, decision.lead?.address, year);
        decision.deal = "not_qualified";
        decision.handoff = false;
        decision.note = `Built in ${year}, Zack passes on houses built before 1950. ${decision.note || ""}`;
        if (PROMISED_NUMBERS.test(decision.reply || "") || /\b(numbers|offer)\b/i.test(decision.reply || ""))
          decision.reply = "Thanks for sending it over. I'm going to pass on this one since it's an older build, but if you have anything off-market built after 1950, I'd love to see it.";
      }
    }
    // Zack 2026-12-19 "avoid deals that are too rural", 12-20: "just needs to have at least some established
    // subdivisions". Fewer than RURAL_MIN_STREETS named neighborhood streets within 400 m = too rural, pass.
    let point: { lat: number; lon: number } | null = null;
    if (decision.deal === "qualified") point = await housePoint(decision.lead?.address || "", env, zhouse).catch((e) => { console.error("housePoint", e); return null; });
    if (decision.deal === "qualified" && point) {
      const streets = await neighborhoodStreets(point).catch((e) => { console.error("neighborhoodStreets", e); return null; });
      const min = Number(env.RURAL_MIN_STREETS || "5");
      if (streets !== null && streets.length < min) {
        console.log("too rural, passing", contactId, decision.lead?.address, streets);
        decision.deal = "not_qualified";
        decision.handoff = false;
        decision.note = `Too rural (only ${streets.length} neighborhood street${streets.length === 1 ? "" : "s"} within a quarter mile, no established subdivision), Zack passes on those. ${decision.note || ""}`;
        if (PROMISED_NUMBERS.test(decision.reply || "") || /\b(numbers|offer)\b/i.test(decision.reply || ""))
          decision.reply = "Thanks for sending it over. I'm going to pass on this one since it's a bit too far out for my buyers, but if you have anything off-market inside an established neighborhood, I'd love to see it.";
      }
    }
    // Zack 2026-12-30: "for roads don't worry about it too much now since it's harder to see" -> busy-road check off
    // unless BUSY_ROAD_CHECK = "on".
    if (decision.deal === "qualified" && !roadOk && env.BUSY_ROAD_CHECK === "on") {
      // Zack 2026-12-19 (main-road leads still got through): when the map can't be read, the card still goes
      // but says so, and the offer is NOT auto-sent, so a busy-road house never gets an offer on its own.
      const lead0: any = decision.lead;
      const road = await (point ? busyRoad(decision.lead?.address || "", env, zhouse, point) : Promise.reject(new Error("no map point")))
        .catch((e) => { console.error("busyRoad", e); if (lead0) lead0.map_unchecked = "1"; return null; });
      if (road) {
        console.log("house sits on a busy road, passing", contactId, decision.lead?.address, road);
        decision.deal = "not_qualified";
        decision.handoff = false;
        decision.note = `On a busy road (${road}), Zack passes on those. ${decision.note || ""}`;
        if (PROMISED_NUMBERS.test(decision.reply || "") || /\b(numbers|offer)\b/i.test(decision.reply || ""))
          decision.reply = "Thanks for sending it over. I'm going to pass on this one since it sits right on a busier road, but if you come across anything off-market tucked inside a neighborhood, I'd love to see it.";
      }
    }
    // Zack 2026-11-30: offers stalled on "no repairs"/"no comps". Fill sqft, close comps and a repair level
    // ourselves before the card goes out, so the calculator can run and the offer can auto-send.
    if (decision.deal === "qualified") await fillDealInputs(decision.lead, contactId, env).catch((e) => console.error("fillDealInputs", e));
    // Zack 2026-12-21: "the house is not livable so we cannot work this deal" (976 Bonita Dr, full gut, max offer
    // under $0). Not livable / full gut = pass, even if the model qualified it.
    if (decision.deal === "qualified" && (/full[_ -]?gut/i.test(decision.lead?.repair_level || "") ||
        /\b(not|un)\s?livable|uninhabitable|condemned|burn(ed|t)[- ]out|fire[- ]gutted|collaps/i.test(`${decision.lead?.condition || ""} ${decision.lead?.occupancy || ""}`))) {
      console.log("not livable, passing", contactId, decision.lead?.address);
      decision.deal = "not_qualified";
      decision.handoff = false;
      decision.note = `Not livable (${(decision.lead?.condition || decision.lead?.repair_level || "").slice(0, 120)}), Zack can't work those. ${decision.note || ""}`;
      if (PROMISED_NUMBERS.test(decision.reply || "") || /\b(numbers|offer)\b/i.test(decision.reply || ""))
        decision.reply = "Thanks for sending it over. I'm going to pass on this one since it's not livable right now, but if you have anything that needs work and someone could still live in, I'd love to see it.";
    }
    const over = decision.deal === "qualified" ? overPercent(decision.lead, env) : "";
    if (over) {
      console.log("asking over the qualify % of Zestimate, passing", contactId, over);
      decision = (await nextReply(thread, contact, env, false, "", OVER_PERCENT_FIX.replace("{{WHY}}", over))) ?? decision;
      applyDealRules(decision, contactId, env);
      if (decision.deal === "qualified") {
        decision.deal = "not_qualified";
        decision.handoff = false;
        if (PROMISED_NUMBERS.test(decision.reply || "")) decision.reply = "Got it, that's a bit more than I can do on this one. If the seller gets flexible on price, let me know.";
      }
      decision.note = `${over}. ${decision.note || ""}`;
    }
  }
  // "I'll run the numbers" is only for leads that go to Zack in Slack (Zack 2026-10-22). If the bot
  // promised numbers on anything else, have it rewrite: keep vetting or pass on the price.
  if (decision.deal !== "qualified" && PROMISED_NUMBERS.test(decision.reply || "")) {
    console.log("promised numbers on a non-qualified lead, rewriting", contactId, decision.reply);
    decision = (await nextReply(thread, contact, env, false, "", NO_PROMISE_FIX.replace("{{REPLY}}", decision.reply).replace("{{LISTED_PERCENT}}", env.LISTED_QUALIFY_PERCENT || "60"))) ?? decision;
    applyDealRules(decision, contactId, env);
    if (decision.deal !== "qualified" && PROMISED_NUMBERS.test(decision.reply || "")) decision.reply = ""; // never send an empty promise
  }
  // Zack 2026-11-30: the bot asked an agent "could she do something in the high $90s?", then the calculator's
  // max came out at $40k. The bot must never put a price or range on the table; only Zack's offers do.
  // Echoing the agent's own number is fine; any other dollar figure gets the reply rewritten.
  const ours = ourPriceNumbers(decision.reply || "", thread);
  if (ours.length) {
    console.log("bot named a price, rewriting", contactId, ours, decision.reply);
    decision = (await nextReply(thread, contact, env, false, "", NO_PRICE_FIX.replace("{{REPLY}}", decision.reply))) ?? decision;
    applyDealRules(decision, contactId, env);
    if (ourPriceNumbers(decision.reply || "", thread).length) decision.reply = "Got it, thanks. What does the seller need to walk away with?";
  }
  if (decision.optout) {
    await optOut(contactId, env, last.body);
    return true;
  }
  // Zack wants replies to land about 20 seconds after their text, like a person typing back.
  const wait = REPLY_DELAY_MS - (Date.now() - Date.parse(last.at));
  if (wait > 0) await new Promise((r) => setTimeout(r, Math.min(wait, REPLY_DELAY_MS)));
  // Writing a reply takes a while; if GHL retried meanwhile and that copy already answered,
  // or the agent texted again (a newer webhook will answer both), don't send this one.
  const now = await smsThread(contactId, env);
  const newest = now[now.length - 1];
  if (!newest || newest.direction !== "inbound" || newest.at !== last.at) {
    console.log("skip: thread moved on while writing the reply for", contactId);
    return true;
  }

  if (decision.reply.trim()) {
    if (env.DRY_RUN === "true") {
      // Test mode: nothing is texted; the reply shows up as a note on the contact in GHL.
      console.log("DRY RUN reply to", contactId, ":", decision.reply);
      await ghl(env, `/contacts/${contactId}/notes`, "POST", {
        body: `SMS bot (test mode, not sent) would reply: ${decision.reply.trim()}`,
      });
    } else await sendSms(contactId, decision.reply.trim(), thread, contact, env);
  }
  const newTags: string[] = [];
  if (decision.handoff) newTags.push(HANDOFF_TAG);
  else if (decision.warm) newTags.push(WARM_TAG);
  if (decision.deal === "qualified") newTags.push(QUALIFIED_TAG);
  if (decision.deal === "not_qualified") newTags.push(NOT_QUALIFIED_TAG);
  if (decision.follow_up_days > 0 && !decision.handoff && decision.deal !== "qualified") {
    newTags.push(FOLLOW_UP_PREFIX + centralDate(Math.min(decision.follow_up_days, 120)));
  }
  if (newTags.length) {
    await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: newTags });
    if (decision.note) {
      const label = decision.handoff ? "SMS bot handoff"
        : decision.deal === "not_qualified" ? "SMS bot, did not qualify" : "SMS bot, possible future deal";
      await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `${label}: ${decision.note}` });
    }
  }
  if (!decision.reply.trim()) console.log("no reply sent to", contactId, "deal", decision.deal, "note", decision.note);
  // Zack 2026-11-02: "why do I have to check in with you, we have good responses". The first time an agent
  // says they have a house for us, ping Slack right away, before it qualifies. Once per contact.
  if (env.PROPERTY_PINGS === "on" && decision.has_property && decision.deal !== "qualified" && decision.deal !== "not_qualified" && !tags.includes(PINGED_TAG)) {
    await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [PINGED_TAG] });
    if (env.SLACK_BOT_TOKEN || env.SLACK_WEBHOOK_URL) {
      const who = [contact.firstName, contact.lastName].filter(Boolean).join(" ") || contact.phone || "An agent";
      const where = [contact.city, contact.state].filter(Boolean).join(", ");
      const ghlUrl = `https://app.gohighlevel.com/v2/location/${env.GHL_LOCATION_ID}/contacts/detail/${contactId}`;
      const text = `👀 *Agent has a house*: ${who}${where ? ` (${where})` : ""}\n> ${last.body.slice(0, 300).replace(/\n/g, " ")}\n` +
        (decision.reply.trim() ? `Bot replied: _${decision.reply.trim().slice(0, 300)}_\n` : "") +
        `Still vetting it. You'll get the full card if it qualifies. <${ghlUrl}|Open in GHL>`;
      await postToChannel(env, text);
    }
  }
  // Only qualified leads go to Slack (Zack 2026-10-20, again 2026-10-22). A handoff about a house that
  // doesn't qualify still gets the card as a GHL note so he can see it there.
  const qualified = decision.deal === "qualified";
  if (qualified || (decision.handoff && decision.lead?.address?.trim())) {
    const card = qualifiedLeadCard(decision.lead, contact, contactId, env, qualified);
    await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: card.replace(/[*_]/g, "") });
    if (qualified) await postToChannel(env, card);
  }
  return true;
}

/** Hard check on Zack's rules, in case the model calls a lead qualified when it isn't. Listed houses
 *  never qualify (Zack 2026-10-25). Off-market price never blocks a lead: Zack offers at the card's max
 *  offer (Zack 2026-10-26: "I need leads so I can make offers"). */
function applyDealRules(decision: Decision, contactId: string, env: Env): void {
  // Zack 2026-10-27 evening: "don't send me stuff that's on market anymore". Listed houses never qualify.
  void env;
  if (decision.deal === "qualified" && isListed(decision.lead)) {
    console.log("listed house can't qualify", contactId, decision.lead?.market_status);
    decision.deal = "not_qualified";
    decision.handoff = false;
    decision.note = `Listed on the MLS, Zack only buys off-market. ${decision.note || ""}`;
  }
}

const NO_ADDRESS_FIX = `You don't have the property's exact street address yet (house number and street name, plus city or ZIP). Zack never gets a lead without one. Don't qualify it and don't say you'll run numbers: ask the agent for the exact address in one short, relaxed line.`;

/** True when the address starts with a house number and a street name ("123 Main St", "4049 Grays Point Rd"). */
function hasStreetAddress(address?: string): boolean {
  return /^\s*\d+[A-Za-z-]*\s+[A-Za-z0-9]/.test(address || "") && !/unknown|not given|tbd/i.test(address || "");
}

const NO_PROMISE_FIX = `Your draft was: "{{REPLY}}". Don't tell the agent you'll run numbers, send a number or get them an offer: that's only said on leads that qualify and go to Zack. Rewrite it. If you still need info (photos, condition, asking price, why they're selling, timeline), ask your next question. If there's a real house with an address and the seller might take less and it is OFF-MARKET (off-market with a price or reason, needs work, or motivated), it qualifies. A house listed on the MLS never qualifies: pass with a short thanks: set deal = "qualified" and say you're running the numbers. Otherwise ask your next question, or if it's junk (wholesaler, multifamily, auction, no property) end with a short thanks and no "send it my way".`;
// "I'll run the numbers", "let me crunch numbers", "I'll get you an offer", "get back to you with a number" ...
const PROMISED_NUMBERS =
  /\b(run(ning)?|crunch(ing)?|work(ing)? up|put together|look(ing)? at) (the |some )?(numbers|comps|an offer|a number|figures)\b|\b(get|send|have) (you |back to you with |over )?(an offer|a number|my number|numbers|an? (cash )?offer)\b|\bget back to you (shortly |soon |today |tomorrow )?with\b/i;

const NO_PRICE_FIX = `Your draft reply was: "{{REPLY}}". It names or suggests a price or range (like "high $90s" or "$85k") that the agent didn't say. Never put a number on the table: only Zack's offers do that, after he runs the numbers, and a number now can be far from his offer. Rewrite it without any price, range or percentage of your own. You can still ask what the seller needs to walk away with, or if they have flexibility.`;

/** Dollar figures in our draft reply that the agent never said (e.g. "high $90s", "$85k"). Empty = fine. */
function ourPriceNumbers(reply: string, thread: Sms[]): string[] {
  const theirs = thread.filter((m) => m.direction === "inbound" || /purchase price|my offer/i.test(m.body)).map((m) => m.body).join(" ").toLowerCase().replace(/,/g, "");
  const val = (n: string, k?: string) => { const x = parseFloat(n) * (k ? 1000 : 1); return x < 1000 ? x * 1000 : x; };
  const said = new Set([...theirs.matchAll(/\$?\s*(\d+(?:\.\d+)?)\s*(k)?\b/g)].map((m) => val(m[1], m[2])).filter((x) => x >= 10000));
  const out: string[] = [];
  const t = reply.toLowerCase().replace(/,/g, "");
  if (/\b(high|mid|low|upper|lower)[- ]?\$?\d0s\b/.test(t)) out.push(t.match(/\b(high|mid|low|upper|lower)[- ]?\$?\d0s\b/)![0]);
  for (const m of t.matchAll(/\$\s*(\d+(?:\.\d+)?)\s*(k)?\b|\b(\d+(?:\.\d+)?)\s*k\b/g)) {
    const x = val(m[1] ?? m[3], m[2] ?? (m[3] ? "k" : undefined));
    if (x >= 10000 && !said.has(x)) out.push(m[0]);
  }
  return out;
}

const OVER_PERCENT_FIX = `{{WHY}}. Zack only wants leads where the seller's asking price is at or under 75% of the Zillow Zestimate, so this one does NOT qualify yet: don't say you'll run numbers and don't hand it off. Never pass on price alone (Zack 2026-12-01): if you don't know the condition yet (what needs work, or photos), ask about the condition now in one short line and set deal = "unknown". Once you know the condition: if you haven't already asked in this thread whether the seller has any flexibility on price, ask that now in one short, relaxed line (don't name a number) and set deal = "unknown". If you already asked and they didn't come down enough, pass with one short friendly line like "Got it, that's a bit more than I can do on this one. If the seller gets flexible, let me know." with deal = "not_qualified" and follow_up_days = 14.`;

/** "Asking $X is N% of the $Z Zestimate (over 75%)" when the seller's price is over QUALIFY_PERCENT of the Zestimate, else "". */
function overPercent(lead: Lead | undefined, env: Env): string {
  const limit = Number(env.QUALIFY_PERCENT || "75");
  if (!lead || limit >= 100 || zestimateMissing(lead.zestimate)) return "";
  const zest = dollars(lead.zestimate);
  const asking = /^\s*unknown/i.test(lead.asking_price || "") ? null : dollars(lead.asking_price);
  if (!zest || !asking) return "";
  const pct = Math.round((asking / zest) * 100);
  return pct > limit ? `Asking ${usd(asking)} is ${pct}% of the ${usd(zest)} Zestimate (over ${limit}%)` : "";
}

/** True when the lead has no real Zillow Zestimate (unknown, lookup error, only a Redfin estimate, blank). */
function zestimateMissing(z?: string): boolean {
  return !dollars(z) || /unknown|error|redfin|no zestimate|not found|n\/a|check the zillow/i.test(z || "");
}

/** Zack 2026-11-18: look the house up on Zillow ourselves before a lead goes to Slack, so a card never says
 *  "unknown" when Zillow has a Zestimate. Tries each address variant twice. */
async function ensureZestimate(decision: Decision, contactId: string, env: Env): Promise<"found" | "none" | "error"> {
  const lead = decision.lead;
  if (!lead?.address) return "error";
  if (!zestimateMissing(lead.zestimate)) return "found";
  let errors = 0, tries = 0;
  for (let round = 0; round < 2; round++) {
    for (const a of addressVariants(lead.address)) {
      tries++;
      const it = await zillowFetch(a, env).catch(() => { errors++; return null; });
      const z = typeof it?.zestimate === "number" ? it.zestimate : Number(it?.zestimate?.amount) || null;
      if (z) {
        lead.zestimate = usd(z);
        const asking = /^\s*unknown/i.test(lead.asking_price || "") ? null : dollars(lead.asking_price);
        if (asking) lead.percent_of_zestimate = `${Math.round((asking / z) * 100)}%`;
        if (it.propertyUrl && !/zillow\.com/i.test(lead.listing_url || "")) lead.listing_url = it.propertyUrl;
        console.log("filled missing Zestimate from Zillow", contactId, lead.address, lead.zestimate);
        return "found";
      }
    }
  }
  console.log("Zillow still has no Zestimate", contactId, lead.address, lead.zestimate, { errors, tries });
  return errors === tries ? "error" : "none";
}

/** Zack 2026-12-02: "look at the map and see if it's on the corner of a busier road and not in a neighborhood".
 *  Finds the house's map point (Zillow, else the US Census geocoder) and asks OpenStreetMap (Overpass) for main roads right at
 *  the house: motorway/trunk/primary/secondary within BUSY_ROAD_METERS of the point. Returns the road's name
 *  when it's on one, "" when it's not, and throws when a lookup fails (the caller then lets the lead through). */
const BUSY_ROAD_METERS = 45;
// 2026-12-21: from the Worker, overpass-api.de answers 521 and the private.coffee/kumi mirrors return "runtime error"
// (so every map check failed and busy-road houses slipped through). overpass.openstreetmap.fr works; it goes first, twice.
const OVERPASS_URLS = ["https://overpass.openstreetmap.fr/api/interpreter", "https://overpass-api.de/api/interpreter",
  "https://overpass.openstreetmap.fr/api/interpreter", "https://overpass.private.coffee/api/interpreter"];
/** Named neighborhood streets (OSM residential/living_street) within 400 m: an established subdivision has many. */
async function neighborhoodStreets(pt: { lat: number; lon: number }): Promise<string[]> {
  const q = `[out:json][timeout:20];way(around:400,${pt.lat},${pt.lon})["highway"~"^(residential|living_street)$"]["name"];out tags;`;
  for (const url of OVERPASS_URLS) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "User-Agent": "wholesale-lead-bot/1.0", "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout(25000) });
      const j: any = r.ok ? await r.json() : null;
      if (j && !/error|timed out/i.test(String(j.remark || ""))) return [...new Set(((j as any).elements ?? []).map((w: any) => String(w.tags?.name || "")).filter(Boolean))] as string[];
    } catch { /* next mirror */ }
  }
  throw new Error("overpass failed");
}

/** The house's spot on the map: Zillow's point (on the house), else the Census geocoder (along the street). */
async function housePoint(address: string, env: Env, zhouse?: any): Promise<{ lat: number; lon: number } | null> {
  if (!address) return null;
  const UA = { "User-Agent": "wholesale-lead-bot/1.0" };
  // Zillow's point sits on the house; the Census geocoder only interpolates along the street (it put
  // 1117 Standish St, Floresville 100+ m from the corner), so it's only the fallback.
  let lat: number | null = zhouse?.latitude != null ? Number(zhouse.latitude) : null, lon: number | null = zhouse?.longitude != null ? Number(zhouse.longitude) : null;
  if (lat == null) for (const a of addressVariants(address)) {
    const it = await zillowFetch(a, env).catch(() => null);
    if (it?.latitude != null && it?.longitude != null) { lat = Number(it.latitude); lon = Number(it.longitude); break; }
  }
  if (lat == null || lon == null) {
    const g: any = await (await fetch(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${new URLSearchParams({ address, benchmark: "Public_AR_Current", format: "json" })}`, { headers: UA })).json();
    const m = g?.result?.addressMatches?.[0];
    if (!m) throw new Error("no geocode");
    lat = m.coordinates.y; lon = m.coordinates.x;
  }
  return { lat: lat!, lon: lon! };
}

/** The street the address is on, for matching map road names ("713 Moseley Rd" -> "moseley"). */
function streetKey(address: string): string {
  const street = (address.split(",")[0] || "").toLowerCase().replace(/^\s*\d+[a-z]?\s+/, "").replace(/\./g, "");
  const words = street.split(/\s+/).filter((w) => !/^(n|s|e|w|ne|nw|se|sw|north|south|east|west|rd|road|st|street|dr|drive|ave|avenue|ln|lane|ct|court|blvd|boulevard|hwy|highway|pkwy|parkway|cir|circle|pl|place|way|ter|terrace|trl|trail|loop|cv|cove)$/.test(w));
  return words.join(" ");
}

async function busyRoad(address: string, env: Env, zhouse?: any, point?: { lat: number; lon: number } | null): Promise<string> {
  if (!address) return "";
  const UA = { "User-Agent": "wholesale-lead-bot/1.0" };
  const pt = point ?? await housePoint(address, env, zhouse);
  if (!pt) throw new Error("no map point");
  const lat = pt.lat, lon = pt.lon;
  // Zack 2026-12-03 (5297 Doc Bailey Rd, Cross Lanes WV, set back 53 m on a county road mapped "tertiary"):
  // a tertiary road counts too when it's the road the house sits on (the nearest road, within 70 m).
  const q = `[out:json][timeout:20];way(around:150,${lat},${lon})["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street)$"];out tags geom;`;
  let data: any = null;
  for (const url of OVERPASS_URLS) { // flaky mirrors: second pass
    try {
      const r = await fetch(url, { method: "POST", headers: { ...UA, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout(25000) });
      if (r.ok) { const j: any = await r.json(); if (!/error|timed out/i.test(String(j?.remark || ""))) { data = j; break; } }
    } catch { /* next mirror */ }
  }
  if (!data) throw new Error("overpass failed");
  const kx = 111320 * Math.cos((lat! * Math.PI) / 180), ky = 110540;
  const dist = (geom: any[]) => {
    let best = 1e9;
    const pts = (geom ?? []).map((g: any) => [(g.lon - lon!) * kx, (g.lat - lat!) * ky]);
    for (let i = 1; i < pts.length; i++) {
      const [x1, y1] = pts[i - 1], [x2, y2] = pts[i], dx = x2 - x1, dy = y2 - y1;
      const t = Math.max(0, Math.min(1, -(x1 * dx + y1 * dy) / (dx * dx + dy * dy || 1)));
      best = Math.min(best, Math.hypot(x1 + t * dx, y1 + t * dy));
    }
    return best;
  };
  const roads = (data.elements ?? []).map((w: any) => ({ w, m: dist(w.geometry), cls: String(w.tags?.highway || "") })).sort((a: any, b: any) => a.m - b.m);
  // Zack 2026-12-19 (713 Moseley Rd = NY 250, 1618 E 42nd St = TX 191 got through): the house's own street
  // counts when it is a main road, even on a deep lot where the house sits far back from it.
  const key = streetKey(address);
  const own = (r: any) => !!key && [r.w.tags?.name, r.w.tags?.ref].some((n: string) => n && streetKey(`1 ${n}`) === key);
  const hit = roads.find((r: any) => /^(motorway|trunk|primary|secondary)$/.test(r.cls) && r.m <= BUSY_ROAD_METERS)
    ?? roads.find((r: any) => /^(motorway|trunk|primary|secondary|tertiary)$/.test(r.cls) && own(r))
    ?? (roads[0]?.cls === "tertiary" && roads[0].m <= 70 ? roads[0] : undefined);
  return hit ? [hit.w.tags?.name, hit.w.tags?.ref].filter(Boolean).join(" / ") || "a main road" : "";
}

/** Zack 2026-11-30: "figure out repairs from what the agent gave you, and pull comps within 0.5 mi".
 *  Fills what the calculator needs when the bot left it blank: sqft (and beds/baths/year) from Zillow,
 *  ARV from Zillow's nearby sales within 0.5 mi that match the size (sqft within 25%), and a repair level read
 *  from the agent's condition notes (medium when it's unclear, the conservative middle). */
async function fillDealInputs(lead: Lead, contactId: string, env: Env): Promise<void> {
  if (!lead?.address) return;
  const blank = (k: keyof Lead) => !(lead[k] || "").trim() || /^unknown/i.test(lead[k] || "");
  const closeComps = /(^|[^\d.])0?\.[0-5]\d*\s*mi\b|same street|next door|same block/i.test(lead.arv_comps || "");
  if (blank("sqft") || blank("arv_value") || !closeComps) {
    let it: any = null;
    for (const a of addressVariants(lead.address)) { it = await zillowFetch(a, env).catch(() => null); if (it) break; }
    if (it) {
      if (blank("sqft") && it.livingArea) lead.sqft = String(it.livingArea);
      if (blank("year_built") && it.yearBuilt) lead.year_built = String(it.yearBuilt);
      if (blank("beds_baths_sqft") && it.bedrooms) lead.beds_baths_sqft = `${it.bedrooms}/${it.bathrooms ?? "?"}/${it.livingArea ?? "?"}`;
      const sqft = Number(String(lead.sqft || "").replace(/[^\d.]/g, "")) || it.livingArea;
      const city = String(it.address?.city ?? it.city ?? "").toLowerCase();
      const r = (x: number) => (x * Math.PI) / 180;
      const miles = (n: any) => it.latitude == null || n.latitude == null ? 99 : 2 * 3958.8 * Math.asin(Math.sqrt(
        Math.sin(r(n.latitude - it.latitude) / 2) ** 2 + Math.cos(r(it.latitude)) * Math.cos(r(n.latitude)) * Math.sin(r(n.longitude - it.longitude) / 2) ** 2));
      const comps = (it.nearbyProperties ?? [])
        .filter((n: any) => /sold/i.test(n.homeStatus ?? "") && n.price > 10000 && n.livingArea)
        .filter((n: any) => !city || !n.address?.city || String(n.address.city).toLowerCase() === city)
        .filter((n: any) => !sqft || Math.abs(n.livingArea - sqft) / sqft <= 0.25)
        .map((n: any) => ({ n, d: miles(n) })).filter((x: any) => x.d <= 0.5)
        .sort((a: any, b: any) => a.d - b.d).slice(0, 4);
      if (comps.length && sqft && !closeComps) {
        const psf = comps.reduce((t: number, x: any) => t + x.n.price / x.n.livingArea, 0) / comps.length;
        lead.arv_value = usd(Math.round(psf * sqft / 500) * 500);
        lead.arv_comps = comps.map(({ n, d }: any) => `${n.address?.street ?? "nearby"}, sold ${usd(n.price)}, ${n.livingArea} sqft, $${Math.round(n.price / n.livingArea)}/sqft, ${d.toFixed(1)} mi`).join("; ");
        console.log("filled comps from Zillow", contactId, lead.address, lead.arv_value, comps.length);
      }
    }
  }
  if (!REPAIR_PSF[(lead.repair_level || "").toLowerCase().replace(/[\s-]+/g, "_")]) {
    const c = `${lead.condition || ""} ${lead.summary || ""}`.toLowerCase();
    lead.repair_level = /gut|teardown|tear down|fire|condemn|collapse|foundation|structural|uninhabitable|no (roof|plumbing|electric)/.test(c) ? "heavy"
      : /good shape|great shape|nice shape|move[- ]in|updated|renovated|turnkey|turn key|new (roof|hvac|furnace)/.test(c) && !/needs|dated|damage|repair/.test(c) ? "light"
      : "medium";
    console.log("repair level from condition notes", contactId, lead.repair_level);
  }
}

/** First dollar amount in a string like "$475,000", "475k", "unknown on Zillow, Redfin Estimate $240k". */
function dollars(s?: string): number | null {
  const m = (s || "").replace(/,/g, "").match(/\$?\s*(\d+(?:\.\d+)?)\s*([km])?\b/i);
  if (!m) return null;
  const n = parseFloat(m[1]) * (m[2]?.toLowerCase() === "m" ? 1e6 : m[2]?.toLowerCase() === "k" ? 1e3 : 1);
  return n >= 10000 ? n : null; // ignore things like "3 beds"
}

/** True when the house is clearly on the MLS (active, pending, coming soon, back on market). */
function isListed(lead: Lead | undefined): boolean {
  const st = lead?.market_status || "";
  return !/off/i.test(st) && /listed|active|mls|pending|coming soon|back on market|for sale/i.test(st);
}

type Lead = Record<(typeof LEAD_FIELDS)[number], string>;
const LEAD_FIELDS = [
  "address", "listing_url", "asking_price", "zestimate", "percent_of_zestimate", "market_status", "condition",
  "beds_baths_sqft", "sqft", "year_built", "occupancy", "motivation", "timeline", "arv_range", "arv_value", "arv_comps",
  "repair_level", "repairs",
  "max_offer", "opening_offer", "call_script", "summary",
] as const;

/** The "New qualified lead" message: posted to Slack and saved as a note on the contact. */
function qualifiedLeadCard(lead: Lead, contact: Record<string, any>, contactId: string, env: Env, qualified = true): string {
  const v = (k: keyof Lead) => (lead?.[k] || "").trim() || "unknown";
  const agent = [contact.firstName && `${contact.firstName} ${contact.lastName ?? ""}`.trim(), contact.companyName, contact.phone]
    .filter(Boolean).join(" · ");
  const link = `https://app.gohighlevel.com/v2/location/${env.GHL_LOCATION_ID}/contacts/detail/${contactId}`;
  // Blank lines between sections so it's easy to scan in Slack.
  return [
    `${qualified ? "🏠 *New qualified lead*" : "🔥 *Agent wants you on this one*"}\n*${v("address")}*${listingLink(lead?.listing_url, lead?.address)}`,
    `💰 *Asking:* ${v("asking_price")}\n📊 *Zestimate:* ${v("zestimate")} (asking is ${v("percent_of_zestimate")})\n📍 *Status:* ${v("market_status")}`,
    `🔧 *Condition:* ${v("condition")}\n🏡 *Property:* ${v("beds_baths_sqft")} · built ${v("year_built")} · ${v("occupancy")}`,
    `🙋 *Seller:* ${v("motivation")}\n⏱️ *Timeline:* ${v("timeline")}`,
    dealReport(lead, env),
    `👤 *Agent:* ${agent || "unknown"}`,
    `${qualified ? "✅ *Why it qualifies:*" : "📝 *What's going on:*"} ${v("summary")}`,
    `<${link}|Open in GHL>`,
    ...(qualified ? [autoOfferLine(lead, env) || "💬 Reply *yes* in this thread to send the opening offer, or reply a number (like 150k) to offer that instead."] : []),
  ].join("\n\n");
}

/** Zack 2026-11-29: send offers without him. Only when the calculator has real inputs: repairs from the
 *  agent's description or photos, ARV from close comps (within 0.5 mi), and the offer comes out above $0.
 *  The offer is the card's opening offer (or the asking price if that's lower). Returns the card line, or "". */
const AUTO_OFFER_DELAY_MIN = 60; // Zack: wait about an hour so it doesn't look rushed
function autoOffer(lead: Lead, env: Env): { price: number; why: string } {
  if ((env.AUTO_OFFERS || "") !== "on") return { price: 0, why: "auto offers off" };
  const num = (s?: string) => { const n = parseFloat((s || "").replace(/[$,\s]/g, "").replace(/k$/i, "000")); return isFinite(n) && n > 0 ? n : null; };
  const zest = dollars(lead?.zestimate), comps = dollars(lead?.arv_value) ?? dollars(lead?.arv_range);
  const sqft = num(lead?.sqft) ?? num((lead?.beds_baths_sqft || "").match(/([\d,]{3,6})\s*(sq|sf)/i)?.[1]);
  const psf = REPAIR_PSF[(lead?.repair_level || "").toLowerCase().replace(/[\s-]+/g, "_")];
  if (!psf || !sqft) return { price: 0, why: "no repair level from the agent's description or photos" };
  // Zack 2026-12-01: auto offers weren't going out because small towns have no Zillow sales within 0.5 mi.
  // With no close comps we use the Zestimate instead of holding the offer. Zack 2026-12-05: with close comps,
  // the comps ARE the ARV, even below the Zestimate (buyers price off comps).
  const c = lead?.arv_comps || "";
  const dists = [...c.matchAll(/(\d*\.?\d+)\s*mi\b/gi)].map((m) => parseFloat(m[1]));
  const close = !!comps && (dists.some((d) => d <= 0.5) || /same street|next door|same block|same subdivision/i.test(c))
    && !/weak|not a good|no (other |good )?comps|much (larger|smaller)|different city/i.test(c);
  if (!close && !zest) return { price: 0, why: "no Zestimate and no close comps" };
  const arv = close ? comps! : zest!, repairs = Math.round(psf * sqft / 500) * 500;
  const pct = Number(env.ARV_PERCENT || "70"), fee = Number(env.ASSIGNMENT_FEE || "10000");
  const buyer = arv * pct / 100 - repairs, max = Math.min((buyer - fee) / (1 + EMD_PERCENT / 100), buyer - fee - EMD_MIN);
  const open = Math.floor(max / 500) * 500 /* Zack 2026-11-29: pitch the max offer first */;
  if (open < 10000) return { price: 0, why: "numbers come out too low (no room in the deal)" };
  const asking = /^\s*unknown/i.test(lead?.asking_price || "") ? null : dollars(lead?.asking_price);
  return { price: asking && asking < open ? asking : open, why: "" };
}
function autoOfferLine(lead: Lead, env: Env): string {
  if ((lead as any)?.map_unchecked) return (env.AUTO_OFFERS || "") === "on" ? "🙋 *Not auto-sending:* couldn't check the map for a busy road. Check the street, then reply *yes* or a number in this thread to send an offer." : "";
  const a = autoOffer(lead, env);
  if (!a.price) return (env.AUTO_OFFERS || "") === "on" ? `🙋 *Not auto-sending:* ${a.why}. Reply *yes* or a number in this thread to send an offer.` : "";
  return `🤖 *Auto-offer:* *${usd(a.price)}* goes to the agent in about an hour. Reply *no* in this thread to stop it, or reply a number to send that instead.`;
}

const REPAIR_PSF: Record<string, number> = { light: 15, medium: 30, heavy: 45, full_gut: 65 }; // same levels as the deal calculator
const EMD_PERCENT = 1; // earnest money deposit, % of our offer price (Zack 2026-10-22)
const EMD_MIN = 1000; // Zack 2026-11-02: EMD is 1% of the price, but never under $1,000
const emd = (price: number) => Math.max(EMD_MIN, Math.round(price * EMD_PERCENT / 100));
const CALCULATOR_URL = "https://claude.ai/artifact/N7qkPw3VY59ugckT9AhMvV";
const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Zack 2026-12-05: 3 of 4 contracts died because buyers offered well under our projection. ARV must come from
 *  the area's sold comps, even when they're below the Zestimate; the Zestimate is only the fallback when there
 *  are no usable comps. Usable = the bot's arv_comps lists real sales (not "none/not pulled/weak"). */
function compsUsable(lead: Lead | undefined): boolean {
  const c = lead?.arv_comps || "";
  if (!dollars(lead?.arv_value) && !dollars(lead?.arv_range)) return false;
  if (!/sold/i.test(c)) return false;
  return !/no (nearby |usable |verified |other |good )?(sold )?comps|not pulled|none found|comps? (not|un)available|weak|not a good|different city|nearby_sold empty/i.test(c);
}

/** Zack's deal calculator, run on what the bot learned (Zack 2026-10-22): ARV = comps (never under
 *  the Zestimate), repairs = level x sqft, buyer pays ARV x 70% - repairs, max offer = buyer - fee - EMD (1% of offer),
 *  open ~10% under max. Falls back to the bot's rough numbers when it doesn't have enough to calculate. */
function dealReport(lead: Lead, env: Env): string {
  const v = (k: keyof Lead) => (lead?.[k] || "").trim() || "unknown";
  const num = (s?: string) => { const n = parseFloat((s || "").replace(/[$,\s]/g, "").replace(/k$/i, "000")); return isFinite(n) && n > 0 ? n : null; };
  const zest = dollars(lead?.zestimate), comps = dollars(lead?.arv_value) ?? dollars(lead?.arv_range);
  const sqft = num(lead?.sqft) ?? num((lead?.beds_baths_sqft || "").match(/([\d,]{3,6})\s*(sq|sf)/i)?.[1]);
  const asking = /^\s*unknown/i.test(lead?.asking_price || "") ? null : dollars(lead?.asking_price); // "unknown (…~$40k repairs)" isn't a price
  const arv = (compsUsable(lead) ? comps : zest) || comps || null;
  const level = (lead?.repair_level || "").toLowerCase().replace(/[\s-]+/g, "_");
  const psf = REPAIR_PSF[level] ?? null;
  const repairs = psf && sqft ? Math.round(psf * sqft / 500) * 500 : dollars(lead?.repairs);
  const script = (o: string) => v("call_script").replace(/\{OFFER\}/g, o);
  if (!arv || repairs == null) {
    return `🧮 *Rough numbers* (not enough to run the calculator)\nARV: ${v("arv_range")}\nRepairs: ${v("repairs")}\nMax offer: ${v("max_offer")}\n\n🤝 *Make the offer*\nOpen at: ${v("opening_offer")}\nWhat to say: ${script(/^\$/.test(v("opening_offer")) ? v("opening_offer") : "[your number]")}`;
  }
  const pct = Number(env.ARV_PERCENT || "70"), fee = Number(env.ASSIGNMENT_FEE || "10000");
  const buyer = arv * pct / 100 - repairs, max = Math.min((buyer - fee) / (1 + EMD_PERCENT / 100), buyer - fee - EMD_MIN), open = Math.floor(max / 500) * 500 /* Zack 2026-11-29: pitch the max offer first */;
  const arvHow = compsUsable(lead) && comps ? `from sold comps${sqft ? `, ~$${Math.round(comps / sqft)}/sqft` : ""}${zest && comps < zest ? `, under the ${usd(zest)} Zestimate` : ""}` : "Zestimate, no usable comps";
  const repHow = psf && sqft ? `${level.replace("_", " ")}, $${psf}/sqft × ${sqft.toLocaleString("en-US")} sqft` : "bot's estimate";
  let verdict = "";
  if (asking) {
    const spread = buyer - asking - emd(asking);
    verdict = asking <= max ? `✅ Asking ${usd(asking)} is under your max. Fee at asking: ${usd(spread)}`
      : spread > 0 ? `⚠️ Asking ${usd(asking)} is ${usd(asking - max)} over your max. Fee at asking only ${usd(spread)}`
      : `❌ Asking ${usd(asking)} is ${usd(asking - max)} over your max. Seller needs to come down to ${usd(max)}`;
  }
  return [
    `🧮 *Deal calculator*`,
    `ARV: ${usd(arv)} (${arvHow})`,
    ...(lead?.arv_comps?.trim() && !/^unknown/i.test(lead.arv_comps) ? [`Comps: ${lead.arv_comps.trim()}`] : []),
    `Repairs: ${usd(repairs)} (${repHow})`,
    `Buyer pays: ${usd(buyer)} (${pct}% of ARV minus repairs)`,
    `Your fee: ${usd(fee)} · EMD ${usd(emd(max))} (${EMD_PERCENT}% of offer, $1,000 minimum)`,
    `*Max offer: ${usd(max)}*`,
    ...(verdict ? [verdict] : []),
    `<${CALCULATOR_URL}|Adjust in the calculator>`,
    ``,
    open > 0 ? `🤝 *Pitch to the agent*\nOpen at: *${usd(open)}*\nWhat to say: ${script(usd(open))}`
      : `🤝 *Pitch to the agent*\nThe numbers come out under $0 at this ARV and repair level, so pick your own number.`,
  ].join("\n");
}

/** Clickable listing link on its own line under the address (Zack 2026-10-20: always Zillow when
 *  possible). With no Zillow URL, links a Zillow search for the address, which opens the home page. */
function listingLink(url?: string, address?: string): string {
  const u = (url || "").trim();
  const ok = /^https?:\/\/[^\s<>|]+$/i.test(u);
  if (ok && /zillow\./i.test(u)) return `\n🔗 <${u}|Click here to view on Zillow>`;
  const a = (address || "").trim();
  const zillow = a && !/^unknown/i.test(a)
    ? `\n🔗 <https://www.zillow.com/homes/${encodeURIComponent(a.replace(/[,#]/g, " ").replace(/\s+/g, "-"))}_rb/|Click here to view on Zillow>`
    : "";
  if (!ok) return zillow;
  const site = /realtor\.com/i.test(u) ? "Realtor.com" : /redfin\./i.test(u) ? "Redfin" : "the listing";
  return zillow + `\n🔗 <${u}|View on ${site}>`;
}

type Decision = {
  reply: string; handoff: boolean; warm: boolean; optout: boolean; deal: string; note: string; lead: Lead;
  follow_up_days: number; has_property?: boolean;
};

/** They asked us to stop: no reply, tag them, and turn on SMS Do Not Disturb so nothing texts them again. */
async function optOut(contactId: string, env: Env, text: string): Promise<void> {
  console.log("opt-out from", contactId);
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [OPTED_OUT_TAG] });
  // GHL sometimes refuses the SMS DND setting (401 "permanent dnd", 2026-10-23); fall back to plain DND,
  // and never let it stop the note. The opted-out tag alone already keeps the bot and check-ins away.
  try {
    await ghl(env, `/contacts/${contactId}`, "PUT", { dndSettings: { SMS: { status: "active", message: "Opted out by text" } } });
  } catch (e) {
    console.warn("SMS DND refused, setting DND", contactId, e);
    await ghl(env, `/contacts/${contactId}`, "PUT", { dnd: true }).catch((e2) => console.error("DND refused", contactId, e2));
  }
  await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `SMS bot: opted out, no more texts. They said: "${text.slice(0, 200)}"` });
}

const REPLY_FORMAT = {
  type: "json_schema" as const,
  schema: {
    type: "object",
    properties: {
      reply: { type: "string", description: "The next text message to send, or empty to send nothing." },
      handoff: { type: "boolean", description: "True when a human should take over now." },
      warm: {
        type: "boolean",
        description: "True when the agent may have a property later (e.g. 'maybe one next month') but nothing is ready yet.",
      },
      optout: {
        type: "boolean",
        description: "True when they ask us to stop texting, remove them, or say it's the wrong number. Then reply must be empty.",
      },
      follow_up_days: {
        type: "integer",
        description: "Days until a check-in text if they don't text first, when they might have something later or need time: 'let me see what I can find' = 4, 'maybe soon' or 'maybe' = 7, 'next week' = 7, 'nothing now, I'll keep you in mind' = 14, 'next month' = 30, 'after the holidays' = until then (max 120). If we're vetting a specific house and are waiting on their answer to our question, 1 (follow up tomorrow). 0 = no check-in (handed off, not interested, opted out, or nothing pending).",
      },
      has_property: {
        type: "boolean",
        description: "True when the agent says they have, or may have, a specific house or seller for us right now (even with no address yet, e.g. 'I have 2, what's your budget?'), and it isn't already clearly listed on the MLS or junk. False for 'nothing now', 'maybe later', listed-only houses, or small talk.",
      },
      deal: {
        type: "string",
        enum: ["qualified", "not_qualified", "unknown"],
        description: "qualified = asking under the qualify % of Zestimate (stricter for listed houses) and we know why they are selling; not_qualified = we know enough and it fails; unknown = still learning.",
      },
      lead: {
        type: "object",
        description: "Fill in when deal is qualified, or when you hand off about a specific property (e.g. they want an offer); short values, e.g. \"$145,000\", \"52%\", \"Off-market\". Otherwise empty strings.",
        properties: Object.fromEntries(LEAD_FIELDS.map((f) => [f, { type: "string" }])),
        required: [...LEAD_FIELDS],
        additionalProperties: false,
      },
      note: {
        type: "string",
        description: "When handoff or warm is true: for warm, one line on what they might have and when; for handoff, one or two lines for the human with the address, listing price, condition and seller's asking price learned so far. Else empty.",
      },
    },
    required: ["reply", "handoff", "warm", "optout", "follow_up_days", "has_property", "deal", "lead", "note"],
    additionalProperties: false,
  },
};

const ROAD_OK_TAG = "road-ok";
const ROAD_OK_FIX = "Zack checked the map himself: this house is NOT on a busy road. If we passed on it earlier because of a busy or main road, own it briefly (we took another look and the location is fine, my mistake), then keep working the deal as normal. Do not mention busy roads otherwise.";

async function nextReply(
  thread: Sms[], contact: Record<string, any>, env: Env, checkIn = false, blocked = "", fix = "",
): Promise<Decision | null> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const transcript = thread
    .map((m) => `${m.direction === "outbound" ? "US" : "AGENT"} (${m.at}): ${m.body}`)
    .join("\n");
  const about = [
    contact.firstName && `First name: ${contact.firstName}`,
    contact.companyName && `Brokerage: ${contact.companyName}`,
    contact.city && `City: ${contact.city}`,
  ]
    .filter(Boolean)
    .join("\n");

  const photos = await threadPhotos(thread);
  const userTurn: Anthropic.Beta.BetaMessageParam = {
    role: "user",
    content: [
      ...(photos.length ? [{ type: "text" as const, text: `Photos the agent texted (newest ${photos.length}, oldest first):` }, ...photos] : []),
      { type: "text" as const, text: `About this agent:\n${about || "(nothing on file)"}\n\nSMS thread so far, oldest first:\n${transcript}\n\n${checkIn ? CHECK_IN_ASK.replace("{{TODAY}}", centralDate()) : "Write our next text."}${blocked ? `\n\nThe carrier just blocked this text as spam: "${blocked}". Say the same thing in different, plain everyday words. Avoid "cash", "buy houses", "as-is", "close fast", "investor", "deal" and anything that sounds like an ad.` : ""}${fix ? `\n\n${fix}` : ""}` },
    ],
  };
  let messages: Anthropic.Beta.BetaMessageParam[] = [userTurn];
  let response: Anthropic.Beta.BetaMessage;
  for (let turn = 0; ; turn++) {
    response = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      // Lets Claude look up a listing the agent sends (Zillow, Realtor.com, Redfin, ...) and nearby sales for ARV.
      tools: [
        ...(env.APIFY_TOKEN ? [ZILLOW_TOOL] : []),
        { type: "web_search_20260209", name: "web_search", max_uses: 4, user_location: { type: "approximate", city: contact.city || "Nashville", region: contact.state || "TN", country: "US" } },
        { type: "web_fetch_20260209", name: "web_fetch", max_uses: 2 },
      ],
      output_config: { effort: "low", format: REPLY_FORMAT },
      // The rulebook is the same on every reply, so cache it (cached input costs ~10%).
      system: [{ type: "text", text: systemPrompt(env), cache_control: { type: "ephemeral" } }],
      messages,
    });
    if (response.stop_reason === "tool_use" && turn < 6) {
      const results: Anthropic.Beta.BetaToolResultBlockParam[] = [];
      for (const b of response.content) {
        if (b.type !== "tool_use" || b.name !== "zillow_lookup") continue;
        const out = await zillowLookup(String((b.input as any)?.address ?? ""), env);
        results.push({ type: "tool_result", tool_use_id: b.id, content: out });
      }
      messages = [...messages, { role: "assistant", content: response.content }, { role: "user", content: results }];
      continue;
    }
    // A long lookup can pause; resend with the partial turn and the server picks up where it left off.
    if (response.stop_reason !== "pause_turn" || turn >= 6) break;
    messages = [...messages, { role: "assistant", content: response.content }];
  }

  if (response.stop_reason === "refusal") {
    console.warn("refused", response.stop_details);
    return { reply: "", handoff: true, warm: false, optout: false, follow_up_days: 0, deal: "unknown", note: "Bot could not answer this one.", lead: {} as Lead };
  }
  // The JSON answer is the last text block; earlier ones can be notes around the web lookups.
  const texts = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text");
  const last = texts[texts.length - 1];
  if (!last) return null;
  return JSON.parse(last.text) as Decision;
}

/** The newest photos the agent texted, as image blocks Claude can look at (Zack 2026-10-22: condition
 *  and repair level come from photos). Downloaded here so a dead or non-image link can't break the reply. */
async function threadPhotos(thread: Sms[]): Promise<Anthropic.Beta.BetaImageBlockParam[]> {
  const urls = thread.filter((m) => m.direction === "inbound").flatMap((m) => m.media ?? []).slice(-MAX_PHOTOS);
  const out: Anthropic.Beta.BetaImageBlockParam[] = [];
  for (const url of urls) {
    try {
      const res = await fetch(url);
      const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
      if (!res.ok || !["image/jpeg", "image/png", "image/gif", "image/webp"].includes(type)) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.length > 4_500_000) continue; // over the API's 5 MB image limit once encoded
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      out.push({ type: "image", source: { type: "base64", media_type: type as "image/jpeg", data: btoa(bin) } });
    } catch (e) {
      console.warn("photo fetch failed", url, e);
    }
  }
  return out;
}

const ZILLOW_TOOL: Anthropic.Beta.BetaToolUnion = {
  name: "zillow_lookup",
  description: "Look up a US home on Zillow by full street address (street, city, state, ZIP if known). Returns Zillow's exact Zestimate, the Zillow page URL, list price and status, beds/baths/sqft, year built, days on Zillow, last sale and tax value. Use it first for every property address. If it isn't found, the agent's city name is often not the one Zillow uses (Newport vs Wilmington DE, Brooklyn Park vs Brooklyn Center MN): web-search the street address to find its ZIP and call this again with street + state + ZIP. Only report the Zestimate as unknown after a ZIP retry fails.",
  input_schema: { type: "object", properties: { address: { type: "string" } }, required: ["address"] },
};

/** Zillow data via Apify (Zillow blocks direct page reads, which is why Zestimates kept coming back unknown). */
/** Other ways to write the address. Agents often give a city name Zillow doesn't use for that street
 *  (Zack 2026-11-05: "Newport, DE" is "Wilmington, DE 19804" on Zillow; "Brooklyn Park" vs "Brooklyn Center"),
 *  and then the lookup missed a Zestimate that was right there on the Zillow page. */
function addressVariants(address: string): string[] {
  const parts = address.split(",").map((x) => x.trim()).filter(Boolean);
  const street = parts[0] ?? address;
  const tail = parts.slice(1).join(" ");
  const state = tail.match(/\b([A-Z]{2})\b/)?.[1] ?? "";
  const zip = tail.match(/\b(\d{5})\b/)?.[1] ?? "";
  const city = parts.length > 2 ? parts[1] : "";
  // Agents often get the street type wrong (Zack 2026-11-12: "2401 Linda Cv" is 2401 Linda Ln on Zillow), so
  // the last tries drop it and let Zillow's search match the street name.
  const SUFFIX = /\s+(cv|cove|ln|lane|dr|drive|ct|court|rd|road|st|street|ave|avenue|cir|circle|pl|place|way|blvd|trl|trail|pkwy|ter|loop|hwy)\.?$/i;
  const bare = street.replace(SUFFIX, "");
  return [...new Set([
    address,
    zip ? `${street}, ${state} ${zip}`.replace(/,\s+(\d)/, ", $1") : "",
    city && state ? `${street}, ${city}, ${state}` : "",
    state ? `${street}, ${state}` : "",
    bare !== street && state ? `${bare}, ${city ? city + ", " : ""}${state}${zip ? " " + zip : ""}` : "",
  ].map((x) => x.trim()).filter((x) => x && x !== ", "))];
}

async function zillowFetch(address: string, env: Env): Promise<any | null> {
  const res = await fetch(`https://api.apify.com/v2/acts/maxcopell~zillow-detail-scraper/run-sync-get-dataset-items?token=${env.APIFY_TOKEN}&timeout=90`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ addresses: [address], propertyStatus: "FOR_SALE" }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const it = ((await res.json()) as any[])[0];
  return !it || it.isValid === false ? null : it;
}

async function zillowLookup(address: string, env: Env): Promise<string> {
  if (!address.trim()) return "No address given.";
  try {
    // Try the address as given, then without the agent's city name; keep the first hit that has a Zestimate.
    let it: any = null, failed = 0, lastErr = "";
    const variants = addressVariants(address);
    for (const a of variants) {
      const hit = await zillowFetch(a, env).catch((e) => { failed++; lastErr = String(e); return null; });
      if (hit && (!it || (it.zestimate == null && hit.zestimate != null))) it = hit;
      if (it?.zestimate != null) break;
    }
    // Every try errored (e.g. Apify refused the token, 2026-11-11/12): say so plainly instead of "not found",
    // so the card doesn't claim Zillow has no Zestimate.
    if (!it && failed === variants.length) {
      console.error("zillow lookup error", address, lastErr);
      return `Zillow lookup ERROR (${lastErr.slice(0, 80)}), not a missing Zestimate. Try zillow_lookup once more; if it still errors, write the Zestimate as "lookup error, check the Zillow link", never "no Zestimate".`;
    }
    if (!it) return "Not found on Zillow under that address or its ZIP; web-search the street to find its ZIP and call zillow_lookup again with street, state and ZIP. Don't report the Zestimate as unknown without trying the ZIP.";
    const money = (v: any) => (typeof v === "number" ? `$${v.toLocaleString("en-US")}` : v?.amount ? `$${Number(v.amount).toLocaleString("en-US")}` : "unknown");
    return JSON.stringify({
      address: it.listingAddress ?? it.addressOrUrlFromInput, zillow_url: it.propertyUrl,
      zestimate: it.zestimate != null ? money(it.zestimate) : "Zillow shows no Zestimate for this home",
      status: it.listingStatus, list_price: money(it.listingPrice), price_change: it.priceChange,
      days_on_zillow: it.daysOnZillow, home_type: it.homeType, beds: it.bedrooms, baths: it.bathrooms,
      sqft: it.livingArea, year_built: it.yearBuilt, last_sold_price: money(it.lastSoldPrice),
      stories: it.resoFacts?.stories ?? it.resoFacts?.levels, style: it.resoFacts?.architecturalStyle,
      construction: it.resoFacts?.constructionMaterials, foundation: it.resoFacts?.foundationDetails, basement: it.resoFacts?.basement,
      lot: it.lotArea ?? it.resoFacts?.lotSize,
      tax_assessed_value: money(it.taxAssessedValue), description: String(it.description ?? "").slice(0, 500),
      nearby_sold: nearbySold(it, money),
    });
  } catch (e) {
    return `Zillow lookup error (${e}); use web search instead.`;
  }
}

/** Sold homes near the subject from the Zillow scrape, closest first, same city only (Zack 2026-10-26: comps
 *  must be nearby, never from another city). Within a mile when there are 3+, otherwise within 2. */
function nearbySold(it: any, money: (v: any) => string): string[] {
  const lat = it.latitude, lng = it.longitude, city = String(it.address?.city ?? it.city ?? "").toLowerCase();
  const miles = (n: any) => {
    if (lat == null || lng == null || n.latitude == null || n.longitude == null) return null;
    const r = (x: number) => (x * Math.PI) / 180, dl = r(n.latitude - lat), dn = r(n.longitude - lng);
    const h = Math.sin(dl / 2) ** 2 + Math.cos(r(lat)) * Math.cos(r(n.latitude)) * Math.sin(dn / 2) ** 2;
    return 2 * 3958.8 * Math.asin(Math.sqrt(h));
  };
  const sold = (it.nearbyProperties ?? [])
    .filter((n: any) => /sold/i.test(n.homeStatus ?? "") && n.price > 10000 && n.livingArea)
    .filter((n: any) => !city || !n.address?.city || String(n.address.city).toLowerCase() === city)
    .map((n: any) => ({ n, d: miles(n) }))
    .sort((a: any, b: any) => (a.d ?? 99) - (b.d ?? 99));
  const radius = sold.filter((x: any) => x.d != null && x.d <= 1).length >= 3 ? 1 : 2;
  return sold.filter((x: any) => x.d == null || x.d <= radius).slice(0, 6).map(({ n, d }: any) =>
    `${n.address?.street ?? "nearby"}${n.address?.zipcode ? ` (${n.address.zipcode})` : ""}: sold ${money(n.price)}, ${n.livingArea} sqft ($${Math.round(n.price / n.livingArea)}/sqft)${d != null ? `, ${d.toFixed(1)} mi away` : ""}`);
}

const CHECK_IN_ASK = `Today is {{TODAY}}. The agent hasn't texted since, and it's time for the check-in you planned. Write one short, casual follow-up that picks up on what they said (for example "Hey Sarah, checking back on that seller who was thinking about selling. Anything firm up?"). Don't repeat earlier wording or re-introduce yourself. Ask about the specific house or seller they mentioned; if they never named one, ask about off-market situations (a house that needs work, an inherited place, a landlord who's done, a seller behind on payments). If a check-in no longer makes sense (they said a firm no, or they're not an agent anymore), return an empty reply. Set follow_up_days to when to check again if they stay quiet (4-14 days, or their own timing).`;

function systemPrompt(env: Env): string {
  return SYSTEM_PROMPT.replaceAll("{{GOAL}}", env.BOT_GOAL)
    .replaceAll("{{NAME}}", env.SENDER_NAME)
    .replaceAll("{{EMAIL}}", env.SENDER_EMAIL || "(no email on file: ask them to text it)")
    .replaceAll("{{ARV_PERCENT}}", env.ARV_PERCENT)
    .replaceAll("{{FEE}}", Number(env.ASSIGNMENT_FEE).toLocaleString("en-US"))
    .replaceAll("{{PROPERTY_TYPES}}", env.PROPERTY_TYPES)
    .replaceAll("{{QUALIFY_PERCENT}}", env.QUALIFY_PERCENT || "100")
    .replaceAll("{{LISTED_PERCENT}}", env.LISTED_QUALIFY_PERCENT || "60");
}

async function smsThread(contactId: string, env: Env): Promise<Sms[]> {
  const search = await ghl(env, `/conversations/search?locationId=${env.GHL_LOCATION_ID}&contactId=${contactId}`);
  const conv = (search.conversations ?? [])[0];
  if (!conv) return [];
  const data = await ghl(env, `/conversations/${conv.id}/messages?limit=${MAX_HISTORY}`);
  const list: any[] = data.messages?.messages ?? data.messages ?? [];
  return list
    .filter((m) => (m.messageType ?? "").includes("SMS") || m.type === 2)
    // Picture/video texts (MMS) have no words; keep them so the bot knows something was sent.
    .filter((m) => (m.body || m.attachments?.length) && m.status !== "failed" && m.status !== "undelivered")
    .map((m) => ({
      direction: m.direction,
      body: [m.body, m.attachments?.length ? `[sent ${m.attachments.length} attachment(s): photos are shown below]` : ""].filter(Boolean).join(" "),
      at: m.dateAdded,
      media: (m.attachments ?? []).map((a: any) => (typeof a === "string" ? a : a?.url)).filter((u: any) => typeof u === "string" && /^https:\/\//.test(u)),
    }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

async function ghl(env: Env, path: string, method = "GET", body?: unknown): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(GHL + path, {
      method,
      headers: {
        Authorization: `Bearer ${env.GHL_TOKEN}`,
        Version: "2021-07-28",
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 3) {
      await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt));
      continue;
    }
    if (!res.ok) throw new Error(`GHL ${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json();
  }
}

// ---- Offers from Slack (Zack 2026-10-29): Zack replies "yes" or a number in a lead card's thread in
// #wholesaling-hot-lead and the bot sends his offer template to the agent by text (and email when we
// have one), with an investor-friendly title company it looks up near the house.
const OFFER_TAG = "offer-sent";
const STAR_FROM = "2026-10-29T05:30"; // offers before this aren't starred
const PENDING_TAG = "offer-pending"; // decided after 8pm CT: the text goes out at 9am
const PENDING_NOTE = "PENDING OFFER TEXT";
const POF_URL = "http://api.leadconnectorhq.com/l/yE-UDeUgJ";

async function slackEvent(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const raw = await req.text();
  if (!env.SLACK_SIGNING_SECRET || !(await slackSigned(req, raw, env.SLACK_SIGNING_SECRET))) {
    return new Response("bad signature", { status: 401 });
  }
  const body = JSON.parse(raw || "{}");
  if (body.type === "url_verification") return new Response(body.challenge ?? "");
  // Offers are picked up by pollSlackOffers (Slack events didn't arrive reliably, 2026-10-29).
  return new Response("ok");
}

async function slackSigned(req: Request, raw: string, secret: string): Promise<boolean> {
  const ts = req.headers.get("x-slack-request-timestamp") || "", sig = req.headers.get("x-slack-signature") || "";
  if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`v0:${ts}:${raw}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return sig === `v0=${hex}`;
}

/** "yes" = 0 (use the card's opening offer); "150k", "$152,500", "152500" = that price; anything else = null. */
function offerPrice(text: string): number | null {
  const t = text.replace(/<[^>]*>/g, "").trim();
  if (/^(yes|yep|yeah|y|send( it)?|go|do it)\b/i.test(t) && !/\d/.test(t)) return 0;
  const m = t.match(/^(?:yes,?\s*)?(?:send|offer|do)?\s*\$?\s*(\d[\d,]*(?:\.\d+)?)\s*(k)?\b/i);
  if (!m || !/^[\s.!,]*((cash|offer|send( it)?|please|pls|on (this|it)|for (this|it))[\s.!,]*)*$/i.test(t.slice(m[0].length))) return null;
  const n = parseFloat(m[1].replace(/,/g, "")) * (m[2] ? 1000 : 1);
  const price = Math.round(n < 1000 ? n * 1000 : n); // "150" means 150k
  return price >= 10000 ? price : null;
}

const OFFER_CHANNEL = "C0C9A8D6AS2"; // #wholesaling-hot-lead
const DONE_MARKS = ["eyes", "white_check_mark", "warning", "fast_forward", "memo", "bookmark"]; // our reactions = already handled

// Zack 2026-12-19: he rates lead quality in the card's thread ("good", "bad - asking too high", 👍/👎) so we can
// tune what Iris sends him. A rating is never an offer. Tags lead-good/lead-bad + a GHL note with his reason.
function leadRating(text: string): { rating: "good" | "bad"; reason: string } | null {
  const t = text.replace(/<[^>]*>/g, "").trim();
  const m = t.match(/^(?:(good|great|solid|bad|trash|junk|terrible)(?:\s+lead)?\b|(👍|👎|:\+1:|:-1:|:thumbsup:|:thumbsdown:))\s*[:,.!\-–]*\s*([\s\S]*)$/i);
  if (!m) return null;
  const w = (m[1] || m[2] || "").toLowerCase();
  const good = ["good", "great", "solid", "👍", ":+1:", ":thumbsup:"].includes(w);
  return { rating: good ? "good" : "bad", reason: (m[3] || "").trim().slice(0, 500) };
}

function ratingHasOffer(r: { reason: string }): boolean {
  return /\d|\b(yes|yep|send|offer|don'?t|do not|hold|wait|stop)\b/i.test(r.reason);
}

async function saveLeadRating(cardText: string, r: { rating: "good" | "bad"; reason: string }, env: Env): Promise<void> {
  const contactId = cardText.match(/contacts\/detail\/([A-Za-z0-9]+)/)?.[1];
  if (!contactId) throw new Error("no GHL contact on this card");
  await ghl(env, `/contacts/${contactId}/tags`, "DELETE", { tags: [r.rating === "good" ? "lead-bad" : "lead-good"] });
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [`lead-${r.rating}`] });
  await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `Lead rating from Zack: ${r.rating.toUpperCase()}${r.reason ? ` (${r.reason})` : ""}` });
}

/** Every minute: Zack's "yes" / number replies on lead cards in the last 3 hours that the bot hasn't marked yet.
 *  Only the newest one per card is sent; older ones get ⏩ so a card never gets two offers from one batch. */
async function pollSlackOffers(env: Env, hours = 3): Promise<Record<string, unknown>> {
  if (!env.SLACK_BOT_TOKEN) return { error: "no SLACK_BOT_TOKEN" };
  const seen: Record<string, unknown> = {};
  const me = (await slackGet(env, "auth.test", {})).user_id;
  // 3 hours, not 1 (2026-11-10): Zack's offers to Deb Long and Brandon Hawkins were missed by the
  // per-minute runs and aged out of a 1-hour window. Handled replies carry our reaction, so a wider
  // window never sends twice.
  const since = Date.now() / 1000 - hours * 3600;
  // Page through every card from the last 30 days. One 200-message page stopped reaching today's cards once
  // the channel passed 200 messages (2026-11-10: Deb Long's and Brandon Hawkins' offers were never seen).
  const cards: any[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const h = await slackGet(env, "conversations.history", { channel: OFFER_CHANNEL, oldest: String(Date.now() / 1000 - 30 * 86400), limit: "200", ...(cursor ? { cursor } : {}) });
    cards.push(...(h.messages ?? []));
    cursor = h.response_metadata?.next_cursor || "";
    if (!h.has_more || !cursor) break;
  }
  if ((env.AUTO_OFFERS || "") === "on") {
    seen.auto = [];
    const now = Date.now() / 1000;
    // Slack hands back 🤖 as ":robot_face:", so match the words only (2026-12-02: two Lawton offers sat unsent).
    const AUTO_RE = /\*Auto-offer:\* \*(\$[\d,]+)\*/, HELD_RE = /\*Not auto-sending:\* no (close )?comps/;
    for (const card of cards.filter((m) => (AUTO_RE.test(m.text || "") || HELD_RE.test(m.text || "")) && Number(m.ts) < now - AUTO_OFFER_DELAY_MIN * 60 && Number(m.ts) > now - 2 * 86400)) {
      try {
        if ((card.reactions ?? []).some((x: any) => DONE_MARKS.includes(x.name) && (x.users ?? []).includes(me))) continue; // already sent or stopped
        if (card.reply_count) {
          // Any reply from Zack takes over: a number/yes goes through the normal path, "no" stops it.
          const rs: any[] = (await slackGet(env, "conversations.replies", { channel: OFFER_CHANNEL, ts: card.ts, limit: "100" })).messages ?? [];
          // A "good" rating doesn't take over (the offer still goes); a "bad" rating or anything else does.
          if (rs.some((r) => r.ts !== card.ts && !r.bot_id && (!env.SLACK_ZACK_USER || r.user === env.SLACK_ZACK_USER) &&
              !(leadRating(r.text || "")?.rating === "good" && !ratingHasOffer(leadRating(r.text || "")!)))) {
            await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: card.ts, name: "memo" });
            continue;
          }
        }
        const price = dollars(card.text.match(AUTO_RE)?.[1] ?? card.text.match(/Open at: \*(\$[\d,]+)\*/)?.[1]) ?? 0;
        if (!price || price < 10000) continue; // no room in the deal: never send
        (seen.auto as string[]).push(card.ts);
        await offerFromSlack(OFFER_CHANNEL, card.ts, card.ts, price, env, {});
      } catch (e) {
        console.error("auto offer failed", card.ts, e);
        await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: card.ts, name: "warning" });
        await slack(env, "chat.postMessage", { channel: OFFER_CHANNEL, thread_ts: card.ts, text: `⚠️ Auto-offer not sent: ${String(e).slice(0, 300)}` });
      }
    }
  }
  seen.cards = cards.length; seen.active = cards.filter((m) => Number(m.latest_reply || 0) > since).length; seen.sent = [];
  for (const card of cards.filter((m) => Number(m.latest_reply || 0) > since)) {
   try { // one bad card must not stop the others
    const replies: any[] = (await slackGet(env, "conversations.replies", { channel: OFFER_CHANNEL, ts: card.ts, oldest: String(since), limit: "100" })).messages ?? [];
    const mine = replies.filter((r) => r.ts !== card.ts && !r.bot_id && (!env.SLACK_ZACK_USER || r.user === env.SLACK_ZACK_USER) &&
      !(r.reactions ?? []).some((x: any) => DONE_MARKS.includes(x.name) && (x.users ?? []).includes(me)));
    // Zack 2026-11-02: read the whole reply, not just the number. Plain "yes"/"90k" goes straight through;
    // anything with more words is read by Claude for instructions (email only, closing days, expiry, extra terms).
    const todo: { r: any; price: number; o: OfferOpts }[] = [];
    for (const r of mine) {
      const t = (r.text || "").replace(/<[^>]*>/g, "").trim();
      const rating = leadRating(t);
      if (rating) {
        try {
          await saveLeadRating(card.text || "", rating, env);
          await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: r.ts, name: "bookmark" });
        } catch (e) {
          console.error("lead rating failed", e);
          await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: r.ts, name: "warning" });
        }
        if (!ratingHasOffer(rating)) continue; // "good, send 90k" still goes on to the offer path
      }
      if (/^(:[a-z_]+:|✅|⚠️|🎉|❌|🔁|📤)/.test(t) || /Sent using\*? Claude/i.test(t)) continue; // status notes, not offers
      const quick = offerPrice(t);
      if (quick !== null) { todo.push({ r, price: quick, o: {} }); continue; }
      if (!/\d|\b(yes|yep|send|offer)\b/i.test(t)) continue; // just chat, not an offer
      let parsed: any;
      try { parsed = await readOfferInstructions(t, card.text || "", env); } catch (e) { console.error("offer parse failed", e); continue; }
      if (!parsed.is_offer) { await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: r.ts, name: "memo" }); continue; }
      if (parsed.unclear) {
        await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: r.ts, name: "warning" });
        await slack(env, "chat.postMessage", { channel: OFFER_CHANNEL, thread_ts: card.ts, text: `⚠️ Not sent yet: ${String(parsed.unclear).slice(0, 300)}` });
        continue;
      }
      const o: OfferOpts = {
        channel: ["email", "text"].includes(parsed.send_via) ? parsed.send_via : "both",
        closingDays: Number(parsed.closing_business_days) || undefined,
        ddDays: Number(parsed.due_diligence_days) || undefined,
        expiryHours: Number(parsed.expires_in_hours) || undefined,
        confirmByText: parsed.confirm_by_text !== false,
        extraStips: Array.isArray(parsed.extra_terms) ? parsed.extra_terms.map(String).filter(Boolean) : [],
        notes: String(parsed.summary || ""),
        noteToAgent: String(parsed.note_to_agent || "").trim(),
      };
      todo.push({ r, price: Number(parsed.price) >= 10000 ? Math.round(Number(parsed.price)) : 0, o });
    }
    if (!todo.length) continue;
    const last = todo[todo.length - 1];
    for (const x of todo.slice(0, -1)) await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: x.r.ts, name: "fast_forward" });
    try {
      (seen.sent as string[]).push(last.r.ts);
      await offerFromSlack(OFFER_CHANNEL, card.ts, last.r.ts, last.price, env, last.o);
    } catch (e) {
      console.error("slack offer failed", e);
      await slack(env, "reactions.add", { channel: OFFER_CHANNEL, timestamp: last.r.ts, name: "warning" });
      await slack(env, "chat.postMessage", { channel: OFFER_CHANNEL, thread_ts: card.ts, text: `⚠️ Offer not sent: ${String(e).slice(0, 300)}` });
      seen.error = String(e);
    }
   } catch (e) {
    console.error("slack poll card failed", card.ts, e);
    seen.cardError = `${card.ts}: ${String(e).slice(0, 200)}`;
   }
  }
  return seen;
}

async function slackGet(env: Env, method: string, params: Record<string, string>): Promise<any> {
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, { headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}` } });
  const out: any = await res.json();
  if (!out.ok) throw new Error(`Slack ${method}: ${out.error}`);
  return out;
}

async function slack(env: Env, method: string, body: Record<string, unknown>): Promise<any> {
  // Zack 2026-12-04: the bot is called Iris. Slack's App Home rename didn't stick, so post under that name
  // (needs the chat:write.customize scope; without it, fall back to a plain post).
  const named = method === "chat.postMessage" && !body.username ? { ...body, username: env.SLACK_BOT_NAME || "Iris" } : body;
  const call = async (b: Record<string, unknown>) => (await (await fetch(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SLACK_BOT_TOKEN}`, "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify(b),
  })).json()) as any;
  let out: any = await call(named);
  if (!out.ok && named !== body && /missing_scope|not_allowed|invalid_arguments/.test(out.error || "")) out = await call(body);
  if (!out.ok) console.error("slack", method, out.error);
  return out;
}

/** Reads Zack's Slack reply on a lead card and pulls out the offer and any instructions that come with it. */
async function readOfferInstructions(reply: string, card: string, env: Env): Promise<any> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const res = await client.messages.create({
    model: MODEL, max_tokens: 400,
    messages: [{ role: "user", content: `Zack (a real estate investor) replied in Slack under a lead card. Decide if he is telling us to send an offer now, and pull out his instructions.

Lead card (for context):
${card.slice(0, 2500)}

Zack's reply:
${reply}

Our default offer: price = the card's "Open at" number, sent by email (if we have one) and text, closing 21 business days, due diligence 5 business days, no expiry. Only change what he asks to change.

Answer with JSON only:
{"is_offer": true/false (false if he is asking a question, commenting, or saying NOT to send yet),
 "price": number in dollars or null to use the card's opening offer ("90k" = 90000),
 "send_via": "both" | "email" | "text",
 "confirm_by_text": true/false (if email only: should we text the agent that the offer is in their inbox? default true),
 "closing_business_days": number or null, "due_diligence_days": number or null, "expires_in_hours": number or null,
 "extra_terms": [extra lines to add to the offer's special stips, written as offer terms, only if he asked],
 "unclear": null, or a one-line question if his instructions can't be followed safely,
 "note_to_agent": "Only if he explains the offer in his reply (comps lower than their ARV or Zillow, repairs, roof, closing costs...): turn his explanation into 1-2 short sentences to the agent, the way Zack would say it texting someone, natural and conversational, not scripted or salesy. Use his facts (you may add a comp or the Zestimate from the card if he points to them); never mention our fee, max offer or percentages. Empty string if he just said yes or a number.",
 "summary": "short list of the changes he asked for, empty if none"}` }],
  });
  const text = res.content.map((b: any) => b.text || "").join("");
  return JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "{}");
}

type OfferOpts = { closingDays?: number; ddDays?: number; expiryHours?: number; channel?: "both" | "email" | "text";
  confirmByText?: boolean; extraStips?: string[]; notes?: string; noteToAgent?: string };

async function offerFromSlack(channel: string, threadTs: string, ts: string, price: number, env: Env, o: OfferOpts = {}): Promise<void> {
  await slack(env, "reactions.add", { channel, timestamp: ts, name: "eyes" });
  const card: string = (await slackGet(env, "conversations.replies", { channel, ts: threadTs, limit: "1" })).messages?.[0]?.text ?? "";
  const contactId = card.match(/contacts\/detail\/([A-Za-z0-9]+)/)?.[1];
  const address = card.match(/lead\*\n\*([^*\n]+)\*/)?.[1]?.trim();
  if (!contactId || !address) throw new Error("couldn't find the lead's address and GHL contact on this card");
  if (!price) price = dollars(card.match(/Open at: \*(\$[\d,]+)\*/)?.[1]) ?? 0;
  if (!price) throw new Error("this card has no opening offer, reply with a number instead");
  const contact = (await ghl(env, `/contacts/${contactId}`)).contact ?? {};
  const email = (contact.email || card.match(/mailto:([^|>\s]+)/)?.[1] || "").trim();
  const title = await findTitleCompany(address, env);
  const first = (contact.firstName || "").trim().split(/\s+/)[0] || "there";
  const name = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase();
  const terms = offerTerms(address, price, title, o);
  const expiry = o.expiryHours ? ` (offer expires in ${o.expiryHours} hours)` : "";
  const intro = o.noteToAgent ? `${o.noteToAgent}\n\n` : "";
  const text = `Hi ${name}, here's my offer${expiry}:\n\n${intro}${terms}\n\nLet me know if you have any questions.\n\nThanks,\nZack Olabi\nZoGrow Media LLC`;

  const done: string[] = [];
  if (o.channel === "email" && !email) throw new Error("you asked for email only, but there's no email for this agent in GHL or on the card");
  if (email && o.channel !== "text") {
    if (!contact.email) await ghl(env, `/contacts/${contactId}`, "PUT", { email });
    try {
      await ghl(env, "/conversations/messages", "POST", {
        type: "Email", contactId, subject: `Offer on ${address}`, emailFrom: `Zack Olabi <${env.SENDER_EMAIL || "zack@zogrowmedia.com"}>`,
        html: text.replace(/\nZack Olabi\nZoGrow Media LLC$/, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>") +
          `<br><br><img src="${SIGNATURE_URL}" alt="Zack Olabi, Acquisitions Partner | ZoGrow, zack@zogrowmedia.com" width="320" style="width:320px;max-width:100%;height:auto;display:block">`,
      });
      done.push(`emailed ${email}`);
    } catch (e) {
      done.push(`email failed (${String(e).slice(0, 120)})`);
    }
  }
  const hour = Number(new Date().toLocaleString("en-US", { timeZone: "America/Chicago", hour: "numeric", hour12: false }));
  const tags: string[] = (contact.tags ?? []).map((t: string) => t.toLowerCase());
  const noText = tags.includes(OPTED_OUT_TAG) || contact.dnd || contact.dndSettings?.SMS?.status === "active";
  const emailed = done.some((d) => d.startsWith("emailed"));
  const smsBody = o.channel === "email"
    ? (o.confirmByText === false ? "" : `Hi ${name}, just emailed my offer on ${address.split(",")[0]} to ${email}: ${usd(price)} cash, as-is${expiry}. Let me know what the sellers think.`)
    : text;
  if (o.channel === "email" && !emailed) throw new Error(`email didn't go out: ${done.join(", ")}`);
  if (!smsBody) { /* email only, no confirmation text */ }
  else if (noText) done.push("no text (opted out / DND)");
  else if (hour < 8 || hour >= 20) {
    await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `${PENDING_NOTE} [${channel} ${threadTs}]\n${smsBody}` });
    await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [PENDING_TAG] });
    done.push("text goes out at 9am CT (it's after hours)");
  } else {
    await ghl(env, "/conversations/messages", "POST", { type: "SMS", contactId, message: smsBody });
    done.push(o.channel === "email" ? `texted ${contact.phone || "the agent"} that it's in their inbox` : `texted ${contact.phone || "the agent"}`);
  }
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [OFFER_TAG, HANDOFF_TAG] });
  await starConversation(contactId, env);
  await ghl(env, `/contacts/${contactId}/notes`, "POST", { body: `Offer ${usd(price)} on ${address} (from Slack). Title: ${title}. ${done.join(", ")}` });
  await slack(env, "reactions.remove", { channel, timestamp: ts, name: "eyes" });
  await slack(env, "reactions.add", { channel, timestamp: ts, name: "white_check_mark" });
  await slack(env, "chat.postMessage", { channel, thread_ts: threadTs,
    text: `✅ Offer ${usd(price)} on ${address} to ${name}: ${done.join(", ")}.\nTitle company: ${title} · EMD ${usd(emd(price))}${o.notes ? `\nFollowed your notes: ${o.notes}` : ""}${o.noteToAgent ? `\nNote to agent: "${o.noteToAgent}"` : ""}` });
}

function offerTerms(address: string, price: number, title: string, o: OfferOpts = {}): string {
  return [
    `Offer on: ${address}`,
    `Purchase Price: ${usd(price)}`,
    `Funding: Cash or Hard Money - No financing contingency`,
    `As-is. No seller repairs`,
    `Buyer pays all closing costs`,
    `Closing date: ${o.closingDays || 21} business days or sooner`,
    `Due diligence: ${o.ddDays || 5} business days`,
    `EMD: ${usd(emd(price))}`,
    `Title company: ${title}`,
    `Email: zack@zogrowmedia.com`,
    `Buyer's name: ZoGrow Media LLC`,
    ``,
    `Special Stips:`,
    `Buyer will not request a price drop unless there is a major issue that would cost more than $10,000 to repair.`,
    `Property to be delivered vacant.`,
    ...(o.extraStips ?? []),
    ``,
    `Proof of funds: ${POF_URL}`,
  ].join("\n");
}

/** Zack 2026-10-29: star every conversation an offer went to, so offers are easy to find in GHL. */
async function starConversation(contactId: string, env: Env): Promise<void> {
  try {
    const q = new URLSearchParams({ locationId: env.GHL_LOCATION_ID, contactId });
    for (const c of (await ghl(env, `/conversations/search?${q}`)).conversations ?? []) {
      await ghl(env, `/conversations/${c.id}`, "PUT", { locationId: env.GHL_LOCATION_ID, starred: true });
    }
  } catch (e) {
    console.error("star failed", contactId, e);
  }
}

/** An investor-friendly title company near the house (Zack: "find the title info for that state"). Name only. */
async function findTitleCompany(address: string, env: Env): Promise<string> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const res = await client.beta.messages.create({
    model: MODEL, max_tokens: 2000,
    tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 3 }],
    messages: [{ role: "user", content: `Find a real, currently operating title company near ${address} that is investor-friendly (handles cash/investor and wholesale or assignment closings). Prefer one in the same city or county. Answer with only the company name and its city, like: Southeast Professional Title (Orlando). No other words.` }],
  });
  const texts = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text");
  const out = (texts[texts.length - 1]?.text || "").trim().split("\n").pop()!.replace(/^[*\s]+|[*\s.]+$/g, "");
  // Only a company name goes in the offer. On 2026-11-10 Brandon Hawkins' offer said "Title company: For a
  // local option, call title companies in Crossville and ask whether they handle assignment..." because the
  // search came back with advice instead of a name.
  const looksLikeName = /\b(title|abstract|escrow|closing|settlement|law|legal|attorneys?)\b/i.test(out) &&
    out.split(/\s+/).length <= 10 && !/\b(call|ask|whether|option|recommend|could|should|you|I|couldn't|unable|not)\b/i.test(out);
  return out && out.length < 120 && looksLikeName ? out : "TBD (buyer's choice of local title company)";
}

/** Morning: send the offer texts Zack approved after 8pm. */
async function sendPendingOffers(env: Env): Promise<void> {
  const res = await ghl(env, "/contacts/search", "POST", {
    locationId: env.GHL_LOCATION_ID, page: 1, pageLimit: 20, filters: [{ field: "tags", operator: "contains", value: PENDING_TAG }],
  });
  for (const c of res.contacts ?? []) {
    const notes: any[] = (await ghl(env, `/contacts/${c.id}/notes`)).notes ?? [];
    const note = notes.find((n) => (n.body || "").startsWith(PENDING_NOTE));
    await ghl(env, `/contacts/${c.id}/tags`, "DELETE", { tags: [PENDING_TAG] });
    if (!note) continue;
    const [head, ...rest] = note.body.split("\n");
    await ghl(env, "/conversations/messages", "POST", { type: "SMS", contactId: c.id, message: rest.join("\n") });
    await ghl(env, `/contacts/${c.id}/notes/${note.id}`, "DELETE");
    const [, channel, threadTs] = head.match(/\[(\S+) (\S+)\]/) ?? [];
    if (channel && env.SLACK_BOT_TOKEN) await slack(env, "chat.postMessage", { channel, thread_ts: threadTs, text: `📤 Morning: offer text sent to ${c.phone || "the agent"}.` });
  }
}

// ---- Offer answers to Slack (Zack 2026-11-02): when an agent answers an offer by text, post "accepted",
// "declined" or "countered" on that lead's Slack card. "Thinking about it" and no answer post nothing.
const OFFER_SEEN_PREFIX = "offer-seen-"; // + time of the agent text already classified

async function offerResponseCheck(contact: any, contactId: string, env: Env): Promise<void> {
  const tags: string[] = (contact.tags ?? []).map((t: string) => t.toLowerCase());
  if (!env.SLACK_BOT_TOKEN || ![OFFER_TAG, HANDOFF_TAG, QUALIFIED_TAG].some((t) => tags.includes(t))) return;
  const thread = await smsThread(contactId, env);
  let i = thread.length - 1;
  while (i >= 0 && !(thread[i].direction === "outbound" && OFFER_RE.test(thread[i].body))) i--;
  const last = thread[thread.length - 1];
  if (i < 0 || !last || last.direction !== "inbound") return;
  const seen = `${OFFER_SEEN_PREFIX}${Date.parse(last.at)}`;
  if (tags.includes(seen)) return;
  const old = tags.filter((t) => t.startsWith(OFFER_SEEN_PREFIX));
  if (old.length) await ghl(env, `/contacts/${contactId}/tags`, "DELETE", { tags: old });
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [seen] });

  const after = thread.slice(i + 1).map((m) => `${m.direction === "outbound" ? "US" : "AGENT"}: ${m.body || "[photo]"}`).join("\n");
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const res = await client.messages.create({
    model: MODEL, max_tokens: 300,
    messages: [{ role: "user", content: `We texted a real estate agent this offer:\n${thread[i].body}\n\nWhat came after, oldest first:\n${after}\n\nBased on the agent's newest text, did the seller accept the offer, decline it, or counter with a different price? A "no", "too low", "seller won't do that", "not interested" or any pushback without a real counter price is "declined" (Zack 2026-12-15). Only an actual price or terms from the seller is "countered". Anything else (thinking about it, will present it, questions, no clear answer) is "other". Today is ${centralDate(0)} (${new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago", weekday: "long" })}). If the status is "other" and the agent said they'll present it, talk to the seller, or get back to us, set "check_back" to the date they said (YYYY-MM-DD; "tomorrow", "Monday" etc. resolved from today); if they gave no day, use 2 business days from today. Otherwise "check_back" is empty. Reply with only JSON like {"status":"accepted|declined|countered|other","counter":"$X or empty","check_back":"YYYY-MM-DD or empty","summary":"one short sentence"}` }],
  });
  const text = res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const out = JSON.parse(text.match(/\{[\s\S]*\}/)?.[0] ?? "{}");
  // Zack 2026-12-06: remember when they said they'd get back, so offerFollowUp nudges the day after.
  const waits = tags.filter((t) => t.startsWith(OFFER_WAIT_PREFIX));
  const checkBack = /^\d{4}-\d{2}-\d{2}$/.test(out.check_back || "") ? out.check_back : "";
  if (waits.length && !waits.includes(OFFER_WAIT_PREFIX + checkBack)) await ghl(env, `/contacts/${contactId}/tags`, "DELETE", { tags: waits });
  if (checkBack && !waits.includes(OFFER_WAIT_PREFIX + checkBack)) await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [OFFER_WAIT_PREFIX + checkBack] });
  // Zack 2026-12-15: a "counter" with no real number isn't a counter; treat it as declined (no follow-ups).
  if (out.status === "countered" && !/\d/.test(out.counter || "")) out.status = "declined";
  if (!["accepted", "declined", "countered"].includes(out.status)) return;

  const address = (thread[i].body.match(/offer on:?\s*([^\n]+)/i)?.[1] || "").trim();
  const price = thread[i].body.match(/purchase price:?\s*(\$[\d,]+)/i)?.[1] || "";
  const name = [contact.firstName, contact.lastName].filter(Boolean).join(" ") || "The agent";
  const head = out.status === "accepted" ? "🎉 *Offer accepted!*" : out.status === "declined" ? "❌ *Offer declined*" : `🔁 *Counteroffer${out.counter ? `: ${out.counter}` : ""}*`;
  const link = `https://app.gohighlevel.com/v2/location/${env.GHL_LOCATION_ID}/contacts/detail/${contactId}`;
  const msg = `${head}\n${name}${address ? ` on ${address}` : ""}${price ? ` (we offered ${price})` : ""}\n> ${last.body.slice(0, 500)}\n${out.summary || ""}\n<${link}|Open in GHL>`;
  const cards: any[] = (await slackGet(env, "conversations.history", { channel: OFFER_CHANNEL, oldest: String(Date.now() / 1000 - 90 * 86400), limit: "500" })).messages ?? [];
  const card = cards.find((m) => (m.text || "").includes(`contacts/detail/${contactId}`) && /lead\*/.test(m.text || ""));
  await slack(env, "chat.postMessage", card ? { channel: OFFER_CHANNEL, thread_ts: card.ts, reply_broadcast: true, text: msg } : { channel: OFFER_CHANNEL, text: msg });
  await ghl(env, `/contacts/${contactId}/tags`, "POST", { tags: [`offer-${out.status}`] });
}
