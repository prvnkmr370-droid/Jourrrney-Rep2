// Where the database file lives. SQLITE_PATH puts it somewhere else (a persistent disk, or a test's throwaway file).
const path = require("node:path");

module.exports = process.env.SQLITE_PATH || path.join(__dirname, "..", "..", "data.sqlite");
