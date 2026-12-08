/** What the traveller-photo routes (routes/photos.js) and the moderator's page (routes/moderate.js) share. */
const crypto = require("node:crypto");
const db = require("../db");
const { JWT_SECRET } = require("../auth-config");
const { getStore } = require("./photoStore");
const image = require("./photoImage");
const { configuredProvider, sendNotice } = require("./mailer");

/** A photo this many different people have reported is hidden until the moderator has looked. */
const HIDE_AFTER_REPORTS = 3;
const MIN_PASSWORD = 12;

/**
 * Why a moderator can turn a photo down: `label` is on the moderator's button, `note` is what the sender reads.
 * `blocked` is not offered as a button; it is set when the moderator blocks the person.
 */
const TURNED_DOWN = {
  mostlypeople: { label: "Mostly people, not the place", note: "It's mainly of people. Please send one where the place fills most of the picture." },
  people: { label: "A child, or a stranger close up", note: "It shows a child, or a stranger close up." },
  wrongplace: { label: "Not this place", note: "It doesn't look like this place." },
  quality: { label: "Too blurry or dark", note: "It's too blurry or dark to show." },
  notmine: { label: "Not their own photo", note: "It doesn't look like a photo you took yourself." },
  rules: { label: "Offensive, sexual, violent or an advert", note: "It doesn't follow our photo rules." },
  blocked: { note: "Adding photos has been switched off for your account." },
};

const moderatorPassword = () => {
  const password = (process.env.MODERATOR_PASSWORD || "").trim();
  return password.length >= MIN_PASSWORD ? password : "";
};

/**
 * Traveller photos work only when someone can check them (a moderator password is set), there is somewhere to keep
 * them and the image add-on loaded. Removing MODERATOR_PASSWORD therefore hides every traveller photo at once.
 */
const photosOn = () => !!moderatorPassword() && !!getStore() && image.ready();

const hmac = (what) => crypto.createHmac("sha256", JWT_SECRET).update(what).digest("hex");
const sameText = (a, b) => crypto.timingSafeEqual(crypto.createHash("sha256").update(a).digest(), crypto.createHash("sha256").update(b).digest());

/** A made-up code standing for an uploader, so that person's photos can be hidden without saying who they are. */
const uploaderCode = (userId) => hmac(`uploader:${userId}`).slice(0, 16);

/** A key that opens one photo for a while, for those who may see it before it is public: its owner and the moderator. */
function viewKey(id, minutes = 60) {
  const until = Math.floor(Date.now() / 1000) + minutes * 60;
  return `${until}.${hmac(`view:${id}:${until}`).slice(0, 32)}`;
}
function keyOpens(id, key) {
  const [until, signature] = String(key || "").split(".");
  if (!/^\d+$/.test(until) || !signature || Number(until) < Date.now() / 1000) return false;
  return sameText(signature, hmac(`view:${id}:${until}`).slice(0, 32));
}

const fileUrl = (id, key) => `/photos/file/${id}.jpg${key ? `?key=${key}` : ""}`;

const reportCount = db.prepare("SELECT COUNT(*) AS n FROM photo_reports WHERE photo_id = ?");
/** True when anyone may see this photo. */
const isPublic = (photo) => photo.status === "approved" && reportCount.get(photo.id).n < HIDE_AFTER_REPORTS;

/** The one name shown with a photo. */
function firstName(person) {
  const word = String(person?.first_name || person?.name || "").trim().split(/\s+/)[0];
  return word && !word.includes("@") ? word.slice(0, 20) : "A traveller";
}

const lastNotice = {};
/**
 * Emails SUPPORT_EMAIL that there is something to check. At most one email every half hour for new photos and
 * every five minutes for reports; the moderator's page always shows everything.
 */
async function tellModerator(kind) {
  const to = (process.env.SUPPORT_EMAIL || "").trim();
  if (!/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(to) || !configuredProvider()) return;
  const gap = (kind === "report" ? 5 : 30) * 60 * 1000;
  if (Date.now() - (lastNotice[kind] || 0) < gap) return;
  lastNotice[kind] = Date.now();
  const waiting = db.prepare("SELECT COUNT(*) AS n FROM place_photos WHERE status = 'pending'").get().n;
  const reported = db.prepare("SELECT COUNT(DISTINCT photo_id) AS n FROM photo_reports").get().n;
  const page = `${(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "")}/moderate`;
  const subject = kind === "report" ? "Jourrrney: a traveller photo was reported" : "Jourrrney: a traveller photo is waiting for you";
  const text = `Waiting for review: ${waiting}\nReported: ${reported}\n\nOpen the moderator page: ${page}\n`;
  try {
    await sendNotice(to, subject, text);
  } catch (err) {
    console.error(`[photos] could not email the moderator: ${err.message}`);
  }
}

module.exports = { HIDE_AFTER_REPORTS, MIN_PASSWORD, TURNED_DOWN, moderatorPassword, photosOn, hmac, sameText, uploaderCode, viewKey, keyOpens, fileUrl, isPublic, firstName, tellModerator };
