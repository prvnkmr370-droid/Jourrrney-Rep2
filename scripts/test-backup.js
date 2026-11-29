/**
 * Checks the free database backup (src/lib/backup.js) by running the real server against a stand-in storage service
 * on this machine, throwing its disk away between runs as Render's free plan does. Nothing leaves this machine:
 *
 *   node scripts/test-backup.js
 */
const http = require("node:http");
const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn, execFile } = require("node:child_process");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { sign } = require("../src/lib/s3");
const { unseal, seal, LATEST, STATE, daily } = require("../src/lib/backup");

const KEY_ID = "005testkeyid", SECRET = "K005testSecretKey/with+chars", REGION = "us-east-005", BUCKET = "jourrrney-test";
const PASSPHRASE = crypto.randomBytes(32).toString("base64");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "journey-backup-test-"));

/* ---- a stand-in storage service that checks every signature ---- */
const objects = new Map();
let refuseAll = false;
let badSignatures = 0;
const store = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks);
    const when = String(req.headers["x-amz-date"] || "").replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
    const expected = sign({ method: req.method, url: `http://${req.headers.host}${req.url}`, body, keyId: KEY_ID, secret: SECRET, region: REGION, date: new Date(when) });
    if (expected.authorization !== req.headers.authorization || req.headers["x-amz-content-sha256"] !== crypto.createHash("sha256").update(body).digest("hex")) {
      badSignatures++;
      res.writeHead(403); return res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
    }
    if (refuseAll) { res.writeHead(403); return res.end("<Error><Code>AccessDenied</Code></Error>"); }
    const key = decodeURIComponent(req.url.slice(`/${BUCKET}/`.length));
    if (req.method === "PUT") { objects.set(key, body); res.writeHead(200); return res.end(); }
    if (req.method === "DELETE") { objects.delete(key); res.writeHead(204); return res.end(); }
    if (!objects.has(key)) { res.writeHead(404); return res.end("<Error><Code>NoSuchKey</Code></Error>"); }
    res.writeHead(200); res.end(objects.get(key));
  });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 15000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await sleep(100); }
  throw new Error(`timed out waiting for ${what}`);
}

let nextPort = 4720;
const running = new Set();
/** Starts the real server (`npm start`) with the given database file; resolves when it answers or has exited. */
async function start(db, overrides = {}) {
  const port = nextPort++;
  const env = {
    ...process.env, PORT: String(port), SQLITE_PATH: db, NODE_ENV: "development", RENDER: "", JWT_SECRET: "backup-test",
    RESEND_API_KEY: "", BREVO_API_KEY: "", RATINGS_START_DATE: "",
    BACKUP_S3_ENDPOINT: `http://127.0.0.1:${store.address().port}`, BACKUP_S3_REGION: REGION, BACKUP_S3_BUCKET: BUCKET,
    BACKUP_S3_KEY_ID: KEY_ID, BACKUP_S3_SECRET: SECRET, BACKUP_ENCRYPTION_KEY: PASSPHRASE,
    BACKUP_INTERVAL_MS: "250", BACKUP_RETRY_MS: "50", ...overrides,
  };
  const child = spawn(process.execPath, [path.join(__dirname, "..", "src", "start.js")], { env, stdio: ["ignore", "pipe", "pipe"] });
  const server = { child, log: "", exit: null, base: `http://127.0.0.1:${port}` };
  running.add(server);
  child.stdout.on("data", (d) => (server.log += d));
  child.stderr.on("data", (d) => (server.log += d));
  server.done = new Promise((resolve) => child.on("exit", (code) => { server.exit = code; running.delete(server); resolve(code); }));
  await until(async () => server.exit !== null || (await fetch(`${server.base}/health`).then((r) => r.ok, () => false)), "the server to start or give up");
  return server;
}
const stop = async (server) => { server.child.kill("SIGTERM"); return server.done; };
const call = async (server, method, p, body, token) => {
  const r = await fetch(server.base + p, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function signIn(server, email, create) {
  const rc = await call(server, "POST", "/auth/request-code", create ? { email, mode: "signup", firstName: "Bina", lastName: "Backup", ageConfirmed: true } : { email, mode: "signin" });
  assert.equal(rc.status, 200, JSON.stringify(rc.json));
  const vc = await call(server, "POST", "/auth/verify-code", { email, code: rc.json.devCode });
  assert.equal(vc.status, 200);
  return vc.json.token;
}
const health = async (server) => (await call(server, "GET", "/health/database")).json;
/** What the newest copy in storage holds. */
function inBackup(sql) {
  const file = path.join(root, `peek-${crypto.randomUUID()}.sqlite`);
  fs.writeFileSync(file, unseal(objects.get(LATEST), PASSPHRASE));
  const db = new Database(file);
  try { return db.prepare(sql).all(); } finally { db.close(); for (const f of [file, `${file}-wal`, `${file}-shm`]) fs.rmSync(f, { force: true }); }
}
const backedUp = (sql, count, what) => until(() => objects.has(LATEST) && inBackup(sql).length === count, what);
const disk = (name) => path.join(root, name, "data.sqlite"); // a fresh folder = a thrown-away disk
const fingerprint = () => [...objects].map(([k, v]) => `${k}:${crypto.createHash("sha256").update(v).digest("hex")}`).sort().join("\n");

let n = 0;
const step = (m) => console.log(`ok ${++n} - ${m}`);

/** curl signs requests itself (--aws-sigv4): an independent implementation to compare ours with. */
async function agreesWithCurl() {
  let seen;
  const probe = http.createServer((req, res) => { seen = { method: req.method, url: req.url, headers: req.headers }; req.resume(); req.on("end", () => res.end()); });
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${probe.address().port}/${BUCKET}/jourrrney/daily/2027-01-15.bin`;
  const body = "a pretend backup";
  const hash = crypto.createHash("sha256").update(body).digest("hex");
  await new Promise((resolve, reject) => execFile("curl", ["-s", "--aws-sigv4", `aws:amz:${REGION}:s3`, "--user", `${KEY_ID}:${SECRET}`, "-X", "PUT", "-H", `x-amz-content-sha256: ${hash}`, "--data-binary", body, url], (err) => (err ? reject(err) : resolve())));
  probe.close();
  const names = seen.headers.authorization.match(/SignedHeaders=([^,]+)/)[1].split(";");
  const extra = Object.fromEntries(names.filter((h) => !["host", "x-amz-content-sha256", "x-amz-date"].includes(h)).map((h) => [h, seen.headers[h]]));
  const when = seen.headers["x-amz-date"].replace(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/, "$1-$2-$3T$4:$5:$6Z");
  const ours = sign({ method: "PUT", url, headers: extra, body: Buffer.from(body), keyId: KEY_ID, secret: SECRET, region: REGION, date: new Date(when) });
  const signature = (a) => a.match(/Signature=([0-9a-f]{64})/)[1];
  assert.equal(signature(ours.authorization), signature(seen.headers.authorization));
}

async function main() {
  await new Promise((r) => store.listen(0, "127.0.0.1", r));

  await agreesWithCurl();
  step("our request signature matches the one curl computes");

  const plain = await start(disk("plain"), { BACKUP_S3_ENDPOINT: "", BACKUP_S3_REGION: "", BACKUP_S3_BUCKET: "", BACKUP_S3_KEY_ID: "", BACKUP_S3_SECRET: "", BACKUP_ENCRYPTION_KEY: "" });
  assert.deepEqual((await health(plain)).backup, { enabled: false, lastBackupAt: null, failing: false, replacedByNewerServer: false });
  assert.equal(await stop(plain), 0);
  assert.equal(objects.size, 0);
  step("without backup settings the server runs as before and sends nothing");

  for (const [overrides, says] of [[{ BACKUP_S3_SECRET: "" }, /partly set up\. Missing: BACKUP_S3_SECRET/], [{ BACKUP_ENCRYPTION_KEY: "too-short" }, /at least 32 characters/], [{ BACKUP_S3_ENDPOINT: "http://example.com" }, /https/]]) {
    const bad = await start(disk("bad"), overrides);
    assert.equal(bad.exit, 1);
    assert.match(bad.log, says);
  }
  assert.ok(!fs.existsSync(disk("bad")) && objects.size === 0);
  step("half-finished or unsafe settings stop the server with a plain reason");

  const first = await start(disk("one"));
  assert.match(first.log, /no backup yet/);
  await until(() => objects.has(LATEST) && objects.has(STATE), "the first copy");
  const token = await signIn(first, "bina@example.test", true);
  assert.equal((await call(first, "PUT", "/ratings/hampi", { stars: 5, visited: true }, token)).status, 200);
  await backedUp("SELECT * FROM place_ratings", 1, "the rating to be saved");
  assert.deepEqual(inBackup("SELECT email FROM users"), [{ email: "bina@example.test" }]);
  assert.ok(!objects.get(LATEST).includes("bina@example.test") && !objects.get(LATEST).includes("SQLite format"));
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(objects.has(daily(today)));
  assert.ok(!objects.get(STATE).toString().includes("bina"));
  await until(async () => (await health(first)).backup.lastBackupAt, "the health page to show a save");
  const born = (await health(first)).createdAt;
  step("changes are saved within moments, encrypted, with a copy for today");

  assert.equal(await stop(first), 0);
  fs.rmSync(path.join(root, "one"), { recursive: true });
  const second = await start(disk("two"));
  assert.match(second.log, /restored from the latest backup/);
  await signIn(second, "bina@example.test", false);
  assert.equal((await call(second, "GET", "/ratings/summary")).json.places.hampi.count, 1);
  const after = await health(second);
  assert.deepEqual([after.createdAt, after.serverStarts], [born, 2]);
  step("after the disk is thrown away, the account and rating come back");
  await stop(second);

  const slow = await start(disk("three"), { BACKUP_INTERVAL_MS: "600000" });
  await until(async () => (await health(slow)).backup.lastBackupAt, "the start-up save");
  const lateToken = await signIn(slow, "late@example.test", true);
  await call(slow, "PUT", "/ratings/goa", { stars: 3, visited: true }, lateToken);
  assert.equal(inBackup("SELECT * FROM place_ratings").length, 1);
  assert.equal(await stop(slow), 0);
  assert.equal(inBackup("SELECT * FROM place_ratings").length, 2);
  step("a change made just before the server is stopped is saved on the way out");

  const old = ["2020-01-01", "2020-01-02"];
  const state = JSON.parse(objects.get(STATE));
  objects.set(STATE, Buffer.from(JSON.stringify({ ...state, snapshots: [...old, ...state.snapshots] })));
  for (const day of old) objects.set(daily(day), Buffer.from("old"));
  const tidy = await start(disk("four"));
  await until(() => !objects.has(daily(old[0])) && !objects.has(daily(old[1])), "old daily copies to go");
  assert.ok(objects.has(daily(today)));
  await until(() => JSON.parse(objects.get(STATE)).snapshots.every((d) => !old.includes(d)), "the list to be tidied");
  await stop(tidy);
  step("daily copies older than a week are deleted");

  const good = new Map(objects);
  const restore = () => { objects.clear(); for (const [k, v] of good) objects.set(k, v); refuseAll = false; };
  const refusals = [
    ["a wrong encryption key", {}, { BACKUP_ENCRYPTION_KEY: crypto.randomBytes(32).toString("base64") }, /could not be opened/],
    ["a damaged copy", { damage: true }, {}, /could not be opened/],
    ["a copy that is not a database", { rubbish: true }, {}, /not a database|damaged/],
    ["storage that cannot be reached", {}, { BACKUP_S3_ENDPOINT: "http://127.0.0.1:1" }, /NOT STARTING/],
    ["storage that refuses the key", { refuse: true }, {}, /AccessDenied/],
    ["a missing latest copy", { lose: true }, {}, /latest\.bin is missing/],
  ];
  for (const [what, harm, overrides, says] of refusals) {
    restore();
    if (harm.damage) { const bytes = Buffer.from(objects.get(LATEST)); bytes[bytes.length - 5] ^= 1; objects.set(LATEST, bytes); }
    if (harm.rubbish) objects.set(LATEST, seal(Buffer.from("not a database at all, just text".repeat(40)), PASSPHRASE));
    if (harm.refuse) refuseAll = true;
    if (harm.lose) objects.delete(LATEST);
    const before = fingerprint();
    const server = await start(disk(`refused-${n}-${what.replace(/\W+/g, "-")}`), overrides);
    assert.equal(server.exit, 1, `${what}: ${server.log}`);
    assert.match(server.log, says, what);
    assert.equal(fingerprint(), before, `${what}: storage must be left alone`);
    assert.ok(!fs.existsSync(disk(`refused-${n}-${what.replace(/\W+/g, "-")}`)), `${what}: no database left behind`);
  }
  restore();
  step("it refuses to start, and changes nothing, when the backup cannot be trusted or reached");

  const older = await start(disk("older"));
  await until(async () => (await health(older)).backup.lastBackupAt, "the older server's save");
  const newer = await start(disk("newer"));
  await until(async () => (await health(newer)).backup.lastBackupAt, "the newer server's save");
  const newCopy = fingerprint();
  await signIn(older, "stale@example.test", true);
  await until(async () => (await health(older)).backup.replacedByNewerServer, "the older server to stand down");
  await sleep(700);
  assert.equal(fingerprint(), newCopy);
  assert.equal(await stop(older), 0);
  assert.equal(fingerprint(), newCopy);
  step("during a deploy the older server stops saving, so it cannot overwrite the newer one");
  await stop(newer);

  const kept = await start(disk("newer"));
  assert.match(kept.log, /already has a database file; keeping it/);
  await stop(kept);
  step("a database already on the machine is never replaced");

  const out = path.join(root, "restored.sqlite");
  const env = { ...process.env, BACKUP_S3_ENDPOINT: `http://127.0.0.1:${store.address().port}`, BACKUP_S3_REGION: REGION, BACKUP_S3_BUCKET: BUCKET, BACKUP_S3_KEY_ID: KEY_ID, BACKUP_S3_SECRET: SECRET, BACKUP_ENCRYPTION_KEY: PASSPHRASE };
  await new Promise((resolve, reject) => execFile(process.execPath, [path.join(__dirname, "restore-backup.js"), "--out", out, "--date", today], { env }, (err, so, se) => (err ? reject(new Error(se || err.message)) : resolve())));
  const copy = new Database(out, { readonly: true });
  assert.ok(copy.prepare("SELECT COUNT(*) AS n FROM users").get().n >= 1);
  copy.close();
  step("a day's copy can be fetched and opened with the restore script");

  assert.equal(badSignatures, 0);
  console.log(`\nall ${n} checks passed`);
}

main()
  .catch((err) => { console.error(err); for (const s of running) console.error(s.log.slice(-800)); process.exitCode = 1; })
  .finally(() => { for (const s of running) s.child.kill("SIGKILL"); store.close(); fs.rmSync(root, { recursive: true, force: true }); });
