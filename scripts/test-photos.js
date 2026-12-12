/**
 * Checks travellers' photos (routes/photos.js, routes/moderate.js) end to end on a throwaway SQLite file and a
 * throwaway folder, with stand-ins on this machine for the email and storage services. Nothing leaves it:
 *
 *   node scripts/test-photos.js
 */
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const assert = require("node:assert/strict");

const root = fs.mkdtempSync(path.join(os.tmpdir(), "journey-photos-test-"));
const folder = path.join(root, "pictures");
process.env.SQLITE_PATH = path.join(root, "data.sqlite");
process.env.PHOTOS_DIR = folder;
process.env.JWT_SECRET = "test-secret";
process.env.EMAIL_FROM = "Jourrrney <login@example.test>";
process.env.NODE_ENV = "development";
process.env.EMAIL_DOMAIN_CHECK = "off"; // the addresses here are made up
process.env.RESEND_API_KEY = "re_test_key";
process.env.SUPPORT_EMAIL = "team@example.test";
process.env.PUBLIC_BASE_URL = "https://example.test";
const PASSWORD = "a long test password";
process.env.MODERATOR_PASSWORD = PASSWORD;
process.env.PHOTO_FETCH_DAILY_CAP = "1";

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

let n = 0;
const step = (name) => console.log(`ok ${++n} - ${name}`);
const settle = () => new Promise((r) => setTimeout(r, 150)); // for work started after a reply was sent
const files = () => (fs.existsSync(folder) ? fs.readdirSync(folder).sort() : []);

async function main() {
  const sharp = require("sharp");
  await new Promise((r) => provider.listen(0, "127.0.0.1", r));
  process.env.RESEND_API_URL = `http://127.0.0.1:${provider.address().port}/emails`;

  const db = require("../src/db");
  const { deleteAccountById } = require("../src/lib/accountDeletion");
  const express = require("express");
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json({ limit: "8mb" }));
  app.use("/auth", require("../src/routes/auth"));
  app.use("/photos", require("../src/routes/photos"));
  app.use("/moderate", require("../src/routes/moderate"));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, p, body, token, from) => {
    const headers = { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(from ? { "X-Forwarded-For": from } : {}) };
    const r = await fetch(base + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get("content-type") || "";
    const bytes = Buffer.from(await r.arrayBuffer());
    return { status: r.status, headers: r.headers, bytes, json: type.includes("json") ? JSON.parse(bytes.toString("utf8")) : {} };
  };

  async function signUp(email, firstName) {
    const before = received.length;
    assert.equal((await call("POST", "/auth/request-code", { email, mode: "signup", firstName, lastName: "Tester", ageConfirmed: true })).status, 200);
    const code = received[before].subject.match(/^(\d{6}) /)[1];
    const vc = await call("POST", "/auth/verify-code", { email, code });
    assert.equal(vc.status, 200);
    return { token: vc.json.token, id: db.prepare("SELECT id FROM users WHERE email = ?").get(email).id };
  }

  const picture = (width = 800, height = 600, colour = "#2e6f95") => sharp({ create: { width, height, channels: 3, background: colour } });
  const small = (await picture().jpeg().toBuffer()).toString("base64");
  const add = (who, place, image = small, extra = {}) => call("POST", `/photos/${place}`, { image, accepted: true, ...extra }, who?.token);
  const listed = async (place = "hampi") => (await call("GET", `/photos/place/${place}`)).json.photos;
  const mine = async (who) => (await call("GET", "/photos/mine", null, who.token)).json.photos;

  const [asha, ben, cleo, dev] = [await signUp("asha@example.test", "Asha"), await signUp("ben@example.test", "Ben"), await signUp("cleo@example.test", "Cleo"), await signUp("dev@example.test", "Dev")];

  assert.deepEqual((await call("GET", "/photos/place/hampi")).json, { enabled: true, photos: [] });
  assert.equal((await call("GET", "/photos/place/atlantis")).status, 404);
  step("anyone can ask for a place's photos, and there are none to start with");

  assert.equal((await add(null, "hampi")).status, 401);
  assert.equal((await call("GET", "/photos/mine")).status, 401);
  assert.equal((await add(asha, "hampi", small, { accepted: false })).status, 400);
  assert.equal((await add(asha, "hampi", small, { accepted: "yes" })).status, 400);
  assert.equal((await add(asha, "atlantis")).status, 404);
  for (const bad of ["", "not base64 !!", Buffer.from("this is a text file").toString("base64"), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="900" height="900"/>').toString("base64"), (await picture(300, 900).jpeg().toBuffer()).toString("base64"), (await picture().gif().toBuffer()).toString("base64")]) {
    const r = await add(ben, "hampi", bad);
    assert.equal(r.status, 400, `${bad.slice(0, 20)} gave ${r.status}`);
  }
  assert.equal((await add(asha, "hampi", "A".repeat(8 * 1000 * 1000 + 4))).status, 413);
  assert.equal(files().length, 0);
  step("adding one needs sign-in, agreement to the rules, a real place and a real, large enough picture");

  const detailed = await picture(2400, 1800)
    .withExif({ IFD0: { Make: "TestPhone", Artist: "Hidden Name" } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const before = await sharp(detailed).metadata();
  assert.ok(before.exif && before.exif.includes("TestPhone") && before.orientation === 6, "the test picture should carry hidden details");
  const sent = await add(asha, "hampi", `data:image/jpeg;base64,${detailed.toString("base64")}`);
  assert.equal(sent.status, 201, JSON.stringify(sent.json));
  const first = sent.json.photo;
  assert.deepEqual([first.status, first.placeId, first.width, first.height], ["pending", "hampi", 1200, 1600]);
  const kept = fs.readFileSync(path.join(folder, `${first.id}.jpg`));
  const after = await sharp(kept).metadata();
  assert.equal(after.exif, undefined);
  assert.ok(!kept.includes("TestPhone") && !kept.includes("Hidden Name"));
  step("the copy kept is smaller, the right way up and carries no hidden details");

  assert.deepEqual(await listed(), []);
  assert.equal((await call("GET", `/photos/file/${first.id}.jpg`)).status, 404);
  assert.equal((await call("GET", `/photos/file/${first.id}.jpg?key=9999999999.${"0".repeat(32)}`)).status, 404);
  const seen = await call("GET", first.url);
  assert.deepEqual([seen.status, seen.headers.get("content-type"), seen.headers.get("cache-control")], [200, "image/jpeg", "private, no-store"]);
  assert.equal((await mine(asha)).length, 1);
  assert.deepEqual(await mine(ben), []);
  await settle();
  const notice = received.filter((m) => m.to?.[0] === "team@example.test");
  assert.equal(notice.length, 1);
  assert.match(notice[0].text, /Waiting for review: 1[\s\S]*https:\/\/example\.test\/moderate/);
  step("until it is approved only its owner can see it, and the team is told it is waiting");

  const page = await call("GET", "/moderate");
  const html = page.bytes.toString("utf8");
  const nonce = /script-src 'nonce-([^']+)'/.exec(page.headers.get("content-security-policy"))[1];
  assert.ok(html.includes(`<script nonce="${nonce}">`) && page.headers.get("x-frame-options") === "DENY");
  assert.ok(!html.includes("innerHTML") && !/ style="/.test(html));
  new Function(html.split(`<script nonce="${nonce}">`)[1].split("</script>")[0]); // the page's script is well formed
  assert.equal((await call("GET", "/moderate/queue")).status, 401);
  assert.equal((await call("GET", "/moderate/queue", null, asha.token)).status, 401);
  assert.equal((await call("POST", `/moderate/photos/${first.id}`, { action: "approve" }, asha.token)).status, 401);
  const signedIn = await call("POST", "/moderate/sign-in", { password: PASSWORD });
  assert.equal(signedIn.status, 200);
  const mod = signedIn.json.token;
  assert.equal((await call("GET", "/photos/mine", null, mod)).status, 401);
  step("only the moderator password opens the review queue; app sign-ins and moderator sign-ins don't mix");

  const queue = async () => (await call("GET", "/moderate/queue", null, mod)).json;
  const decide = (id, body) => call("POST", `/moderate/photos/${id}`, body, mod);
  let q = await queue();
  assert.deepEqual([q.waiting.length, q.reported.length, q.live.length, q.blocked.length], [1, 0, 0, 0]);
  assert.deepEqual([q.waiting[0].place, q.waiting[0].by], ["Hampi", "Asha Tester"]);
  assert.equal((await call("GET", q.waiting[0].url)).status, 200);
  assert.equal((await decide(first.id, { action: "approve" })).status, 200);
  const [shown] = await listed();
  assert.deepEqual(Object.keys(shown).sort(), ["by", "date", "height", "id", "uploader", "url", "width"]);
  assert.equal(shown.by, "Asha");
  assert.ok(!JSON.stringify(shown).includes(asha.id) && !JSON.stringify(shown).includes("example.test"));
  const open = await call("GET", shown.url);
  assert.deepEqual([open.status, open.headers.get("cache-control")], [200, "private, max-age=86400"]);
  assert.ok(open.bytes.equals(kept));
  step("once approved, everyone sees it with the first name only");

  const report = (id, body, who, from) => call("POST", `/photos/${id}/report`, body, who?.token, from);
  assert.equal((await report(first.id, { reason: "nonsense" })).status, 400);
  assert.equal((await report(first.id, { reason: "people", about: "everything" })).status, 400);
  assert.equal((await report(first.id, { reason: "people" }, asha)).status, 400);
  assert.equal((await report("0".repeat(32), { reason: "people" })).status, 404);
  assert.equal((await report(first.id, { reason: "people" }, ben)).status, 201);
  assert.equal((await report(first.id, { reason: "offensive" }, ben)).status, 201); // the same person counts once
  assert.equal((await report(first.id, { reason: "people", about: "person" }, null, "203.0.113.7")).status, 201);
  assert.equal((await listed()).length, 1);
  assert.equal((await queue()).reported.length, 1);
  assert.equal((await report(first.id, { reason: "other" }, cleo)).status, 201);
  assert.deepEqual(await listed(), []);
  assert.equal((await call("GET", shown.url)).status, 404);
  assert.ok(!JSON.stringify(db.prepare("SELECT * FROM photo_reports").all()).includes("203.0.113.7"));
  await settle();
  assert.equal(received.filter((m) => /was reported/.test(m.subject)).length, 1);
  assert.equal((await decide(first.id, { action: "approve" })).status, 200);
  assert.equal((await listed()).length, 1);
  assert.equal((await queue()).reported.length, 0);
  step("reports reach the moderator; three people hide a photo until the moderator keeps or removes it");

  assert.equal((await decide(first.id, { action: "reject" })).status, 400);
  assert.equal((await decide(first.id, { action: "reject", reason: "blocked" })).status, 400);
  assert.equal((await decide(first.id, { action: "reject", reason: "constructor" })).status, 400);
  assert.equal((await decide(first.id, { action: "reject", reason: "mostlypeople" })).status, 200);
  await settle();
  assert.deepEqual(await listed(), []);
  assert.deepEqual((await mine(asha)).map((p) => [p.status, p.reason, p.url]), [["rejected", "It's mainly of people. Please send one where the place fills most of the picture.", undefined]]);
  assert.deepEqual(files(), []);
  assert.equal((await decide(first.id, { action: "approve" })).status, 404);
  step("a turned-down photo is deleted, and its sender is told why");

  const waiting = [];
  for (let i = 0; i < 5; i++) waiting.push((await add(ben, "hampi")).json.photo);
  assert.equal((await add(ben, "hampi")).status, 429);
  assert.equal((await call("DELETE", `/photos/${waiting[0].id}`, null, cleo.token)).status, 404);
  assert.equal((await call("DELETE", `/photos/${waiting[0].id}`)).status, 401);
  assert.equal((await call("DELETE", `/photos/${waiting[0].id}`, null, ben.token)).status, 200);
  await settle();
  assert.equal(files().length, 4);
  step("no more than five can wait per person, and people can remove only their own");

  await decide(waiting[1].id, { action: "approve" });
  assert.equal((await call("POST", `/moderate/photos/${waiting[2].id}/block`, {}, mod)).status, 200);
  await settle();
  assert.deepEqual(await listed(), []);
  assert.deepEqual(files(), []);
  assert.ok((await mine(ben)).every((p) => p.status === "rejected"));
  assert.equal((await add(ben, "hampi")).status, 403);
  q = await queue();
  assert.deepEqual(q.blocked.map((p) => p.name), ["Ben Tester"]);
  assert.equal((await call("POST", "/moderate/unblock", { code: "nobody" }, mod)).status, 404);
  assert.equal((await call("POST", "/moderate/unblock", { code: q.blocked[0].code }, mod)).status, 200);
  assert.equal((await add(ben, "coorg")).status, 201);
  step("blocking someone takes all their photos down and stops more, and can be undone");

  const hers = (await add(cleo, "hampi")).json.photo;
  await decide(hers.id, { action: "approve" });
  const his = (await add(dev, "hampi")).json.photo;
  await decide(his.id, { action: "approve" });
  await report(his.id, { reason: "other" }, cleo);
  await report(hers.id, { reason: "other" }, dev);
  assert.equal(deleteAccountById(cleo.id), true);
  await settle();
  assert.ok(!files().includes(`${hers.id}.jpg`) && files().includes(`${his.id}.jpg`));
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM place_photos WHERE user_id = ?").get(cleo.id).n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM photo_reports").get().n, 0);
  assert.deepEqual((await listed()).map((p) => p.by), ["Dev"]);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM photo_trash").get().n, 0);
  step("deleting an account removes the person's photos, their pictures and their reports");

  process.env.MODERATOR_PASSWORD = "too short";
  assert.deepEqual((await call("GET", "/photos/place/hampi")).json, { enabled: false, photos: [] });
  assert.equal((await call("GET", `/photos/file/${his.id}.jpg`)).status, 404);
  assert.equal((await add(dev, "hampi")).status, 503);
  assert.equal((await call("POST", "/moderate/sign-in", { password: "too short" })).status, 503);
  assert.equal((await call("GET", "/moderate/queue", null, mod)).status, 503);
  assert.match((await call("GET", "/moderate")).bytes.toString("utf8"), /switched off/);
  process.env.MODERATOR_PASSWORD = "another long test password";
  assert.equal((await call("GET", "/moderate/queue", null, mod)).status, 401);
  process.env.MODERATOR_PASSWORD = PASSWORD;
  assert.equal((await call("DELETE", `/photos/${his.id}`, null, dev.token)).status, 200);
  step("without a good moderator password photos are off, and changing it signs the moderator out");

  const guess = (password, from) => call("POST", "/moderate/sign-in", { password }, null, from);
  for (let i = 0; i < 5; i++) assert.equal((await guess("wrong", "198.51.100.9")).status, 401);
  assert.equal((await guess(PASSWORD, "198.51.100.9")).status, 429);
  assert.equal((await guess(PASSWORD, "198.51.100.10")).status, 200);
  step("five wrong passwords lock that address out for a while");

  // The live server's storage: the bucket holds only encrypted copies, and downloads from it are rationed.
  const objects = new Map();
  const bucket = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "PUT") { objects.set(req.url, Buffer.concat(chunks)); return res.end(); }
      if (req.method === "DELETE") { objects.delete(req.url); res.writeHead(204); return res.end(); }
      if (!objects.has(req.url)) { res.writeHead(404); return res.end("<Error><Code>NoSuchKey</Code></Error>"); }
      res.end(objects.get(req.url));
    });
  });
  await new Promise((r) => bucket.listen(0, "127.0.0.1", r));
  const { bucketStore, StorageBusy } = require("../src/lib/photoStore");
  const store = bucketStore({ endpoint: `http://127.0.0.1:${bucket.address().port}`, region: "us-east-005", bucket: "test", keyId: "id", secret: "secret", encryptionKey: crypto.randomBytes(32).toString("base64") });
  const [one, two] = [crypto.randomBytes(16).toString("hex"), crypto.randomBytes(16).toString("hex")];
  const forget = (id) => fs.rmSync(path.join(os.tmpdir(), "jourrrney-photos", `${id}.jpg`), { force: true });
  await store.put(one, kept);
  await store.put(two, kept);
  const held = objects.get(`/test/jourrrney/photos/${one}.bin`);
  assert.ok(held && !held.includes(kept.subarray(100, 200)) && held.length === kept.length + 28);
  assert.ok((await store.get(one)).equals(kept));
  forget(one);
  forget(two);
  assert.ok((await store.get(one)).equals(kept)); // fetched from the bucket and unlocked
  assert.ok((await store.get(one)).equals(kept)); // now from the server's own copy
  await assert.rejects(store.get(two), StorageBusy);
  await store.remove(one);
  await store.remove(two);
  assert.equal(objects.size, 0);
  bucket.close();
  step("in the storage bucket pictures are encrypted, and downloads from it are limited each day");

  server.close();
  provider.close();
  console.log(`\nAll ${n} checks passed.`);
}

main()
  .then(() => 0)
  .catch((err) => {
    console.error(err);
    return 1;
  })
  .then((code) => {
    fs.rmSync(root, { recursive: true, force: true });
    process.exit(code);
  });
