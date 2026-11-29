/**
 * Star ratings for places, given by signed-in people from the app's "Been to Hampi? Tap a star" card.
 *
 *   GET    /ratings/summary      anyone      for each rated place, how many rated it, and the average once 5 have
 *   GET    /ratings/mine         signed in   the person's own ratings
 *   PUT    /ratings/:placeId     signed in   { stars: 1 to 5, visited: true }   saves or changes their rating
 *   DELETE /ratings/:placeId     signed in   removes it
 *
 * One row per person and place, so rating again replaces the earlier one. Stars only, never text. The public
 * summary says nothing about who rated. At most 30 changes a person a day. Set RATINGS_START_DATE (for example
 * 2027-01-15) on public launch day and ratings given before that day, such as testers', stop counting.
 * Ratings are only as lasting as the database: see "Keeping the database across restarts" in the README.
 */
const express = require("express");
const db = require("../db");
const requireAuth = require("../middleware/requireAuth");
// The app's place ids, written by scripts/export-destination-ids.js (run it after adding places to the app).
const PLACE_IDS = new Set(require("../data/destinationIds.json"));

const router = express.Router();

const MINIMUM_FOR_AVERAGE = 5;
const MAX_CHANGES_PER_DAY = 30;
const UNUSUAL_NEW_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

/** "" counts everything: every date text is >= "". */
function startDate() {
  const v = (process.env.RATINGS_START_DATE || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "";
}

const allPlaces = db.prepare("SELECT destination_id AS id, COUNT(*) AS count, AVG(stars) AS average FROM place_ratings WHERE updated_at >= ? GROUP BY destination_id");
const onePlace = db.prepare("SELECT COUNT(*) AS count, AVG(stars) AS average FROM place_ratings WHERE destination_id = ? AND updated_at >= ?");
const minePlaces = db.prepare("SELECT destination_id AS id, stars FROM place_ratings WHERE user_id = ? AND updated_at >= ?");
const upsert = db.prepare(`
  INSERT INTO place_ratings (user_id, destination_id, stars, visited_confirmed_at) VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT (user_id, destination_id) DO UPDATE SET stars = excluded.stars, visited_confirmed_at = datetime('now'), updated_at = datetime('now')`);
const remove = db.prepare("DELETE FROM place_ratings WHERE user_id = ? AND destination_id = ?");
const newToday = db.prepare("SELECT COUNT(*) AS n FROM place_ratings WHERE destination_id = ? AND created_at > datetime('now', '-1 day')");

/** An average is only given once enough people have rated, so one person cannot set a place's score. */
const shape = ({ count, average }) => ({ count, average: count >= MINIMUM_FOR_AVERAGE ? Math.round(average * 10) / 10 : null });
const placeSummary = (id) => shape(onePlace.get(id, startDate()));

const changes = new Map(); // user id -> times of their changes in the last day
function overDailyLimit(userId) {
  const now = Date.now();
  const recent = (changes.get(userId) || []).filter((t) => now - t < DAY_MS);
  const over = recent.length >= MAX_CHANGES_PER_DAY;
  if (!over) recent.push(now);
  changes.set(userId, recent);
  return over;
}
const TOO_MANY = "You've changed a lot of ratings today. Please try again tomorrow.";

router.get("/summary", (_req, res) => {
  const places = {};
  for (const row of allPlaces.all(startDate())) places[row.id] = shape(row);
  // Always check back (the reply is a small "unchanged" when it is): a saved copy must not hide a new rating.
  res.set("Cache-Control", "no-cache");
  res.json({ minimum: MINIMUM_FOR_AVERAGE, places });
});

router.get("/mine", requireAuth, (req, res) => {
  const ratings = {};
  for (const row of minePlaces.all(req.userId, startDate())) ratings[row.id] = row.stars;
  res.json({ ratings });
});

router.put("/:placeId", requireAuth, (req, res) => {
  const id = req.params.placeId;
  const { stars, visited } = req.body || {};
  if (!PLACE_IDS.has(id)) return res.status(404).json({ error: "We couldn't find that place." });
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: "Choose from 1 to 5 stars." });
  if (visited !== true) return res.status(400).json({ error: "Please confirm that you have visited this place." });
  if (overDailyLimit(req.userId)) return res.status(429).json({ error: TOO_MANY });
  upsert.run(req.userId, id, stars);
  // A burst of new ratings on one place is worth a look by the owner. No personal data in the log.
  if (newToday.get(id).n > UNUSUAL_NEW_PER_DAY) console.warn(`[ratings] unusually many new ratings in a day for ${id}`);
  res.json({ stars, place: placeSummary(id) });
});

router.delete("/:placeId", requireAuth, (req, res) => {
  if (overDailyLimit(req.userId)) return res.status(429).json({ error: TOO_MANY });
  remove.run(req.userId, req.params.placeId);
  res.json({ place: placeSummary(req.params.placeId) });
});

module.exports = router;
