/**
 * Removes every review (stars and comfort answers) from one account, for when someone is reviewing dishonestly. Uses the same database as
 * the server (SQLITE_PATH). The account itself is kept.
 *
 *   node scripts/remove-ratings.js person@example.com
 */
const db = require("../src/db");

const email = String(process.argv[2] || "").trim().toLowerCase();
if (!email) {
  console.error("Usage: node scripts/remove-ratings.js <email>");
  process.exit(1);
}
const user = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
if (!user) {
  console.error("No account has that email address.");
  process.exit(1);
}
const answers = db.prepare("DELETE FROM comfort_reviews WHERE user_id = ?").run(user.id).changes;
console.log(`Removed ${db.prepare("DELETE FROM place_ratings WHERE user_id = ?").run(user.id).changes} rating(s) and ${answers} set(s) of comfort answers.`);
