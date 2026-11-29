/**
 * Fetches a backup copy of the database and decrypts it, for looking into a problem or going back a day. Needs the
 * same BACKUP_* settings as the server (in .env or the environment). It never touches the running database.
 *
 *   node scripts/restore-backup.js --out restored.sqlite                     the latest copy
 *   node scripts/restore-backup.js --out restored.sqlite --date 2027-01-15   the copy from that day
 *   ... --make-latest     also make that copy the one the server restores next time it starts
 */
require("dotenv").config();
const fs = require("node:fs");
const { readConfig, unseal, writeChecked, LATEST, daily } = require("../src/lib/backup");
const { createClient } = require("../src/lib/s3");

async function main() {
  const args = process.argv.slice(2);
  const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null);
  const out = option("--out");
  const date = option("--date");
  if (!out || (date !== null && !/^\d{4}-\d{2}-\d{2}$/.test(date || ""))) throw new Error("Usage: node scripts/restore-backup.js --out <file> [--date YYYY-MM-DD] [--make-latest]");
  if (fs.existsSync(out)) throw new Error(`${out} already exists. Choose a new file name.`);
  const config = readConfig();
  if (!config) throw new Error("The BACKUP_* settings are not set.");
  const client = createClient(config);
  const sealed = await client.get(date ? daily(date) : LATEST);
  if (!sealed) throw new Error(date ? `There is no copy for ${date}.` : "There is no backup yet.");
  writeChecked(unseal(sealed, config.encryptionKey), out);
  console.log(`Saved ${out}`);
  if (args.includes("--make-latest")) {
    await client.put(LATEST, sealed);
    console.log("It is now the latest copy. Restart the server to use it.");
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
