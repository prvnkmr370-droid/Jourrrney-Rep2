/**
 * How the server is started (npm start): first bring back the database from its backup, if backups are set up
 * (lib/backup.js), and only then load the server, which opens it.
 */
require("dotenv").config();
const dbPath = require("./lib/dbPath");
const backup = require("./lib/backup");

backup
  .restoreBeforeStart(dbPath)
  .then(() => require("./index"))
  .catch((err) => {
    console.error(`[backup] NOT STARTING, so that no data is overwritten: ${err.message}`);
    process.exit(1);
  });
