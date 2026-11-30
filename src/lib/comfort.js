/**
 * The Comfort Index: how comfortable and easy a place is to travel, worked out ONLY from the answers signed-in
 * travellers give about places they have visited. Nothing here is typed in, estimated or written by AI; a place
 * without enough answers has no Comfort Index.
 *
 * A review is part of a person's star rating (routes/ratings.js): up to seven one-tap questions, each answered
 * 2 (best), 1 (in between) or 0 (worst) and any of them skipped, plus, if they wish, who they went with and
 * whether they are a woman. The app shows the question wording (journey-app/src/data/comfort.ts): keep the keys
 * there and here the same.
 *
 * Working it out:
 *   - an answer is worth 10, 5 or 0 points; a question's score is the average of its answers;
 *   - the index is the average of the question scores, each counting equally, to one decimal;
 *   - it appears once MIN_REVIEWS people have answered, and needs MIN_QUESTIONS questions with MIN_ANSWERS
 *     answers each;
 *   - only reviews saved in the last two years (and since RATINGS_START_DATE, if set) count;
 *   - women and solo travellers also get their own index, from their reviews alone, once there are MIN_REVIEWS.
 */
const db = require("../db");

const QUESTIONS = ["reach", "around", "day", "night", "hassle", "toilets", "stay"];
const COMPANIONS = ["solo", "partner", "family", "friends"];
const MIN_REVIEWS = 5;
const MIN_ANSWERS = 3;
const MIN_QUESTIONS = 4;

/** RATINGS_START_DATE, or "" (every date text is >= ""). */
function startDate() {
  const v = (process.env.RATINGS_START_DATE || "").trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : "";
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** What a person sent, checked: null if any of it is not something the app offers. */
function cleanReview(input) {
  if (!isPlainObject(input)) return null;
  const { answers = {}, companion = null, woman = false } = input;
  if (!isPlainObject(answers)) return null;
  const kept = {};
  for (const [key, value] of Object.entries(answers)) {
    if (!QUESTIONS.includes(key) || ![0, 1, 2].includes(value)) return null;
    kept[key] = value;
  }
  if (companion !== null && !COMPANIONS.includes(companion)) return null;
  if (typeof woman !== "boolean") return null;
  return { answers: kept, companion, woman };
}

const round = (n) => Math.round(n * 10) / 10;

/** { count, index, questions } for a set of reviews' answers. Below MIN_REVIEWS only the count is given. */
function workOut(answerSets) {
  const count = answerSets.length;
  if (count < MIN_REVIEWS) return { count, index: null, questions: {} };
  const questions = {};
  const scores = [];
  for (const key of QUESTIONS) {
    const given = answerSets.map((a) => a[key]).filter((v) => v !== undefined);
    if (given.length < MIN_ANSWERS) continue;
    const score = (given.reduce((sum, v) => sum + v * 5, 0)) / given.length;
    questions[key] = round(score);
    scores.push(score);
  }
  const index = scores.length >= MIN_QUESTIONS ? round(scores.reduce((a, b) => a + b, 0) / scores.length) : null;
  return { count, index, questions };
}

/** A place's public Comfort Index from its rows, or null when nobody has answered. Never says who answered. */
function summarise(rows) {
  if (rows.length === 0) return null;
  const parsed = rows.map((r) => ({ answers: JSON.parse(r.answers), womanOrSolo: r.woman === 1 || r.companion === "solo" }));
  const own = workOut(parsed.filter((r) => r.womanOrSolo).map((r) => r.answers));
  return {
    ...workOut(parsed.map((r) => r.answers)),
    // Fewer than MIN_REVIEWS: say nothing at all, not even how many, as that could point at a person.
    womenSolo: own.index === null ? null : { count: own.count, index: own.index },
  };
}

const COUNTED = "updated_at >= max(?, datetime('now', '-2 years'))";
const allRows = db.prepare(`SELECT destination_id AS id, answers, companion, woman FROM comfort_reviews WHERE ${COUNTED}`);
const placeRows = db.prepare(`SELECT answers, companion, woman FROM comfort_reviews WHERE destination_id = ? AND ${COUNTED}`);

const comfortFor = (placeId) => summarise(placeRows.all(placeId, startDate()));

/** Every place somebody has answered about: Map of place id -> summary. */
function comfortForAll() {
  const byPlace = new Map();
  for (const row of allRows.all(startDate())) {
    if (!byPlace.has(row.id)) byPlace.set(row.id, []);
    byPlace.get(row.id).push(row);
  }
  return new Map([...byPlace].map(([id, rows]) => [id, summarise(rows)]));
}

/** The line Tia's trip prompt gets about a place: "" unless travellers' reviews have produced an index. */
function comfortPromptLine(placeId) {
  const comfort = typeof placeId === "string" ? comfortFor(placeId) : null;
  if (!comfort || comfort.index === null) return "";
  const own = comfort.womenSolo ? ` From women and solo travellers: ${comfort.womenSolo.index}/10.` : "";
  return `Comfort Index from ${comfort.count} travellers' reviews of this destination: ${comfort.index}/10.${own} If you mention it, call it the Comfort Index, never a safety score or safety rating.\n`;
}

module.exports = { QUESTIONS, COMPANIONS, MIN_REVIEWS, MIN_ANSWERS, MIN_QUESTIONS, startDate, cleanReview, workOut, comfortFor, comfortForAll, comfortPromptLine };
