/**
 * Photos travellers add to a place's page. NOTHING IS PUBLIC UNTIL A MODERATOR APPROVES IT (routes/moderate.js).
 *
 *   GET    /photos/place/:placeId   anyone      approved photos of a place, with the uploader's first name
 *   GET    /photos/file/<id>.jpg    anyone      the picture; one that is not public needs ?key= (owner, moderator)
 *   GET    /photos/mine             signed in   the person's own photos and what happened to each
 *   POST   /photos/:placeId         signed in   { image: base64, accepted: true }  adds a photo, to be reviewed
 *   DELETE /photos/:id              signed in   removes one's own photo
 *   POST   /photos/:id/report       anyone      { reason, about: "photo" | "person" }
 *
 * `accepted` is the person agreeing to the photo rules in the Terms, which Google Play requires before upload,
 * as it requires reporting; hiding another person's photos is done on the phone, using the `uploader` code.
 * Traveller photos are off (nothing listed, nothing accepted) unless photosOn(), see lib/photos.js.
 */
const crypto = require("node:crypto");
const express = require("express");
const db = require("../db");
const requireAuth = require("../middleware/requireAuth");
const optionalAuth = require("../middleware/optionalAuth");
const { getStore, emptyTrash, StorageBusy } = require("../lib/photoStore");
const { prepare, UnreadablePhoto } = require("../lib/photoImage");
const { HIDE_AFTER_REPORTS, TURNED_DOWN, photosOn, hmac, uploaderCode, viewKey, keyOpens, fileUrl, isPublic, firstName, tellModerator } = require("../lib/photos");
const PLACE_IDS = new Set(require("../data/destinationIds.json"));

const router = express.Router();

const MAX_BASE64 = 8 * 1000 * 1000; // about a 6 MB picture
const MAX_WAITING = 5; // per person
const MAX_PER_DAY = 10; // per person
const MAX_PER_PERSON = 100;
const MAX_QUEUE = 200; // everyone: more than one moderator can look through
const MAX_STORED_BYTES = 2 * 1024 * 1024 * 1024; // leaves most of the free 10 GB for the database backups
const MAX_REPORTS_PER_DAY = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const REPORT_REASONS = ["offensive", "people", "notmine", "wrongplace", "other"];
const OFF = "Adding photos isn't available just now.";
const GONE = "That photo is no longer there.";

const approvedFor = db.prepare(`
  SELECT p.id, p.user_id, p.width, p.height, p.created_at, u.first_name, u.name FROM place_photos p JOIN users u ON u.id = p.user_id
  WHERE p.destination_id = ? AND p.status = 'approved' AND (SELECT COUNT(*) FROM photo_reports r WHERE r.photo_id = p.id) < ${HIDE_AFTER_REPORTS}
  ORDER BY p.reviewed_at DESC, p.id LIMIT 30`);
const mineAll = db.prepare("SELECT * FROM place_photos WHERE user_id = ? ORDER BY created_at DESC, id");
const onePhoto = db.prepare("SELECT * FROM place_photos WHERE id = ?");
const blocked = db.prepare("SELECT 1 FROM photo_blocked_uploaders WHERE user_id = ?");
const waitingFor = db.prepare("SELECT COUNT(*) AS n FROM place_photos WHERE user_id = ? AND status = 'pending'");
const keptFor = db.prepare("SELECT COUNT(*) AS n FROM place_photos WHERE user_id = ?");
const queue = db.prepare("SELECT COUNT(*) AS n FROM place_photos WHERE status = 'pending'");
const storedBytes = db.prepare("SELECT COALESCE(SUM(bytes), 0) AS n FROM place_photos WHERE status != 'rejected'");
// Only for an account that still exists: it may have been deleted while the picture was being prepared.
const insert = db.prepare(`
  INSERT INTO place_photos (id, user_id, destination_id, width, height, bytes, rules_accepted_at)
  SELECT ?, id, ?, ?, ?, ?, datetime('now') FROM users WHERE id = ?`);
const toTrash = db.prepare("INSERT OR IGNORE INTO photo_trash (id) VALUES (?)");
const removeMine = db.transaction((id, userId) => {
  if (!db.prepare("DELETE FROM place_photos WHERE id = ? AND user_id = ?").run(id, userId).changes) return false;
  db.prepare("DELETE FROM photo_reports WHERE photo_id = ?").run(id);
  toTrash.run(id);
  return true;
});
const addReport = db.prepare("INSERT OR REPLACE INTO photo_reports (photo_id, reporter, user_id, about, reason) VALUES (?, ?, ?, ?, ?)");

/** Counts what someone has done in the last day. Kept in memory: a restart gives everyone a fresh day. */
function dailyLimit(max) {
  const seen = new Map();
  return (who) => {
    const now = Date.now();
    const recent = (seen.get(who) || []).filter((t) => now - t < DAY_MS);
    const over = recent.length >= max;
    if (!over) recent.push(now);
    seen.set(who, recent);
    return over;
  };
}
const tooManyUploads = dailyLimit(MAX_PER_DAY);
const tooManyReports = dailyLimit(MAX_REPORTS_PER_DAY);

/** A person's own photo, as they see it. A turned-down photo's picture has been deleted, so it has no address. */
const mineShape = (p) => ({
  id: p.id,
  placeId: p.destination_id,
  status: p.status,
  reason: p.status === "rejected" ? TURNED_DOWN[p.reason]?.note : undefined,
  url: p.status === "rejected" ? undefined : fileUrl(p.id, viewKey(p.id)),
  width: p.width,
  height: p.height,
});

router.get("/place/:placeId", (req, res) => {
  const id = req.params.placeId;
  if (!PLACE_IDS.has(id)) return res.status(404).json({ error: "We couldn't find that place." });
  res.set("Cache-Control", "no-cache");
  if (!photosOn()) return res.json({ enabled: false, photos: [] });
  const photos = approvedFor.all(id).map((p) => ({ id: p.id, url: fileUrl(p.id), width: p.width, height: p.height, by: firstName(p), uploader: uploaderCode(p.user_id), date: p.created_at.slice(0, 10) }));
  res.json({ enabled: true, photos });
});

router.get("/file/:name", async (req, res) => {
  const id = /^([a-f0-9]{32})\.jpg$/.exec(req.params.name)?.[1];
  const photo = id && onePhoto.get(id);
  if (!photo || !photosOn()) return res.status(404).json({ error: GONE });
  const open = isPublic(photo);
  if (!open && !keyOpens(id, req.query.key)) return res.status(404).json({ error: GONE });
  try {
    const bytes = await getStore().get(id);
    if (!bytes) return res.status(404).json({ error: GONE });
    res.set("Content-Type", "image/jpeg");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Cache-Control", open ? "private, max-age=86400" : "private, no-store");
    res.send(bytes);
  } catch (err) {
    if (!(err instanceof StorageBusy)) console.error(`[photos] could not read a photo: ${err.message}`);
    res.status(503).json({ error: "Photos can't be loaded just now." });
  }
});

router.get("/mine", requireAuth, (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({ enabled: photosOn(), photos: mineAll.all(req.userId).map(mineShape) });
});

router.post("/:placeId", requireAuth, async (req, res) => {
  const placeId = req.params.placeId;
  const { image, accepted } = req.body || {};
  if (!photosOn()) return res.status(503).json({ error: OFF });
  if (!PLACE_IDS.has(placeId)) return res.status(404).json({ error: "We couldn't find that place." });
  if (accepted !== true) return res.status(400).json({ error: "Please agree to the photo rules first." });
  if (blocked.get(req.userId)) return res.status(403).json({ error: "Adding photos has been switched off for your account. Contact us if you think this is a mistake." });
  if (waitingFor.get(req.userId).n >= MAX_WAITING) return res.status(429).json({ error: `You have ${MAX_WAITING} photos waiting for review. You can add more once they have been checked.` });
  if (keptFor.get(req.userId).n >= MAX_PER_PERSON) return res.status(429).json({ error: "You've added as many photos as we can keep for one person." });
  if (queue.get().n >= MAX_QUEUE || storedBytes.get().n >= MAX_STORED_BYTES) return res.status(503).json({ error: "We have a lot of photos to look through. Please try again in a few days." });

  if (typeof image !== "string" || !image) return res.status(400).json({ error: "Please choose a photo." });
  const base64 = image.replace(/^data:image\/[a-z+.-]+;base64,/i, "").replace(/\s+/g, "");
  if (base64.length > MAX_BASE64) return res.status(413).json({ error: "That photo is too large. Please choose a smaller one." });
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return res.status(400).json({ error: "We couldn't read that photo. Please choose another one." });
  if (tooManyUploads(req.userId)) return res.status(429).json({ error: "You've added a lot of photos today. Please try again tomorrow." });

  const id = crypto.randomBytes(16).toString("hex");
  try {
    const photo = await prepare(Buffer.from(base64, "base64"));
    await getStore().put(id, photo.data);
    if (!insert.run(id, placeId, photo.width, photo.height, photo.data.length, req.userId).changes) {
      toTrash.run(id);
      void emptyTrash();
      return res.status(401).json({ error: "Account not found — sign in again.", code: "account_not_found" });
    }
  } catch (err) {
    if (err instanceof UnreadablePhoto) return res.status(400).json({ error: err.message });
    console.error(`[photos] could not save an upload: ${err.message}`);
    return res.status(502).json({ error: "We couldn't save your photo. Please try again." });
  }
  void tellModerator("upload");
  res.status(201).json({ photo: mineShape(onePhoto.get(id)) });
});

router.delete("/:id", requireAuth, (req, res) => {
  // Allowed even while photos are switched off: people can always take their own picture back.
  if (!removeMine(req.params.id, req.userId)) return res.status(404).json({ error: GONE });
  void emptyTrash();
  res.json({ ok: true });
});

router.post("/:id/report", optionalAuth, (req, res) => {
  const { reason, about = "photo" } = req.body || {};
  const photo = onePhoto.get(req.params.id);
  if (!photo || !isPublic(photo)) return res.status(404).json({ error: GONE });
  if (!REPORT_REASONS.includes(reason) || !["photo", "person"].includes(about)) return res.status(400).json({ error: "Please choose a reason." });
  if (req.userId === photo.user_id) return res.status(400).json({ error: "That's your own photo. You can remove it instead." });
  // A guest is told apart only by a scrambled form of their network address.
  const reporter = req.userId || `guest:${hmac(`ip:${req.ip}`).slice(0, 24)}`;
  if (tooManyReports(reporter)) return res.status(429).json({ error: "You've sent a lot of reports today. Thank you. Please try again tomorrow." });
  addReport.run(photo.id, reporter, req.userId || null, about, reason);
  console.log(`[photos] a ${about} was reported: ${reason}`);
  void tellModerator("report");
  res.status(201).json({ ok: true });
});

module.exports = router;
