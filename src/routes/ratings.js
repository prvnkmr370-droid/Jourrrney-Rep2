/**
 * Reviews of places by signed-in people: a star rating, and with it, if they wish, their answers to the comfort
 * questions that make up the Comfort Index (lib/comfort.js).
 *
 *   GET    /ratings/summary      anyone      for each reviewed place, how many rated it, the average stars once 5
 *                                            have, and its Comfort Index figures
 *   GET    /ratings/mine         signed in   the person's own stars and comfort answers
 *   PUT    /ratings/:placeId     signed in   { stars: 1 to 5, visited: true, comfort? }   saves or changes a review.
 *                                            comfort = { answers, companion?, woman? } replaces their answers (none
 *                                            answered, or null, removes them); left out, their answers are kept.
 *   DELETE /ratings/:placeId     signed in   removes the stars and the answers
 *
 * One review per person and place, so reviewing again replaces the earlier one. No free text. The public summary
 * says nothing about who answered. At most 30 changes a person a day. Set RATINGS_START_DATE (for example
 * 2027-01-15) on public launch day and reviews given before that day, such as testers', stop counting.
 * Reviews are only as lasting as the database: see "Keeping the database across restarts" in the README.
 */
const express = require("express");
const db = require("../db");
const requireAuth = require("../middleware/requireAuth");
const { startDate, cleanReview, comfortFor, comfortForAll } = require("../lib/comfort");
// The app's place ids, written by scripts/export-destination-ids.js (run it after adding places to the app).
const PLACE_IDS = new Set(require("../data/destinationIds.json"));

const router = express.Router();

const MINIMUM_FOR_AVERAGE = 5;
const MAX_CHANGES_PER_DAY = 30;
const UNUSUAL_NEW_PER_DAY = 10;
const DAY_MS = 24 * 60 * 60 * 1000;

const allPlaces = db.prepare("SELECT destination_id AS id, COUNT(*) AS count, AVG(stars) AS average FROM place_ratings WHERE updated_at >= ? GROUP BY destination_id");
const onePlace = db.prepare("SELECT COUNT(*) AS count, AVG(stars) AS average FROM place_ratings WHERE destination_id = ? AND updated_at >= ?");
const minePlaces = db.prepare("SELECT destination_id AS id, stars FROM place_ratings WHERE user_id = ? AND updated_at >= ?");
const upsert = db.prepare(`
  INSERT INTO place_ratings (user_id, destination_id, stars, visited_confirmed_at) VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT (user_id, destination_id) DO UPDATE SET stars = excluded.stars, visited_confirmed_at = datetime('now'), updated_at = datetime('now')`);
const remove = db.prepare("DELETE FROM place_ratings WHERE user_id = ? AND destination_id = ?");
const newToday = db.prepare("SELECT COUNT(*) AS n FROM place_ratings WHERE destination_id = ? AND created_at > datetime('now', '-1 day')");

const myComfort = db.prepare("SELECT destination_id AS id, answers, companion, woman FROM comfort_reviews WHERE user_id = ? AND updated_at >= ?");
const upsertComfort = db.prepare(`
  INSERT INTO comfort_reviews (user_id, destination_id, answers, companion, woman) VALUES (?, ?, ?, ?, ?)
  ON CONFLICT (user_id, destination_id) DO UPDATE SET answers = excluded.answers, companion = excluded.companion, woman = excluded.woman, updated_at = datetime('now')`);
const removeComfort = db.prepare("DELETE FROM comfort_reviews WHERE user_id = ? AND destination_id = ?");

/** Stars and comfort answers are saved, or removed, together. `review` undefined leaves earlier answers alone. */
const saveReview = db.transaction((userId, placeId, stars, review) => {
  upsert.run(userId, placeId, stars);
  if (!review) return;
  // Nothing answered: keep nothing, so who they went with and "woman" are never held on their own.
  if (Object.keys(review.answers).length === 0) removeComfort.run(userId, placeId);
  else upsertComfort.run(userId, placeId, JSON.stringify(review.answers), review.companion, review.woman ? 1 : null);
});
const removeReview = db.transaction((userId, placeId) => {
  remove.run(userId, placeId);
  removeComfort.run(userId, placeId);
});

/** An average is only given once enough people have rated, so one person cannot set a place's score. */
const shape = ({ count, average }) => ({ count, average: count >= MINIMUM_FOR_AVERAGE ? Math.round(average * 10) / 10 : null });
const withComfort = (summary, comfort) => (comfort ? { ...summary, comfort } : summary);
const placeSummary = (id) => withComfort(shape(onePlace.get(id, startDate())), comfortFor(id));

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
  for (const [id, comfort] of comfortForAll()) places[id] = withComfort(places[id] ?? { count: 0, average: null }, comfort);
  // Always check back (the reply is a small "unchanged" when it is): a saved copy must not hide a new rating.
  res.set("Cache-Control", "no-cache");
  res.json({ minimum: MINIMUM_FOR_AVERAGE, places });
});

router.get("/mine", requireAuth, (req, res) => {
  const ratings = {};
  for (const row of minePlaces.all(req.userId, startDate())) ratings[row.id] = row.stars;
  const comfort = {};
  for (const row of myComfort.all(req.userId, startDate())) comfort[row.id] = { answers: JSON.parse(row.answers), companion: row.companion, woman: row.woman === 1 };
  res.json(Object.keys(comfort).length ? { ratings, comfort } : { ratings });
});

router.put("/:placeId", requireAuth, (req, res) => {
  const id = req.params.placeId;
  const { stars, visited, comfort } = req.body || {};
  if (!PLACE_IDS.has(id)) return res.status(404).json({ error: "We couldn't find that place." });
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return res.status(400).json({ error: "Choose from 1 to 5 stars." });
  if (visited !== true) return res.status(400).json({ error: "Please confirm that you have visited this place." });
  // null clears the answers; left out keeps them (earlier app versions send stars only).
  const review = comfort === undefined ? undefined : cleanReview(comfort === null ? {} : comfort);
  if (review === null) return res.status(400).json({ error: "Those answers couldn't be read. Please try again." });
  if (overDailyLimit(req.userId)) return res.status(429).json({ error: TOO_MANY });
  saveReview(req.userId, id, stars, review);
  // A burst of new ratings on one place is worth a look by the owner. No personal data in the log.
  if (newToday.get(id).n > UNUSUAL_NEW_PER_DAY) console.warn(`[ratings] unusually many new ratings in a day for ${id}`);
  res.json({ stars, place: placeSummary(id) });
});

router.delete("/:placeId", requireAuth, (req, res) => {
  if (overDailyLimit(req.userId)) return res.status(429).json({ error: TOO_MANY });
  removeReview(req.userId, req.params.placeId);
  res.json({ place: placeSummary(req.params.placeId) });
});

module.exports = router;
