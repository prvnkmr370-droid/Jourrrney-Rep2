/**
 * Real email + one-time-code authentication — matches the app's existing
 * "enter email → enter 6-digit code" UI exactly: the code is generated,
 * hashed, stored and verified here, and it is emailed to the address the user
 * typed (see lib/mailer.js — RESEND_API_KEY or BREVO_API_KEY plus EMAIL_FROM).
 *
 * With an email provider configured the code is ONLY delivered by email: it
 * is never logged and never echoed back in the response, because returning a
 * login code to the device that asked for it would defeat the point of a
 * second factor.
 *
 * With NO provider configured (local development only) the old behaviour
 * remains: the code is logged to this server's console and echoed back as
 * `devCode` so the flow is testable without an inbox. That is never allowed on a
 * hosted server: when NODE_ENV=production, OR when running on Render (which sets
 * RENDER=true on every service, whatever NODE_ENV says), /request-code instead
 * fails with 503 rather than pretending to send something, and the code is
 * neither returned nor logged. Echoing a code back would let anyone sign in as
 * any email address.
 */
const crypto = require("node:crypto");
const jwt = require("jsonwebtoken");
const express = require("express");
const { OAuth2Client } = require("google-auth-library");
const db = require("../db");
const { JWT_SECRET } = require("../auth-config");
const requireAuth = require("../middleware/requireAuth");
const { configuredProvider, sendLoginCode } = require("../lib/mailer");
const { deleteAccountById, deleteAccountByEmail } = require("../lib/accountDeletion");
const { reviewerLogin } = require("../lib/reviewerLogin");
const { canReceiveEmail } = require("../lib/emailDomain");

const router = express.Router();

const CODE_TTL_MINUTES = 10;
const MAX_ATTEMPTS = 5;

// Because /request-code now sends real email, it must not be usable to spam
// someone's inbox or burn the provider's daily quota. In-memory limits —
// fine for one server instance (Render free tier is exactly that); swap for a
// shared store if this ever runs on several.
const MIN_SECONDS_BETWEEN_CODES = 25; // the app's resend countdown is 30s
const MAX_CODES_PER_EMAIL_PER_HOUR = 6;
const MAX_CODES_PER_IP_PER_HOUR = 20;
const HOUR_MS = 60 * 60 * 1000;
const emailRequests = new Map(); // email -> number[] (request timestamps)
const ipRequests = new Map(); // ip -> number[]

function recent(map, key, windowMs, now) {
  const kept = (map.get(key) || []).filter((t) => now - t < windowMs);
  map.set(key, kept);
  return kept;
}

/**
 * Returns an error message if this request is over a limit, else records it and returns null.
 * `countEmail: false` is for a request that sends no email (a sign-in for an address with no account):
 * it still counts against the network address, so addresses cannot be probed in bulk, but it does not
 * use up that email's wait, so the person can go straight on to create the account.
 */
function throttle(email, ip, { countEmail = true } = {}) {
  const now = Date.now();
  const byEmail = recent(emailRequests, email, HOUR_MS, now);
  const byIp = recent(ipRequests, ip, HOUR_MS, now);

  if (countEmail) {
    const last = byEmail[byEmail.length - 1];
    if (last && now - last < MIN_SECONDS_BETWEEN_CODES * 1000) {
      const wait = Math.ceil((MIN_SECONDS_BETWEEN_CODES * 1000 - (now - last)) / 1000);
      return `Please wait ${wait}s before asking for another code.`;
    }
    if (byEmail.length >= MAX_CODES_PER_EMAIL_PER_HOUR) {
      return "Too many codes requested for this email — try again in an hour.";
    }
  }
  if (byIp.length >= MAX_CODES_PER_IP_PER_HOUR) {
    return "Too many requests from this device — try again in an hour.";
  }
  if (countEmail) byEmail.push(now);
  byIp.push(now);
  return null;
}

// One client ID per platform Google issues a distinct audience for
// (expo-auth-session's iOS/Android/Web flows each get their own). Any of
// these that isn't configured is simply not accepted as a valid audience.
const GOOGLE_CLIENT_IDS = [
  process.env.GOOGLE_IOS_CLIENT_ID,
  process.env.GOOGLE_ANDROID_CLIENT_ID,
  process.env.GOOGLE_WEB_CLIENT_ID,
].filter(Boolean);

const googleClient = new OAuth2Client();

function hashCode(code) {
  return crypto.createHash("sha256").update(code).digest("hex");
}

function isValidEmail(email) {
  return typeof email === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

const NAME_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .'’-]*$/u;
const MAX_NAME_LENGTH = 40;

/** A first or last name from the sign-up form: { value } when fine, { error } in plain words when not. */
function cleanName(raw, label) {
  const value = String(raw ?? "").replace(/\s+/g, " ").trim();
  if (!value) return { error: `Enter your ${label}.` };
  if (value.length > MAX_NAME_LENGTH) return { error: `Your ${label} is too long. Please use ${MAX_NAME_LENGTH} letters or fewer.` };
  if (!NAME_PATTERN.test(value)) return { error: `Your ${label} can only use letters, spaces, apostrophes, hyphens and full stops.` };
  return { value };
}

const GENDERS = ["male", "female", "other"];
const MIN_AGE = 18;
const MAX_AGE = 120;

/** The typed age: { ok: true } when it is a whole number from 18 to 120. It is only checked, never stored. */
function checkAge(raw) {
  const text = typeof raw === "number" || typeof raw === "string" ? String(raw).trim() : "";
  const age = /^\d{1,3}$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(age) || age < 1 || age > MAX_AGE) return { code: "invalid_signup", error: "Enter your age in years, for example 29." };
  if (age < MIN_AGE) return { code: "age_required", error: "You need to be 18 or older to have a Jourrrney account." };
  return { ok: true };
}

const GENDER_ERROR = "Choose your gender.";

const NO_ACCOUNT_ERROR = "There's no Jourrrney account for this email yet. Create one to continue.";

/** Keeps one open sign-in code per address (hashed), with its wrong-guess count back at zero. */
function saveLoginCode(email, code, signupJson) {
  const expiresAt = new Date(Date.now() + CODE_TTL_MINUTES * 60_000).toISOString();
  db.prepare(
    `INSERT INTO login_codes (email, code_hash, expires_at, attempts, signup_json)
     VALUES (@email, @codeHash, @expiresAt, 0, @signupJson)
     ON CONFLICT(email) DO UPDATE SET code_hash = @codeHash, expires_at = @expiresAt, attempts = 0, signup_json = @signupJson`,
  ).run({ email, codeHash: hashCode(code), expiresAt, signupJson });
}

/** The reviewers' account, made again if a reviewer tried out "Delete my account". An existing one is left as it is. */
function ensureReviewerAccount(email) {
  db.prepare("INSERT OR IGNORE INTO users (id, email, name, first_name, last_name, age_confirmed_at) VALUES (?, ?, 'App Reviewer', 'App', 'Reviewer', ?)")
    .run(crypto.randomUUID(), email, new Date().toISOString());
}

/** What the app is told about a signed-in person. */
const userPayload = (u) => ({ id: u.id, email: u.email, name: u.name, firstName: u.first_name ?? null, lastName: u.last_name ?? null, gender: u.gender ?? null });

/** True when an email sign-in should still ask for age and gender (asked once). App-store reviewers are not asked. */
const needsDetails = (u) => !u.gender && u.email !== reviewerLogin()?.email;

/**
 * POST /auth/request-code { email, mode?, firstName?, lastName?, ageConfirmed? }
 *
 *   mode "signin" (the default, so an older app behaves as "sign in"): the address must already have an
 *        account. If it has none the answer is 404 { code: "no_account" } and nothing is sent, so the app can
 *        offer to create one. Accounts are NEVER created from a sign-in.
 *   mode "signup": first name, last name and `ageConfirmed: true` are required. Newer apps also send `age`
 *        (checked to be 18 or over, not stored) and `gender`; older installed apps send neither, so both are
 *        optional here. The details wait next to the emailed code; the account is made when it is confirmed.
 *        If the address already has an account this just signs that account in; nothing is overwritten. Only
 *        an account with no gender yet takes the typed gender and age check, once the code is confirmed.
 *   mode "delete": the public delete-account page. Sends a code to any address, as before.
 *
 * In every mode an address whose domain cannot receive email gets 400 { code: "bad_email_domain" } and nothing is sent.
 */
router.post("/request-code", async (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  if (!isValidEmail(email)) {
    return res.status(400).json({ error: "Enter a valid email address." });
  }
  const mode = ["signup", "delete"].includes(req.body?.mode) ? req.body.mode : "signin";

  // App-store reviewers (lib/reviewerLogin.js): nothing is emailed or echoed back, and the code is the fixed one.
  const reviewer = reviewerLogin();
  if (reviewer && email === reviewer.email) {
    const limited = throttle(email, req.ip || "unknown");
    if (limited) return res.status(429).json({ error: limited });
    ensureReviewerAccount(email);
    saveLoginCode(email, reviewer.code, null);
    return res.json({ ok: true });
  }

  let signup = null;
  if (mode === "signup") {
    const first = cleanName(req.body?.firstName, "first name");
    if (first.error) return res.status(400).json({ code: "invalid_signup", field: "firstName", error: first.error });
    const last = cleanName(req.body?.lastName, "last name");
    if (last.error) return res.status(400).json({ code: "invalid_signup", field: "lastName", error: last.error });
    if (req.body?.ageConfirmed !== true) {
      return res.status(400).json({ code: "age_required", field: "ageConfirmed", error: "Please confirm that you are 18 or older to create an account." });
    }
    if (req.body?.age !== undefined) {
      const age = checkAge(req.body.age);
      if (!age.ok) return res.status(400).json({ code: age.code, field: "age", error: age.error });
    }
    const gender = req.body?.gender;
    if (gender !== undefined && !GENDERS.includes(gender)) return res.status(400).json({ code: "invalid_signup", field: "gender", error: GENDER_ERROR });
    signup = { firstName: first.value, lastName: last.value, gender: gender ?? null, ageConfirmedAt: new Date().toISOString() };
  }

  const provider = configuredProvider();
  // "Hosted" is decided by the platform, not only by NODE_ENV: render.yaml used to leave NODE_ENV on
  // "development", which made the live server show every sign-in code to whoever asked for it.
  const isHosted = process.env.NODE_ENV === "production" || process.env.RENDER === "true";
  if (!provider && isHosted) {
    console.error("[auth] /request-code called but no email provider is configured (set RESEND_API_KEY or BREVO_API_KEY + EMAIL_FROM)");
    return res.status(503).json({ error: "Email sign-in isn't available right now. Please try again later." });
  }

  // Say so now when the part after the @ cannot receive email: otherwise the code is "sent", bounces unseen
  // and the person waits for nothing. Checked when email is really sent; EMAIL_DOMAIN_CHECK=on/off overrides.
  const checkDomain = process.env.EMAIL_DOMAIN_CHECK ? process.env.EMAIL_DOMAIN_CHECK === "on" : !!provider;
  const domain = email.slice(email.lastIndexOf("@") + 1);
  if (checkDomain && !(await canReceiveEmail(domain))) {
    // Nothing is sent, so this does not use up the email's wait, but it counts against the network address.
    const tooMany = throttle(email, req.ip || "unknown", { countEmail: false });
    if (tooMany) return res.status(429).json({ error: tooMany });
    return res.status(400).json({ code: "bad_email_domain", field: "email", error: `Incorrect email address: "@${domain}" can't receive email. Check the spelling after the @.` });
  }

  const existing = db.prepare("SELECT id, gender FROM users WHERE email = ?").get(email);
  if (mode === "signin" && !existing) {
    // Nothing is sent, so this does not use up the email's wait (the person goes straight on to create the
    // account), but it still counts against the network address.
    const tooMany = throttle(email, req.ip || "unknown", { countEmail: false });
    if (tooMany) return res.status(429).json({ error: tooMany });
    return res.status(404).json({ code: "no_account", error: NO_ACCOUNT_ERROR });
  }

  const limited = throttle(email, req.ip || "unknown");
  if (limited) return res.status(429).json({ error: limited });

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  // The typed details are kept only if they will be used: for a new account, or to fill in the gender an older
  // account is still missing (so it is not asked for again after the code). Otherwise the code just signs in.
  const useDetails = signup && (!existing || (signup.gender && !existing.gender));
  saveLoginCode(email, code, useDetails ? JSON.stringify(signup) : null);

  if (provider) {
    try {
      await sendLoginCode(email, code, CODE_TTL_MINUTES);
    } catch (err) {
      // A code nobody received shouldn't stay valid.
      db.prepare("DELETE FROM login_codes WHERE email = ?").run(email);
      console.error(`[auth] sending login code failed via ${provider}: ${err.message}${err.detail ? ` — ${err.detail}` : ""}`);
      return res.status(502).json({ error: "We couldn't send the code just now. Please try again in a moment." });
    }
    // Delivered by email only: no devCode, and the code is not logged.
    return res.json({ ok: true });
  }

  // Development fallback — no provider configured, and not a hosted server (see isHosted above).
  console.log(`[auth] DEV login code for ${email}: ${code} (expires in ${CODE_TTL_MINUTES}m) — no email provider configured, nothing was sent`);
  res.json({ ok: true, devCode: code });
});

/**
 * Checks the emailed code for this address and, if it is right, uses it up.
 * Shared by sign-in and by deleting an account from the web page, so both
 * get the same expiry and wrong-guess limits.
 * @returns {{ ok: true } | { ok: false, status: number, error: string }}
 */
function consumeLoginCode(email, code) {
  const row = db.prepare("SELECT * FROM login_codes WHERE email = ?").get(email);
  if (!row) return { ok: false, status: 400, error: "Request a new code first." };

  if (new Date(row.expires_at).getTime() < Date.now()) {
    db.prepare("DELETE FROM login_codes WHERE email = ?").run(email);
    return { ok: false, status: 400, error: "That code expired — request a new one." };
  }

  if (row.attempts >= MAX_ATTEMPTS) {
    db.prepare("DELETE FROM login_codes WHERE email = ?").run(email);
    return { ok: false, status: 429, error: "Too many attempts — request a new code." };
  }

  if (hashCode(code) !== row.code_hash) {
    db.prepare("UPDATE login_codes SET attempts = attempts + 1 WHERE email = ?").run(email);
    return { ok: false, status: 400, error: "Incorrect code." };
  }

  db.prepare("DELETE FROM login_codes WHERE email = ?").run(email);
  let signup = null;
  try { signup = row.signup_json ? JSON.parse(row.signup_json) : null; } catch { /* unreadable details: treated as none */ }
  return { ok: true, signup };
}

// POST /auth/verify-code { email, code }
// Signs in the account for this address. An account is made here only when the code was asked for with the
// sign-up details (name and the 18+ confirmation, see /request-code); a code asked for any other way cannot create one.
router.post("/verify-code", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();

  const checked = consumeLoginCode(email, code);
  if (!checked.ok) return res.status(checked.status).json({ error: checked.error });

  let user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user) {
    if (!checked.signup) return res.status(400).json({ code: "no_account", error: NO_ACCOUNT_ERROR });
    const { firstName, lastName, ageConfirmedAt, gender = null } = checked.signup;
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO users (id, email, name, first_name, last_name, age_confirmed_at, gender) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, email, `${firstName} ${lastName}`, firstName, lastName, ageConfirmedAt, gender);
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  } else if (!user.gender && checked.signup?.gender) {
    // An older account that filled in "Create an account" again: keep the answers so it is asked only once.
    const { firstName, lastName, ageConfirmedAt, gender } = checked.signup;
    db.prepare(
      `UPDATE users SET gender = ?, age_confirmed_at = COALESCE(age_confirmed_at, ?),
         first_name = COALESCE(first_name, ?), last_name = COALESCE(last_name, ?) WHERE id = ?`,
    ).run(gender, ageConfirmedAt, firstName, lastName, user.id);
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(user.id);
  }

  const token = jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: "30d" });
  res.json({ token, user: userPayload(user), needsDetails: needsDetails(user) });
});

// POST /auth/details { firstName, lastName, age, gender } — the one-time "one more step" for an email account
// that has no gender yet (made before it was asked, or by an older app). All four are required.
router.post("/details", requireAuth, (req, res) => {
  const first = cleanName(req.body?.firstName, "first name");
  if (first.error) return res.status(400).json({ code: "invalid_signup", field: "firstName", error: first.error });
  const last = cleanName(req.body?.lastName, "last name");
  if (last.error) return res.status(400).json({ code: "invalid_signup", field: "lastName", error: last.error });
  const age = checkAge(req.body?.age);
  if (!age.ok) return res.status(400).json({ code: age.code, field: "age", error: age.error });
  if (!GENDERS.includes(req.body?.gender)) return res.status(400).json({ code: "invalid_signup", field: "gender", error: GENDER_ERROR });

  // The name shown elsewhere is only filled in if the account has none, so a name from Google is not overwritten.
  db.prepare(
    `UPDATE users SET first_name = @first, last_name = @last, gender = @gender,
       name = COALESCE(NULLIF(name, ''), @first || ' ' || @last),
       age_confirmed_at = COALESCE(age_confirmed_at, @now)
     WHERE id = @id`,
  ).run({ first: first.value, last: last.value, gender: req.body.gender, now: new Date().toISOString(), id: req.userId });
  res.json({ user: userPayload(db.prepare("SELECT * FROM users WHERE id = ?").get(req.userId)) });
});

// POST /auth/google { idToken } — sign in/up with a Google-issued ID token
// (the client gets this from expo-auth-session, never a raw access token).
router.post("/google", async (req, res) => {
  const idToken = String(req.body?.idToken || "").trim();
  if (!idToken) return res.status(400).json({ error: "Missing idToken." });
  if (GOOGLE_CLIENT_IDS.length === 0) {
    return res.status(500).json({ error: "Google sign-in isn't configured on this server." });
  }

  let payload;
  try {
    const ticket = await googleClient.verifyIdToken({ idToken, audience: GOOGLE_CLIENT_IDS });
    payload = ticket.getPayload();
  } catch {
    return res.status(401).json({ error: "Invalid Google sign-in." });
  }

  if (!payload?.email || payload.email_verified !== true) {
    return res.status(401).json({ error: "Google account has no verified email." });
  }
  const email = payload.email.trim().toLowerCase();
  const name = payload.name ? String(payload.name).trim().slice(0, 80) : null;

  let user = db.prepare("SELECT * FROM users WHERE email = ?").get(email);
  if (!user) {
    const id = crypto.randomUUID();
    db.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, ?)").run(id, email, name);
    user = db.prepare("SELECT * FROM users WHERE id = ?").get(id);
  }

  const token = jwt.sign({ sub: user.id }, JWT_SECRET, { expiresIn: "30d" });
  res.json({ token, user: { id: user.id, email: user.email, name: user.name } });
});

// DELETE /auth/account — the signed-in person deletes their own account and
// everything the server keeps about them (see lib/accountDeletion.js).
router.delete("/account", requireAuth, (req, res) => {
  if (!deleteAccountById(req.userId)) return res.status(404).json({ error: "Account not found." });
  res.json({ ok: true });
});

// POST /auth/delete-with-code { email, code } — the same deletion for someone
// who no longer has the app (the public /delete-account page). They prove the
// address is theirs with a code from POST /auth/request-code first.
router.post("/delete-with-code", (req, res) => {
  const email = String(req.body?.email || "").trim().toLowerCase();
  const code = String(req.body?.code || "").trim();
  if (!isValidEmail(email)) return res.status(400).json({ error: "Enter a valid email address." });

  const checked = consumeLoginCode(email, code);
  if (!checked.ok) return res.status(checked.status).json({ error: checked.error });

  if (!deleteAccountByEmail(email)) {
    return res.status(404).json({ error: "We couldn't find a Jourrrney account for that email address. Nothing was deleted." });
  }
  res.json({ ok: true });
});

// GET /auth/me — requires Authorization: Bearer <token>
router.get("/me", requireAuth, (req, res) => {
  const user = db.prepare("SELECT id, email, name, first_name, last_name, gender, created_at FROM users WHERE id = ?").get(req.userId);
  if (!user) return res.status(401).json({ error: "Account not found." });
  res.json({ user: { ...userPayload(user), created_at: user.created_at } });
});

module.exports = router;
