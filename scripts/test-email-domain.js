/**
 * The "can this domain receive email?" check, with DNS replaced by a stand-in (nothing leaves this machine),
 * and the answer the sign-in route gives for a domain that cannot.
 *
 * Run: node scripts/test-email-domain.js
 */
const assert = require("node:assert/strict");
const dns = require("node:dns").promises;
const os = require("node:os");
const path = require("node:path");
const fs = require("node:fs");

const fail = (code) => Promise.reject(Object.assign(new Error(code), { code }));
const zone = {
  "gmail.com": { mx: [{ exchange: "mx.gmail.com" }] },
  "takes-no-mail.org": { mx: [{ exchange: "." }] },
  "website-only.org": { mx: "ENODATA", a: ["203.0.113.5"] },
  "nothing.org": { mx: "ENODATA" },
  "dns-broken.org": { mx: "ESERVFAIL" },
  "slow.org": { mx: "never" },
};
const answer = (domain, type) => {
  const found = zone[domain];
  if (!found) return fail("ENOTFOUND");
  if (found[type] === "never") return new Promise(() => {});
  if (typeof found[type] === "string") return fail(found[type]);
  return found[type] ? Promise.resolve(found[type]) : fail("ENODATA");
};
dns.resolveMx = (d) => answer(d, "mx");
dns.resolve4 = (d) => answer(d, "a");
dns.resolve6 = (d) => answer(d, "aaaa");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "email-domain-"));
Object.assign(process.env, { SQLITE_PATH: path.join(dir, "test.sqlite"), JWT_SECRET: "test-secret", NODE_ENV: "development", EMAIL_DOMAIN_CHECK: "on" });
for (const key of ["RESEND_API_KEY", "BREVO_API_KEY", "REVIEWER_EMAIL", "REVIEWER_CODE", "RENDER"]) delete process.env[key];

const { canReceiveEmail } = require("../src/lib/emailDomain");

(async () => {
  const expected = { "gmail.com": true, "gmail.comn": false, "takes-no-mail.org": false, "website-only.org": true, "nothing.org": false, "dns-broken.org": true };
  for (const [domain, ok] of Object.entries(expected)) assert.equal(await canReceiveEmail(domain), ok, domain);
  assert.equal(await canReceiveEmail("slow.org", 50), true, "a slow lookup must not block sign-in");
  console.log("ok  only a clear 'no' counts against a domain");

  const express = require("express");
  const app = express().use(express.json()).use("/auth", require("../src/routes/auth"));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const post = async (body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/auth/request-code`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const signup = { mode: "signup", firstName: "Asha", lastName: "Rao", ageConfirmed: true, age: 29, gender: "female" };

  for (const body of [{ email: "asha@gmail.comn" }, { ...signup, email: "asha@gmail.comn" }, { mode: "delete", email: "asha@gmail.comn" }]) {
    const r = await post(body);
    assert.equal(r.status, 400, body.mode || "signin");
    assert.equal(r.json.code, "bad_email_domain");
    assert.match(r.json.error, /Incorrect email address: "@gmail\.comn"/);
    assert.equal(r.json.devCode, undefined);
  }
  console.log("ok  a domain that cannot receive email is refused when signing in, signing up and deleting");

  const good = await post({ ...signup, email: "asha@gmail.com" });
  assert.equal(good.status, 200, "a refused address must not use up the next try");
  console.log("ok  a correct address goes through");

  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
