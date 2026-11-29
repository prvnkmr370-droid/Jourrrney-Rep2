/**
 * Writes the app's place ids to src/data/destinationIds.json, which routes/ratings.js uses to accept ratings
 * only for real places. Run after adding or removing places in the app:
 *
 *   node scripts/export-destination-ids.js
 */
const fs = require("node:fs");
const path = require("node:path");

const source = path.join(__dirname, "..", "..", "journey-app", "src", "data", "destinations.ts");
const target = path.join(__dirname, "..", "src", "data", "destinationIds.json");

function appPlaceIds() {
  // A place's own id sits at four spaces; ids nested inside a place are indented further.
  return [...fs.readFileSync(source, "utf8").matchAll(/^ {4}id: "([^"]+)",/gm)].map((m) => m[1]).sort();
}

if (require.main === module) {
  const ids = appPlaceIds();
  if (ids.length === 0 || new Set(ids).size !== ids.length) throw new Error(`unexpected ids: ${ids.length} found, ${new Set(ids).size} different`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(ids) + "\n");
  console.log(`Wrote ${ids.length} place ids to ${path.relative(process.cwd(), target)}`);
}

module.exports = { appPlaceIds, source };
