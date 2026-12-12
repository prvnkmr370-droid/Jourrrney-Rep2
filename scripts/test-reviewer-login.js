/**
 * Checks the app-store reviewers' fixed sign-in (src/lib/reviewerLogin.js) through the real routes, on a
 * throwaway SQLite file. The server runs as a hosted one with NO email service, so any attempt to email a code
 * answers 503: nothing can leave this machine.
 *
 *   node scripts/test-reviewer-login.js
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const assert = require("node:assert/strict");

process.env.SQLITE_PATH = path.join(os.tmpdir(), `journey-reviewer-test-${process.pid}.sqlite`);
process.env.JWT_SECRET = "test-secret";
process.env.NODE_ENV = "production";
// Set empty rather than deleted, so a local .env file cannot fill them in.
for (const key of ["RESEND_API_KEY", "BREVO_API_KEY", "EMAIL_FROM", "REVIEWER_EMAIL", "REVIEWER_CODE"]) process.env[key] = "";

// The limits on asking for codes are time-based: move the clock instead of waiting.
const realNow = Date.now;
let ahead = 0;
Date.now = () => realNow() + ahead;
const passTime = (ms) => (ahead += ms);
const SHORT_WAIT = 26_000;
const OVER_AN_HOUR = 61 * 60_000;

const logged = [];
for (const level of ["log", "warn", "error"]) {
  const real = console[level].bind(console);
  console[level] = (...args) => {
    logged.push(args.join(" "));
    if (level === "log") real(...args);
  };
}

const EMAIL = "store-reviewer@example.test";
const CODE = "804217";

async function main() {
  const db = require("../src/db");
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/auth", require("../src/routes/auth"));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const ask = (email = EMAIL) => call("POST", "/auth/request-code", { email, mode: "signin" });
  const verify = (code, email = EMAIL) => call("POST", "/auth/verify-code", { email, code });
  const accounts = () => db.prepare("SELECT * FROM users").all();

  let n = 0;
  const step = (name) => console.log(`ok ${++n} - ${name}`);

  assert.equal((await ask()).status, 503);
  assert.equal((await verify(CODE)).status, 400);
  assert.equal(accounts().length, 0);
  step("with no settings there is no reviewer sign-in");

  for (const [email, code] of [[EMAIL, ""], ["", CODE], [EMAIL, "80421"], [EMAIL, "8042179"], [EMAIL, "80421a"], [EMAIL, "111111"], [EMAIL, "123456"]]) {
    process.env.REVIEWER_EMAIL = email;
    process.env.REVIEWER_CODE = code;
    passTime(OVER_AN_HOUR);
    assert.equal((await ask()).status, 503, `should stay off for "${email}" / "${code}"`);
  }
  assert.equal(accounts().length, 0);
  step("half-filled, wrong-length and easy-to-guess settings leave it off");

  process.env.REVIEWER_EMAIL = ` ${EMAIL.toUpperCase()} `;
  process.env.REVIEWER_CODE = CODE;
  passTime(OVER_AN_HOUR);
  const first = await ask();
  assert.equal(first.status, 200);
  assert.deepEqual(first.json, { ok: true });
  assert.equal(accounts().length, 1);
  assert.equal(accounts()[0].name, "App Reviewer");
  assert.ok(accounts()[0].age_confirmed_at);
  step("asking for a code sends nothing, shows nothing and makes the reviewer account");

  assert.equal((await verify("000001")).status, 400);
  const signedIn = await verify(CODE);
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.json.needsDetails, false, "reviewers are not asked for age and gender");
  assert.equal(signedIn.json.user.email, EMAIL);
  assert.equal((await call("GET", "/auth/me", null, signedIn.json.token)).status, 200);
  step("the fixed code signs in, a wrong one does not");

  assert.equal((await verify(CODE)).status, 400);
  step("the code works only after it has been asked for, as for everyone");

  passTime(SHORT_WAIT);
  assert.equal((await ask()).status, 200);
  const again = await verify(CODE);
  assert.equal(again.status, 200);
  assert.equal(again.json.user.id, signedIn.json.user.id);
  assert.equal(accounts().length, 1);
  step("the same code works again, on the same account");

  passTime(OVER_AN_HOUR);
  assert.equal((await ask()).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await verify(`00000${i}`)).status, 400);
  assert.equal((await verify(CODE)).status, 429);
  step("five wrong guesses close the code");

  passTime(OVER_AN_HOUR);
  for (let i = 0; i < 6; i++) {
    assert.equal((await ask()).status, 200);
    passTime(SHORT_WAIT);
  }
  assert.equal((await ask()).status, 429);
  step("codes can be asked for only six times an hour");

  passTime(OVER_AN_HOUR);
  assert.equal((await ask("someone@example.test")).status, 503);
  assert.equal((await verify(CODE, "someone@example.test")).status, 400);
  assert.equal(accounts().length, 1);
  step("no other address is affected");

  passTime(OVER_AN_HOUR);
  await ask();
  const token = (await verify(CODE)).json.token;
  assert.equal((await call("DELETE", "/auth/account", null, token)).status, 200);
  assert.equal(accounts().length, 0);
  passTime(SHORT_WAIT);
  assert.equal((await ask()).status, 200);
  assert.equal((await verify(CODE)).status, 200);
  assert.equal(accounts().length, 1);
  step("after the reviewer deletes the account, signing in still works");

  assert.ok(logged.some((line) => line.includes("reviewer sign-in is OFF")));
  assert.ok(!logged.some((line) => line.includes(CODE)));
  step("a bad setting is reported in the log and the code never is");

  server.close();
  db.close();
  for (const file of ["", "-wal", "-shm"]) fs.rmSync(process.env.SQLITE_PATH + file, { force: true });
  console.log(`\nall ${n} checks passed`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack}\n`);
  process.exit(1);
});
