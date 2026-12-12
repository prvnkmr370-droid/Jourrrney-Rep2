/**
 * Checks star ratings (routes/ratings.js) end to end against a local stand-in for the email service, on a
 * throwaway SQLite file. Nothing leaves this machine:
 *
 *   node scripts/test-ratings.js
 */
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

process.env.SQLITE_PATH = path.join(os.tmpdir(), `journey-ratings-test-${process.pid}.sqlite`);
process.env.JWT_SECRET = "test-secret";
process.env.EMAIL_FROM = "Jourrrney <login@example.test>";
process.env.NODE_ENV = "development";
process.env.EMAIL_DOMAIN_CHECK = "off"; // the addresses here are made up
process.env.RESEND_API_KEY = "re_test_key";
delete process.env.RATINGS_START_DATE;

const received = [];
const provider = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    received.push(JSON.parse(body || "{}"));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end('{"id":"test"}');
  });
});

async function main() {
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  process.env.RESEND_API_URL = `http://127.0.0.1:${provider.address().port}/emails`;

  const db = require("../src/db");
  const { deleteAccountById } = require("../src/lib/accountDeletion");
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/auth", require("../src/routes/auth"));
  app.use("/ratings", require("../src/routes/ratings"));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };

  async function signUp(email) {
    const before = received.length;
    const rc = await call("POST", "/auth/request-code", { email, mode: "signup", firstName: "Rita", lastName: "Rater", ageConfirmed: true });
    assert.equal(rc.status, 200);
    const code = received[before].subject.match(/^(\d{6}) /)[1];
    const vc = await call("POST", "/auth/verify-code", { email, code });
    assert.equal(vc.status, 200);
    return vc.json;
  }
  const rate = (who, place, stars, extra = {}) => call("PUT", `/ratings/${place}`, { stars, visited: true, ...extra }, who.token);
  const summary = async () => (await call("GET", "/ratings/summary")).json;
  const rowCount = () => db.prepare("SELECT COUNT(*) AS n FROM place_ratings").get().n;

  let n = 0;
  const step = (name) => console.log(`ok ${++n} - ${name}`);

  assert.deepEqual(await summary(), { minimum: 5, places: {} });
  step("anyone can read the summary, and it starts empty");

  assert.equal((await call("PUT", "/ratings/hampi", { stars: 5, visited: true })).status, 401);
  assert.equal((await call("DELETE", "/ratings/hampi")).status, 401);
  assert.equal((await call("GET", "/ratings/mine")).status, 401);
  assert.equal((await call("PUT", "/ratings/hampi", { stars: 5, visited: true }, "not.a.token")).status, 401);
  assert.equal(rowCount(), 0);
  step("rating, removing and reading your own ratings need a signed-in person");

  const people = [];
  for (const name of ["ana", "bea", "cal", "dev", "eve", "fay"]) people.push(await signUp(`${name}@example.test`));
  const [ana, bea, cal, dev, eve, fay] = people;

  for (const stars of [0, 6, 3.5, "4", null, undefined, -1]) assert.equal((await rate(ana, "hampi", stars)).status, 400, `stars ${stars}`);
  for (const visited of [false, "true", 1, undefined]) assert.equal((await call("PUT", "/ratings/hampi", { stars: 4, visited }, ana.token)).status, 400, `visited ${visited}`);
  for (const place of ["atlantis", "constructor", "__proto__", "hampi%20x"]) assert.equal((await rate(ana, place, 4)).status, 404, place);
  assert.equal(rowCount(), 0);
  step("only 1 to 5 whole stars, a confirmed visit and a real place are accepted");

  const first = await rate(ana, "hampi", 5);
  assert.deepEqual([first.status, first.json], [200, { stars: 5, place: { count: 1, average: null } }]);
  assert.deepEqual((await call("GET", "/ratings/mine", null, ana.token)).json, { ratings: { hampi: 5 } });
  assert.deepEqual((await call("GET", "/ratings/mine", null, bea.token)).json, { ratings: {} });
  step("a rating is saved and only its owner can see it as theirs");

  const again = await rate(ana, "hampi", 4);
  assert.deepEqual(again.json, { stars: 4, place: { count: 1, average: null } });
  assert.equal(rowCount(), 1);
  step("rating the same place again changes it: one rating per person per place");

  await rate(bea, "hampi", 4); await rate(cal, "hampi", 3); await rate(dev, "hampi", 5);
  assert.deepEqual((await summary()).places.hampi, { count: 4, average: null });
  step("with four ratings the count shows but no average");

  const fifth = await rate(eve, "hampi", 5);
  assert.deepEqual(fifth.json.place, { count: 5, average: 4.2 });
  await rate(fay, "hampi", 4);
  assert.deepEqual((await summary()).places.hampi, { count: 6, average: 4.2 });
  step("from the fifth rating the average appears, to one decimal");

  await rate(ana, "goa", 2);
  const all = await summary();
  assert.deepEqual(Object.keys(all.places).sort(), ["goa", "hampi"]);
  const text = JSON.stringify(all);
  for (const p of people) assert.ok(!text.includes(p.user.id) && !text.includes(p.user.email));
  step("places are counted separately and the public summary names nobody");

  const gone = await call("DELETE", "/ratings/hampi", null, fay.token);
  assert.deepEqual([gone.status, gone.json.place], [200, { count: 5, average: 4.2 }]);
  assert.deepEqual((await call("DELETE", "/ratings/hampi", null, eve.token)).json.place, { count: 4, average: null });
  assert.deepEqual((await call("GET", "/ratings/mine", null, eve.token)).json, { ratings: {} });
  step("removing a rating updates the count, and the average hides again below five");

  assert.equal(deleteAccountById(ana.user.id), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM place_ratings WHERE user_id = ?").get(ana.user.id).n, 0);
  const after = await summary();
  assert.deepEqual(after.places, { hampi: { count: 3, average: null } });
  assert.equal((await rate(ana, "hampi", 5)).status, 401);
  step("deleting an account removes its ratings, and its old sign-in cannot rate again");

  process.env.RATINGS_START_DATE = "2999-01-01";
  assert.deepEqual((await summary()).places, {});
  assert.deepEqual((await call("GET", "/ratings/mine", null, bea.token)).json, { ratings: {} });
  process.env.RATINGS_START_DATE = "2000-01-01";
  assert.equal((await summary()).places.hampi.count, 3);
  process.env.RATINGS_START_DATE = "soon";
  assert.equal((await summary()).places.hampi.count, 3);
  delete process.env.RATINGS_START_DATE;
  step("RATINGS_START_DATE leaves out earlier ratings, and a badly written one is ignored");

  let last;
  for (let i = 0; i < 30; i++) last = await rate(fay, "goa", (i % 5) + 1);
  // fay already used 2 changes above, so the limit is reached during this run
  assert.equal(last.status, 429);
  assert.match(last.json.error, /tomorrow/);
  assert.equal((await rate(bea, "goa", 3)).status, 200);
  step("at most 30 changes a person a day, counted per person");

  const { appPlaceIds, source } = require("./export-destination-ids");
  if (fs.existsSync(source)) {
    assert.deepEqual(require("../src/data/destinationIds.json"), appPlaceIds(), "run node scripts/export-destination-ids.js");
    step("the server's list of places matches the app");
  }

  console.log(`\nall ${n} checks passed`);
  server.close(); provider.close(); db.close();
  for (const f of [process.env.SQLITE_PATH, `${process.env.SQLITE_PATH}-wal`, `${process.env.SQLITE_PATH}-shm`]) fs.rmSync(f, { force: true });
}

main().catch((err) => { console.error(err); process.exit(1); });
