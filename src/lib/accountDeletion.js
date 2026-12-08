/**
 * Deleting an account. Google Play (and Apple) require that anyone who can
 * create an account in the app can also delete it, together with the data tied
 * to it. What the server keeps about a person: their row in `users`, their
 * `ai_memory` notes, the reports they sent (`ai_reports`, `photo_reports`),
 * their reviews of places (`place_ratings`, `comfort_reviews`), the photos they
 * added (`place_photos`, and the pictures in storage), a moderator's block on
 * them, and any sign-in code still waiting for their email. All the rows go in
 * one transaction, so a failure leaves the account whole rather than half
 * deleted. The pictures are listed for deletion in that same step and removed
 * from storage straight after.
 *
 * Their sign-in token (a 30-day JWT) cannot be taken back from the phone, so
 * requireAuth / optionalAuth also check the account still exists; that is what
 * makes a deletion take effect straight away.
 */
const db = require("../db");
const { emptyTrash } = require("./photoStore");

const findById = db.prepare("SELECT id, email FROM users WHERE id = ?");
const findByEmail = db.prepare("SELECT id, email FROM users WHERE email = ?");

const removeEverything = db.transaction((user) => {
  db.prepare("DELETE FROM ai_memory WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM ai_reports WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM place_ratings WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM comfort_reviews WHERE user_id = ?").run(user.id);
  db.prepare("INSERT OR IGNORE INTO photo_trash (id) SELECT id FROM place_photos WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM photo_reports WHERE user_id = ? OR photo_id IN (SELECT id FROM place_photos WHERE user_id = ?)").run(user.id, user.id);
  db.prepare("DELETE FROM place_photos WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM photo_blocked_uploaders WHERE user_id = ?").run(user.id);
  db.prepare("DELETE FROM login_codes WHERE email = ?").run(user.email);
  db.prepare("DELETE FROM users WHERE id = ?").run(user.id);
});

function deleteUser(user) {
  if (!user) return false;
  removeEverything(user);
  void emptyTrash();
  // Deliberately no email address in the log line: a deleted person's data should not live on in logs.
  console.log("[account] an account and its data were deleted");
  return true;
}

/** @returns {boolean} true if an account was found and deleted */
function deleteAccountById(userId) {
  return deleteUser(findById.get(userId));
}

/** @returns {boolean} true if an account was found and deleted */
function deleteAccountByEmail(email) {
  return deleteUser(findByEmail.get(String(email || "").trim().toLowerCase()));
}

module.exports = { deleteAccountById, deleteAccountByEmail };
