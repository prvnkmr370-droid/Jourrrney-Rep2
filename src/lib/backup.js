/**
 * Keeping the database on a host that throws its files away (Render's free plan).
 *
 * Every restart, spin-down or deploy there starts from an empty disk. So before the server opens the database it
 * downloads the latest backup from an S3-compatible bucket (Backblaze B2's free 10 GB is far more than enough),
 * and while running it uploads a fresh copy a few seconds after anything changes, and once more when told to stop.
 * Copies are compressed and encrypted (AES-256-GCM) with BACKUP_ENCRYPTION_KEY before they leave the server, so
 * the storage company cannot read them. Without that key a copy cannot be read by anyone: keep it safe.
 *
 * In the bucket, under jourrrney/:
 *   latest.bin              the newest copy, restored at start
 *   daily/YYYY-MM-DD.bin    the last copy of each of the past 7 days (scripts/restore-backup.js reads these)
 *   state.json              which server may write, and the dates of the daily copies (no personal data)
 *
 * Safety rules:
 *  - If a copy should exist but cannot be read (storage unreachable, wrong key, damaged file), the server refuses
 *    to start, so it can never replace good data with an empty database. During a deploy Render then keeps the
 *    old version running.
 *  - Only the newest server writes. An older one, still running during a deploy, stops as soon as it sees the
 *    newer one. Changes made in the seconds while one server takes over from another can be lost.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const crypto = require("node:crypto");
const Database = require("better-sqlite3");
const { createClient } = require("./s3");

const SETTINGS = ["BACKUP_S3_ENDPOINT", "BACKUP_S3_BUCKET", "BACKUP_S3_KEY_ID", "BACKUP_S3_SECRET", "BACKUP_ENCRYPTION_KEY"];
const LATEST = "jourrrney/latest.bin";
const STATE = "jourrrney/state.json";
const daily = (day) => `jourrrney/daily/${day}.bin`;
const DAYS_KEPT = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Save at least this often while running, even with no change, so old daily copies are deleted on time. */
const REFRESH_MS = DAY_MS / 2;
const MAGIC = Buffer.from("JRNYBK1\n");

/** null when backups are not set up at all; throws when they are only partly or wrongly set up. */
function readConfig(env = process.env) {
  const value = (name) => (env[name] || "").trim();
  const present = SETTINGS.filter(value);
  if (present.length === 0) return null;
  const missing = SETTINGS.filter((name) => !value(name));
  if (missing.length) throw new Error(`backups are only partly set up. Missing: ${missing.join(", ")}`);
  let endpoint = value("BACKUP_S3_ENDPOINT").replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(endpoint)) endpoint = `https://${endpoint}`;
  const url = new URL(endpoint);
  // Plain http is only for the test's stand-in store on this machine.
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("BACKUP_S3_ENDPOINT must start with https://");
  const region = value("BACKUP_S3_REGION") || url.hostname.match(/^s3\.([a-z0-9-]+)\.backblazeb2\.com$/i)?.[1];
  if (!region) throw new Error("set BACKUP_S3_REGION: it could not be read from BACKUP_S3_ENDPOINT");
  if (value("BACKUP_ENCRYPTION_KEY").length < 32) throw new Error("BACKUP_ENCRYPTION_KEY must be at least 32 characters. Make one with: openssl rand -base64 32");
  return { endpoint, region, bucket: value("BACKUP_S3_BUCKET"), keyId: value("BACKUP_S3_KEY_ID"), secret: value("BACKUP_S3_SECRET"), encryptionKey: value("BACKUP_ENCRYPTION_KEY") };
}

const cipherKey = (secret) => crypto.scryptSync(secret, "jourrrney-backup-v1", 32);

function seal(plain, secret) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", cipherKey(secret), iv);
  const body = Buffer.concat([cipher.update(zlib.gzipSync(plain)), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), body]);
}

function unseal(sealed, secret) {
  const wrong = "the backup could not be opened: wrong BACKUP_ENCRYPTION_KEY, or a damaged file";
  if (sealed.length < MAGIC.length + 28 || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error(wrong);
  try {
    const iv = sealed.subarray(MAGIC.length, MAGIC.length + 12);
    const decipher = crypto.createDecipheriv("aes-256-gcm", cipherKey(secret), iv);
    decipher.setAuthTag(sealed.subarray(MAGIC.length + 12, MAGIC.length + 28));
    return zlib.gunzipSync(Buffer.concat([decipher.update(sealed.subarray(MAGIC.length + 28)), decipher.final()]));
  } catch {
    throw new Error(wrong);
  }
}

/** Writes the database bytes to `target`, but only once they have passed SQLite's own integrity check. */
function writeChecked(bytes, target) {
  const draft = `${target}.restoring`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(draft, bytes);
  try {
    const db = new Database(draft);
    const result = db.pragma("integrity_check", { simple: true });
    db.close();
    if (result !== "ok") throw new Error("the backup is damaged (it failed SQLite's integrity check)");
    for (const leftover of [`${target}-wal`, `${target}-shm`]) fs.rmSync(leftover, { force: true });
    fs.renameSync(draft, target);
  } finally {
    for (const file of [draft, `${draft}-wal`, `${draft}-shm`]) fs.rmSync(file, { force: true });
  }
}

async function retrying(task) {
  const pause = Number(process.env.BACKUP_RETRY_MS) || 3000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await task();
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, pause * attempt));
    }
  }
}

const instanceId = crypto.randomUUID();
const status = { enabled: false, ready: false, superseded: false, lastBackupAt: null, failing: false };
let config = null;
let client = null;
let startedAt = 0;
let saveNow = null;
let timer = null;

const readState = async () => {
  const bytes = await client.get(STATE);
  return bytes ? JSON.parse(bytes.toString("utf8")) : null;
};

/** Call before the database is opened. Throws if starting could lose data. */
async function restoreBeforeStart(dbPath) {
  config = readConfig();
  if (!config) return;
  client = createClient(config);
  status.enabled = true;
  const state = await retrying(readState);
  if (fs.existsSync(dbPath)) {
    console.log("[backup] this machine already has a database file; keeping it");
  } else {
    const latest = await retrying(() => client.get(LATEST));
    if (latest) {
      writeChecked(unseal(latest, config.encryptionKey), dbPath);
      console.log("[backup] database restored from the latest backup");
    } else if (state) {
      throw new Error("the bucket has backup records but latest.bin is missing. Restore a daily copy first (scripts/restore-backup.js)");
    } else {
      console.log("[backup] no backup yet: starting with an empty database");
    }
  }
  startedAt = Date.now();
  status.ready = true;
}

/** One upload. false when a newer server has taken over. */
async function upload(db) {
  const state = await readState();
  if (state && state.instanceId !== instanceId && state.startedAt > startedAt) {
    status.superseded = true;
    clearInterval(timer);
    console.warn("[backup] a newer server has taken over; this one has stopped saving backups");
    return false;
  }
  const copy = path.join(os.tmpdir(), `jourrrney-backup-${instanceId}.sqlite`);
  let sealed;
  try {
    await db.backup(copy); // SQLite's own consistent copy, safe while the server is writing
    sealed = seal(fs.readFileSync(copy), config.encryptionKey);
  } finally {
    fs.rmSync(copy, { force: true });
  }
  const today = new Date().toISOString().slice(0, 10);
  const oldest = new Date(Date.now() - (DAYS_KEPT - 1) * DAY_MS).toISOString().slice(0, 10);
  await client.put(LATEST, sealed);
  await client.put(daily(today), sealed);
  const days = new Set([...(state?.snapshots ?? []), today]);
  for (const day of [...days]) {
    if (day < oldest) {
      await client.remove(daily(day));
      days.delete(day);
    }
  }
  await client.put(STATE, Buffer.from(JSON.stringify({ instanceId, startedAt, snapshots: [...days].sort() })));
  return true;
}

/** Call once the server is listening: saves a copy now, then whenever something has changed. */
function startBackups(db) {
  if (!status.enabled) return;
  if (!status.ready) {
    console.warn("[backup] OFF: start the server with `npm start`, which restores the backup first");
    return;
  }
  const changes = db.prepare("SELECT total_changes() AS n");
  let saved = -1; // so the first check always saves
  let running = null;
  let savedAt = 0;
  saveNow = () => {
    if (running) return running;
    const now = changes.get().n;
    if (status.superseded || (now === saved && Date.now() - savedAt < REFRESH_MS)) return Promise.resolve();
    running = upload(db)
      .then((done) => {
        if (!done) return;
        saved = now;
        savedAt = Date.now();
        status.failing = false;
        status.lastBackupAt = new Date().toISOString();
      })
      .catch((err) => {
        status.failing = true;
        console.error(`[backup] could not save a copy, will try again: ${err.message}`);
      })
      .finally(() => {
        running = null;
      });
    return running;
  };
  void saveNow();
  timer = setInterval(saveNow, Number(process.env.BACKUP_INTERVAL_MS) || 5000);
  timer.unref();
}

/** Before the process ends: finish any upload, then save whatever changed since. */
async function flush() {
  if (!saveNow) return;
  clearInterval(timer);
  await saveNow();
  await saveNow();
}

/** For GET /health/database: no personal data and no storage details. */
const backupStatus = () => ({ enabled: status.enabled, lastBackupAt: status.lastBackupAt, failing: status.failing, replacedByNewerServer: status.superseded });

module.exports = { SETTINGS, LATEST, STATE, daily, readConfig, seal, unseal, writeChecked, restoreBeforeStart, startBackups, flush, backupStatus };
