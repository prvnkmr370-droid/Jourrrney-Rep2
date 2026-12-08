/**
 * Where travellers' photos are kept (routes/photos.js).
 *
 * On the live server: the same private Backblaze bucket as the database backup, under jourrrney/photos/,
 * encrypted (AES-256-GCM, with a key made from BACKUP_ENCRYPTION_KEY) before they leave the server. For tests and
 * your own computer: set PHOTOS_DIR to a folder instead. With neither, traveller photos are switched off.
 *
 * The free storage plan limits downloads a day, and the database backup shares that allowance: if photos used it
 * up, the server could fail to bring the database back. So a photo is kept on the server's own disk once fetched,
 * and no more than PHOTO_FETCH_DAILY_CAP (500) are fetched from the bucket in a day.
 */
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const db = require("../db");
const { createClient } = require("./s3");
const { readConfig } = require("./backup");

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CACHED_FILES = 800;
const objectName = (id) => `jourrrney/photos/${id}.bin`;

/** Thrown when the day's allowance of downloads from storage is used up. */
class StorageBusy extends Error {}

const readIfThere = (file) =>
  fs.promises.readFile(file).catch((err) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });

function folderStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const file = (id) => path.join(dir, `${id}.jpg`);
  return {
    put: (id, bytes) => fs.promises.writeFile(file(id), bytes),
    get: (id) => readIfThere(file(id)),
    remove: (id) => fs.promises.rm(file(id), { force: true }),
  };
}

function bucketStore(config) {
  const client = createClient(config);
  const key = crypto.scryptSync(config.encryptionKey, "jourrrney-photos-v1", 32);
  const cap = Number(process.env.PHOTO_FETCH_DAILY_CAP) || 500;
  const cacheDir = path.join(os.tmpdir(), "jourrrney-photos");
  const cached = (id) => path.join(cacheDir, `${id}.jpg`);
  let fetched = []; // times of downloads from the bucket in the last day
  const underway = new Map(); // id -> the download in progress, so a popular photo is fetched once

  // The photo's own name is part of what is checked, so one stored file cannot be passed off as another.
  const seal = (id, plain) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]);
  };
  const unseal = (id, sealed) => {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, sealed.subarray(0, 12));
    decipher.setAAD(Buffer.from(id));
    decipher.setAuthTag(sealed.subarray(12, 28));
    return Buffer.concat([decipher.update(sealed.subarray(28)), decipher.final()]);
  };

  async function keep(id, bytes) {
    try {
      await fs.promises.mkdir(cacheDir, { recursive: true });
      if ((await fs.promises.readdir(cacheDir)).length >= MAX_CACHED_FILES) {
        await fs.promises.rm(cacheDir, { recursive: true, force: true });
        await fs.promises.mkdir(cacheDir, { recursive: true });
      }
      await fs.promises.writeFile(cached(id), bytes);
    } catch {
      // the cache is only a saving: a full disk must not stop a photo being shown
    }
  }

  async function download(id) {
    const now = Date.now();
    fetched = fetched.filter((t) => now - t < DAY_MS);
    if (fetched.length >= cap) throw new StorageBusy("today's allowance of photo downloads is used up");
    fetched.push(now);
    const sealed = await client.get(objectName(id));
    if (!sealed) return null;
    const bytes = unseal(id, sealed);
    await keep(id, bytes);
    return bytes;
  }

  return {
    async put(id, bytes) {
      await client.put(objectName(id), seal(id, bytes));
      await keep(id, bytes);
    },
    async get(id) {
      const here = await readIfThere(cached(id));
      if (here) return here;
      if (!underway.has(id)) underway.set(id, download(id).finally(() => underway.delete(id)));
      return underway.get(id);
    },
    async remove(id) {
      await fs.promises.rm(cached(id), { force: true });
      await client.remove(objectName(id));
    },
  };
}

let store; // undefined = not worked out yet; null = nowhere to keep photos

function getStore() {
  if (store !== undefined) return store;
  const dir = (process.env.PHOTOS_DIR || "").trim();
  if (dir) return (store = folderStore(dir));
  try {
    const config = readConfig();
    return (store = config ? bucketStore(config) : null);
  } catch {
    return (store = null); // backup.js already says what is wrong with the settings
  }
}

let emptying = null;
/**
 * Deletes the files listed in photo_trash. A file is listed in the same step that removes its photo from the
 * database, so if storage is unreachable it is deleted later instead of being forgotten.
 */
function emptyTrash() {
  const current = getStore();
  if (!current) return Promise.resolve();
  if (emptying) return emptying.then(emptyTrash); // whatever was listed meanwhile is picked up too
  const next = db.prepare("SELECT id FROM photo_trash LIMIT 50");
  const done = db.prepare("DELETE FROM photo_trash WHERE id = ?");
  emptying = (async () => {
    for (let rows = next.all(); rows.length; rows = next.all()) {
      for (const { id } of rows) {
        await current.remove(id);
        done.run(id);
      }
    }
  })()
    .catch((err) => console.error(`[photos] could not delete a file yet, will try again: ${err.message}`))
    .finally(() => {
      emptying = null;
    });
  return emptying;
}

// bucketStore is exported for scripts/test-photos.js.
module.exports = { getStore, emptyTrash, StorageBusy, bucketStore };
