/**
 * Checks the Comfort Index (lib/comfort.js, routes/ratings.js) end to end on a throwaway SQLite file: that it comes
 * only from travellers' answers, appears only when enough people have answered, and gives nobody away.
 *
 *   node scripts/test-comfort.js
 */
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

process.env.SQLITE_PATH = path.join(os.tmpdir(), `journey-comfort-test-${process.pid}.sqlite`);
process.env.JWT_SECRET = "test-secret";
delete process.env.RATINGS_START_DATE;

async function main() {
  const db = require("../src/db");
  const jwt = require("jsonwebtoken");
  const { deleteAccountById } = require("../src/lib/accountDeletion");
  const comfort = require("../src/lib/comfort");
  const express = require("express");
  const app = express();
  app.use(express.json());
  app.use("/ratings", require("../src/routes/ratings"));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token) => {
    const r = await fetch(base + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const addUser = db.prepare("INSERT INTO users (id, email, name) VALUES (?, ?, ?)");
  const people = Array.from({ length: 12 }, (_, i) => {
    const id = `person-${i}`;
    addUser.run(id, `${id}@example.test`, `Person ${i}`);
    return { id, token: jwt.sign({ sub: id }, process.env.JWT_SECRET) };
  });
  const review = (who, place, answers, extra = {}) =>
    call("PUT", `/ratings/${place}`, { stars: 4, visited: true, comfort: { answers, ...extra } }, who.token);
  const place = async (id) => (await call("GET", "/ratings/summary")).json.places[id];
  const rows = () => db.prepare("SELECT COUNT(*) AS n FROM comfort_reviews").get().n;
  const ALL = { reach: 2, around: 2, day: 2, night: 2, hassle: 2, toilets: 2, stay: 2 };

  let n = 0;
  const step = (name) => console.log(`ok ${++n} - ${name}`);

  for (const bad of [
    "yes", [], { answers: { reach: 3 } }, { answers: { reach: "2" } }, { answers: { reach: 1.5 } }, { answers: { price: 2 } },
    { answers: { constructor: 2 } }, { answers: [] }, { answers: ALL, companion: "boss" }, { answers: ALL, woman: "yes" },
  ]) {
    const r = await call("PUT", "/ratings/hampi", { stars: 4, visited: true, comfort: bad }, people[0].token);
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  assert.equal(rows() + db.prepare("SELECT COUNT(*) AS n FROM place_ratings").get().n, 0);
  step("answers the app does not offer are refused, and nothing is saved");

  assert.equal((await call("PUT", "/ratings/hampi", { stars: 4, visited: false, comfort: { answers: ALL } }, people[0].token)).status, 400);
  assert.equal((await call("PUT", "/ratings/hampi", { stars: 4, visited: true, comfort: { answers: ALL } })).status, 401);
  assert.equal(rows(), 0);
  step("answering needs a signed-in person who confirms the visit");

  await review(people[0], "hampi", { reach: 1, day: 2 }, { companion: "solo", woman: true });
  assert.deepEqual((await call("GET", "/ratings/mine", null, people[0].token)).json, { ratings: { hampi: 4 }, comfort: { hampi: { answers: { reach: 1, day: 2 }, companion: "solo", woman: true } } });
  assert.deepEqual((await call("GET", "/ratings/mine", null, people[1].token)).json, { ratings: {} });
  step("a person's answers are saved and only they can read them");

  await call("PUT", "/ratings/hampi", { stars: 5, visited: true }, people[0].token);
  assert.equal(rows(), 1);
  await review(people[0], "hampi", {}, { companion: "solo", woman: true });
  assert.equal(rows(), 0);
  await review(people[0], "hampi", ALL);
  await call("PUT", "/ratings/hampi", { stars: 3, visited: true, comfort: null }, people[0].token);
  assert.equal(rows(), 0);
  step("a stars-only change keeps answers; clearing them removes everything about the person's trip");

  // reach 2,2,1,0  around 2,2,2,2  day 2,2,2,2  night 1,1  hassle 2,1,0,1  toilets 0,0,1,1  stay 2,2,2,2
  const four = [
    { reach: 2, around: 2, day: 2, night: 1, hassle: 2, toilets: 0, stay: 2 },
    { reach: 2, around: 2, day: 2, night: 1, hassle: 1, toilets: 0, stay: 2 },
    { reach: 1, around: 2, day: 2, hassle: 0, toilets: 1, stay: 2 },
    { reach: 0, around: 2, day: 2, hassle: 1, toilets: 1, stay: 2 },
  ];
  for (let i = 0; i < 4; i++) await review(people[i], "hampi", four[i]);
  assert.deepEqual((await place("hampi")).comfort, { count: 4, index: null, questions: {}, womenSolo: null });
  step("with four reviews there is only a count: no index and no question scores");

  await review(people[4], "hampi", { reach: 2, around: 2, day: 2, hassle: 1, toilets: 1, stay: 2 });
  // reach (10+10+5+0+10)/5 = 7; around 10; day 10; night only 2 answers; hassle (10+5+0+5+5)/5 = 5;
  // toilets (0+0+5+5+5)/5 = 3; stay 10. Mean of six = 45/6 = 7.5
  assert.deepEqual((await place("hampi")).comfort, {
    count: 5, index: 7.5, womenSolo: null,
    questions: { reach: 7, around: 10, day: 10, hassle: 5, toilets: 3, stay: 10 },
  });
  step("from the fifth review the index appears; a question with under three answers is left out");

  for (let i = 0; i < 5; i++) await review(people[i], "goa", { day: 2, night: 2, reach: 2 });
  assert.deepEqual((await place("goa")).comfort, { count: 5, index: null, questions: { reach: 10, day: 10, night: 10 }, womenSolo: null });
  step("fewer than four answered questions give no index");

  for (let i = 0; i < 4; i++) await review(people[i], "ooty", ALL, { woman: true });
  await review(people[4], "ooty", { reach: 0, around: 0, day: 0, night: 0 });
  assert.equal((await place("ooty")).comfort.womenSolo, null);
  assert.ok(!JSON.stringify(await place("ooty")).includes('"womenSolo":{'));
  await review(people[5], "ooty", { reach: 1, around: 1, day: 1, night: 1 }, { companion: "solo" });
  const ooty = (await place("ooty")).comfort;
  assert.equal(ooty.count, 6);
  // Women and solo: four all-10 reviews and one all-5: reach to night (40+5)/5 = 9, the other three 10 (4 answers).
  assert.deepEqual(ooty.womenSolo, { count: 5, index: 9.4 });
  assert.notEqual(ooty.index, ooty.womenSolo.index);
  step("women and solo travellers get their own index only from five of their reviews");

  const text = JSON.stringify((await call("GET", "/ratings/summary")).json);
  for (const p of people) assert.ok(!text.includes(p.id));
  assert.ok(!/companion|woman"|@example/.test(text));
  step("the public summary names nobody and repeats nobody's answers");

  assert.equal(comfort.comfortPromptLine("nowhere-reviewed"), "");
  assert.equal(comfort.comfortPromptLine("goa"), "");
  assert.equal(comfort.comfortPromptLine(undefined), "");
  assert.match(comfort.comfortPromptLine("hampi"), /^Comfort Index from 5 travellers' reviews of this destination: 7\.5\/10\. If you mention it/);
  assert.ok(!/womenSafety/.test(fs.readFileSync(path.join(__dirname, "..", "src", "routes", "planTrip.js"), "utf8")));
  step("Tia is told an index only when reviews have produced one, never a typed-in score");

  const age = db.prepare("UPDATE comfort_reviews SET updated_at = datetime('now', ?) WHERE destination_id = 'hampi' AND user_id = ?");
  age.run("-25 months", "person-4");
  assert.equal((await place("hampi")).comfort.count, 4);
  age.run("-23 months", "person-4");
  assert.equal((await place("hampi")).comfort.count, 5);
  process.env.RATINGS_START_DATE = "2999-01-01";
  assert.deepEqual((await call("GET", "/ratings/summary")).json.places, {});
  delete process.env.RATINGS_START_DATE;
  step("reviews older than two years, or from before the start date, do not count");

  const removed = await call("DELETE", "/ratings/hampi", null, people[4].token);
  assert.deepEqual(removed.json.place.comfort, { count: 4, index: null, questions: {}, womenSolo: null });
  assert.equal(deleteAccountById("person-0"), true);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM comfort_reviews WHERE user_id = 'person-0'").get().n, 0);
  assert.equal((await place("hampi")).comfort.count, 3);
  step("removing a review, or the account, removes its answers and the index updates");

  server.close();
  db.close();
  for (const f of [process.env.SQLITE_PATH, `${process.env.SQLITE_PATH}-wal`, `${process.env.SQLITE_PATH}-shm`]) fs.rmSync(f, { force: true });
  console.log("All Comfort Index checks passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
