/**
 * The moderator's page: where someone from the team looks at travellers' photos before anyone else can.
 *
 *   GET  /moderate                          the page itself (works on a computer or a phone)
 *   POST /moderate/sign-in                  { password }  ->  { token }, good for 8 hours
 *   GET  /moderate/queue                    waiting, reported and live photos, and blocked people
 *   POST /moderate/photos/:id               { action: "approve" } or { action: "reject", reason }
 *   POST /moderate/photos/:id/block         stops that person adding photos and takes all of theirs down
 *   POST /moderate/unblock                  { code }
 *
 * The password is MODERATOR_PASSWORD (at least 12 characters), set only on the host. Changing it signs every
 * moderator out. Turning a photo down deletes the picture.
 */
const crypto = require("node:crypto");
const express = require("express");
const jwt = require("jsonwebtoken");
const db = require("../db");
const { JWT_SECRET } = require("../auth-config");
const { emptyTrash } = require("../lib/photoStore");
const { TURNED_DOWN, moderatorPassword, photosOn, hmac, sameText, uploaderCode, viewKey, fileUrl } = require("../lib/photos");

const router = express.Router();

const MAX_WRONG_PER_ADDRESS = 5; // in 15 minutes
const MAX_WRONG_IN_ALL = 100; // in an hour
const OFF = "Traveller photos are switched off on this server.";

// Signed with a key that depends on the password, so a sign-in stops working when the password changes. It is not
// the key app sign-ins use, so neither kind of sign-in can stand in for the other.
const signingKey = () => crypto.createHmac("sha256", JWT_SECRET).update(`moderator:${moderatorPassword()}`).digest("hex");

let wrong = []; // { at, from }
router.post("/sign-in", (req, res) => {
  if (!photosOn()) return res.status(503).json({ error: OFF });
  const now = Date.now();
  wrong = wrong.filter((w) => now - w.at < 60 * 60 * 1000);
  const fromHere = wrong.filter((w) => w.from === req.ip && now - w.at < 15 * 60 * 1000).length;
  if (fromHere >= MAX_WRONG_PER_ADDRESS || wrong.length >= MAX_WRONG_IN_ALL) return res.status(429).json({ error: "Too many wrong passwords. Please wait a while and try again." });
  if (typeof req.body?.password !== "string" || !sameText(req.body.password, moderatorPassword())) {
    wrong.push({ at: now, from: req.ip });
    console.warn("[photos] a wrong moderator password was entered");
    return res.status(401).json({ error: "That password isn't right." });
  }
  res.json({ token: jwt.sign({ role: "moderator" }, signingKey(), { algorithm: "HS256", expiresIn: "8h" }) });
});

function moderator(req, res, next) {
  if (!photosOn()) return res.status(503).json({ error: OFF });
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  try {
    if (jwt.verify(token, signingKey(), { algorithms: ["HS256"] }).role !== "moderator") throw new Error("not a moderator");
  } catch {
    return res.status(401).json({ error: "Please sign in again." });
  }
  res.set("Cache-Control", "no-store");
  next();
}

const SELECT = `
  SELECT p.id, p.user_id, p.destination_id, p.created_at, u.first_name, u.last_name, u.name,
    (SELECT COUNT(*) FROM place_photos x WHERE x.user_id = p.user_id AND x.status = 'approved') AS approved,
    (SELECT COUNT(*) FROM place_photos x WHERE x.user_id = p.user_id AND x.status = 'rejected') AS refused
  FROM place_photos p JOIN users u ON u.id = p.user_id`;
const REPORTED = "EXISTS (SELECT 1 FROM photo_reports r WHERE r.photo_id = p.id)";
const lists = {
  waiting: db.prepare(`${SELECT} WHERE p.status = 'pending' ORDER BY p.created_at, p.id LIMIT 60`),
  reported: db.prepare(`${SELECT} WHERE p.status = 'approved' AND ${REPORTED} ORDER BY p.reviewed_at, p.id LIMIT 60`),
  live: db.prepare(`${SELECT} WHERE p.status = 'approved' AND NOT ${REPORTED} ORDER BY p.reviewed_at DESC, p.id LIMIT 60`),
};
const reportsOn = db.prepare("SELECT about, reason, COUNT(*) AS n FROM photo_reports WHERE photo_id = ? GROUP BY about, reason ORDER BY n DESC");
const blockedPeople = db.prepare("SELECT b.user_id, b.created_at, u.first_name, u.last_name, u.name FROM photo_blocked_uploaders b JOIN users u ON u.id = b.user_id ORDER BY b.created_at DESC");

const placeName = (id) => id.split("-").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
const fullName = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || (u.name && !u.name.includes("@") ? u.name : "No name given");
const shape = (p) => ({
  id: p.id,
  place: placeName(p.destination_id),
  url: fileUrl(p.id, viewKey(p.id)),
  by: fullName(p),
  sent: p.created_at.slice(0, 10),
  approved: p.approved,
  refused: p.refused,
  reports: reportsOn.all(p.id),
});

router.get("/queue", moderator, (_req, res) => {
  const reasons = Object.entries(TURNED_DOWN).filter(([, r]) => r.label).map(([code, r]) => ({ code, label: r.label }));
  const blocked = blockedPeople.all().map((p) => ({ code: uploaderCode(p.user_id), name: fullName(p), since: p.created_at.slice(0, 10) }));
  res.json({ waiting: lists.waiting.all().map(shape), reported: lists.reported.all().map(shape), live: lists.live.all().map(shape), blocked, reasons });
});

const clearReports = db.prepare("DELETE FROM photo_reports WHERE photo_id = ?");
const toTrash = db.prepare("INSERT OR IGNORE INTO photo_trash (id) VALUES (?)");
const approve = db.transaction((id) => {
  const changed = db.prepare("UPDATE place_photos SET status = 'approved', reason = NULL, reviewed_at = datetime('now') WHERE id = ? AND status != 'rejected'").run(id).changes;
  if (changed) clearReports.run(id);
  return changed;
});
const turnDown = db.transaction((id, reason) => {
  const changed = db.prepare("UPDATE place_photos SET status = 'rejected', reason = ?, reviewed_at = datetime('now') WHERE id = ? AND status != 'rejected'").run(reason, id).changes;
  if (changed) {
    clearReports.run(id);
    toTrash.run(id);
  }
  return changed;
});
const block = db.transaction((userId) => {
  db.prepare("INSERT OR IGNORE INTO photo_blocked_uploaders (user_id) VALUES (?)").run(userId);
  for (const { id } of db.prepare("SELECT id FROM place_photos WHERE user_id = ? AND status != 'rejected'").all(userId)) turnDown(id, "blocked");
});
const ownerOf = db.prepare("SELECT user_id FROM place_photos WHERE id = ?");
const GONE = "That photo has already been removed. Press Refresh.";

router.post("/photos/:id", moderator, (req, res) => {
  const { action, reason } = req.body || {};
  if (action === "approve") {
    if (!approve(req.params.id)) return res.status(404).json({ error: GONE });
  } else if (action === "reject") {
    if (!Object.hasOwn(TURNED_DOWN, reason) || !TURNED_DOWN[reason].label) return res.status(400).json({ error: "Choose a reason." });
    if (!turnDown(req.params.id, reason)) return res.status(404).json({ error: GONE });
    void emptyTrash();
  } else {
    return res.status(400).json({ error: "Nothing to do." });
  }
  console.log(`[photos] a moderator chose: ${action}${action === "reject" ? ` (${reason})` : ""}`);
  res.json({ ok: true });
});

router.post("/photos/:id/block", moderator, (req, res) => {
  const owner = ownerOf.get(req.params.id);
  if (!owner) return res.status(404).json({ error: GONE });
  block(owner.user_id);
  void emptyTrash();
  console.log("[photos] a moderator blocked an uploader");
  res.json({ ok: true });
});

router.post("/unblock", moderator, (req, res) => {
  const person = blockedPeople.all().find((p) => uploaderCode(p.user_id) === req.body?.code);
  if (!person) return res.status(404).json({ error: "That person is not blocked." });
  db.prepare("DELETE FROM photo_blocked_uploaders WHERE user_id = ?").run(person.user_id);
  res.json({ ok: true });
});

const CSS = `
:root{--bg:#fbf9f6;--card:#fff;--ink:#1c1917;--muted:#57534e;--line:#e7e2db;--brand:#333c81;--on-brand:#fff;--good:#166534;--bad:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#14110f;--card:#1f1b18;--ink:#f5f1ec;--muted:#b8b0a6;--line:#38322d;--brand:#a9b1f5;--on-brand:#14110f;--good:#86efac;--bad:#fca5a5}}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
main{max-width:900px;margin:0 auto;padding:20px 16px 64px}
h1{font-size:22px;margin:0 0 4px}h2{font-size:18px;margin:28px 0 10px}
.muted{color:var(--muted);font-size:14px;margin:0}
form{margin-top:20px}
input{font:inherit;width:100%;max-width:340px;min-height:48px;padding:0 14px;border:1px solid var(--line);border-radius:12px;background:var(--card);color:var(--ink);display:block;margin:8px 0}
button{font:inherit;font-weight:600;min-height:44px;padding:0 16px;border-radius:12px;border:1px solid var(--line);background:var(--card);color:var(--ink);cursor:pointer}
button.main{background:var(--brand);border-color:var(--brand);color:var(--on-brand)}
button.bad{color:var(--bad)}
button:disabled{opacity:.5}
.top{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px}
.rules{border:1px solid var(--line);background:var(--card);border-radius:14px;padding:12px 16px;margin-top:16px;font-size:14px}
.rules ul{margin:6px 0 0;padding-left:18px}
.rules p{margin:8px 0 0}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:14px}
.card{background:var(--card);border:1px solid var(--line);border-radius:16px;overflow:hidden;display:flex;flex-direction:column}
.card img{width:100%;height:230px;object-fit:contain;background:#000;display:block}
.body{padding:12px 14px 14px;display:flex;flex-direction:column;gap:8px}
.place{font-weight:700}
.flag{color:var(--bad);font-size:14px;font-weight:600;margin:0}
.row{display:flex;gap:8px;flex-wrap:wrap}
.msg{min-height:24px;margin:10px 0 0;font-weight:600;color:var(--good)}
.msg.bad{color:var(--bad)}
`;

/** Runs in the moderator's browser. Everything from the server is put on the page as text, never as HTML. */
function pageScript() {
  const KEY = "jourrrney-moderator";
  const $ = (id) => document.getElementById(id);
  const REPORTED = { offensive: "Offensive or inappropriate", people: "Shows someone who hasn't agreed", notmine: "Someone else's photo", wrongplace: "Not this place", other: "Something else" };
  let token = sessionStorage.getItem(KEY) || "";
  let reasons = [];

  const make = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (text, cls, onClick) => {
    const node = make("button", cls, text);
    node.type = "button";
    node.addEventListener("click", onClick);
    return node;
  };
  const say = (text, bad) => {
    $("msg").textContent = text || "";
    $("msg").className = bad ? "msg bad" : "msg";
  };
  const show = (signedIn) => {
    $("signin").hidden = signedIn;
    $("work").hidden = !signedIn;
  };
  const signOut = (message) => {
    token = "";
    sessionStorage.removeItem(KEY);
    show(false);
    say(message, !!message);
  };

  async function api(method, path, body) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    let res;
    try {
      res = await fetch("/moderate" + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    } catch {
      throw new Error("Couldn't reach the server. Check your connection.");
    }
    const data = await res.json().catch(() => ({}));
    if (res.status === 401 && token) signOut("");
    if (!res.ok) throw new Error(data.error || "Something went wrong.");
    return data;
  }

  async function act(path, body, done) {
    document.querySelectorAll("#work button").forEach((b) => (b.disabled = true));
    try {
      await api("POST", path, body);
      await load();
      say(done);
    } catch (err) {
      await load().catch(() => {});
      say(err.message, true);
    } finally {
      document.querySelectorAll("#work button").forEach((b) => (b.disabled = false));
    }
  }

  function card(photo, list) {
    const box = make("div", "card");
    const link = make("a");
    link.href = photo.url;
    link.target = "_blank";
    link.rel = "noreferrer";
    const img = make("img");
    img.src = photo.url;
    img.alt = "Photo of " + photo.place + " sent by " + photo.by;
    link.append(img);

    const body = make("div", "body");
    body.append(make("div", "place", photo.place));
    body.append(make("p", "muted", photo.by + " · " + photo.sent + " · earlier: " + photo.approved + " approved, " + photo.refused + " turned down"));
    for (const r of photo.reports) body.append(make("p", "flag", "Reported (" + r.n + "): " + (r.about === "person" ? "this person — " : "") + (REPORTED[r.reason] || r.reason)));

    const row = make("div", "row");
    const why = make("div", "row");
    why.hidden = true;
    const path = "/photos/" + photo.id;
    if (list !== "live") row.append(button(list === "reported" ? "Keep it" : "Approve", "main", () => act(path, { action: "approve" }, list === "reported" ? "Kept. The reports are cleared." : "Approved. It is now on the " + photo.place + " page.")));
    row.append(button(list === "waiting" ? "Turn down" : "Take down", "bad", () => (why.hidden = !why.hidden)));
    row.append(
      button("Block person", "bad", () => {
        if (confirm("Block " + photo.by + "? All their photos are deleted and they cannot add more.")) act(path + "/block", {}, "Blocked, and their photos are removed.");
      }),
    );
    why.append(make("p", "muted", "Why? Tap one. The picture is then deleted."));
    for (const r of reasons) why.append(button(r.label, "", () => act(path, { action: "reject", reason: r.code }, "Done. The picture is deleted.")));
    body.append(row, why);
    box.append(link, body);
    return box;
  }

  async function load() {
    const data = await api("GET", "/queue");
    reasons = data.reasons;
    for (const list of ["waiting", "reported", "live"]) {
      $(list + "-count").textContent = data[list].length;
      $(list).replaceChildren(...(data[list].length ? data[list].map((p) => card(p, list)) : [make("p", "muted", "Nothing here.")]));
    }
    $("blocked-count").textContent = data.blocked.length;
    $("blocked").replaceChildren(
      ...data.blocked.map((person) => {
        const row = make("div", "top");
        row.append(make("span", "", person.name + " · since " + person.since), button("Unblock", "", () => act("/unblock", { code: person.code }, "Unblocked.")));
        return row;
      }),
    );
    show(true);
  }

  $("signin").addEventListener("submit", async (event) => {
    event.preventDefault();
    say("Signing in…");
    try {
      token = (await api("POST", "/sign-in", { password: $("password").value })).token;
      sessionStorage.setItem(KEY, token);
      $("password").value = "";
      await load();
      say("");
    } catch (err) {
      say(err.message, true);
    }
  });
  $("refresh").addEventListener("click", () => load().then(() => say("Up to date.")).catch((err) => say(err.message, true)));
  $("signout").addEventListener("click", () => signOut(""));

  if (token) load().catch((err) => say(err.message, true));
}

const page = (nonce, on) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Jourrrney · Photo review</title>
<style nonce="${nonce}">${CSS}</style>
</head>
<body>
<main>
<h1>Photo review</h1>
<p class="muted">Photos travellers send appear in the app only after you approve them here.</p>
${
  on
    ? `<form id="signin">
<label for="password">Moderator password</label>
<input id="password" type="password" autocomplete="current-password" required>
<button class="main" type="submit">Sign in</button>
</form>
<p class="msg" id="msg" role="status" aria-live="polite"></p>
<div id="work" hidden>
<div class="top"><button type="button" id="refresh">Refresh</button><button type="button" id="signout">Sign out</button></div>
<div class="rules"><strong>Approve only if all of these are true</strong>
<ul>
<li>It is the place named, and the place fills most of the picture.</li>
<li>People can be in it, but it is not mainly a picture of them.</li>
<li>No children, no close-ups of strangers, no number plates or documents.</li>
<li>Nothing sexual, violent, hateful or advertising, and no phone numbers or large text.</li>
<li>It looks like their own photo: not a screenshot, a stock picture or one with someone's watermark.</li>
</ul><p><strong>Not sure?</strong> Leave it. It stays waiting, and only the sender can see it.</p></div>
<h2>Waiting for review (<span id="waiting-count">0</span>)</h2><div class="grid" id="waiting"></div>
<h2>Reported by users (<span id="reported-count">0</span>)</h2><div class="grid" id="reported"></div>
<h2>Live in the app (<span id="live-count">0</span>)</h2><div class="grid" id="live"></div>
<h2>Blocked people (<span id="blocked-count">0</span>)</h2><div id="blocked"></div>
</div>
<script nonce="${nonce}">(${pageScript.toString()})()</script>`
    : `<p class="msg bad">${OFF}</p>`
}
</main>
</body>
</html>`;

router.get("/", (_req, res) => {
  const nonce = crypto.randomBytes(16).toString("base64");
  res.set({
    "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  });
  res.type("html").send(page(nonce, photosOn()));
});

module.exports = router;
