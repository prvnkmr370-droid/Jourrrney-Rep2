require("dotenv").config();
const express = require("express");
const cors = require("cors");
const authRoutes = require("./routes/auth");
const facebookAuthRoutes = require("./routes/facebookAuth");
const googleAuthRoutes = require("./routes/googleAuth");
const profileRoutes = require("./routes/profile");
const placesRoutes = require("./routes/places");
const planTripRoutes = require("./routes/planTrip");
const aiMemoryRoutes = require("./routes/aiMemory");
const legalRoutes = require("./routes/legal");
const reportsRoutes = require("./routes/reports");
const ratingsRoutes = require("./routes/ratings");
const photosRoutes = require("./routes/photos");
const moderateRoutes = require("./routes/moderate");
const { emptyTrash } = require("./lib/photoStore");
const db = require("./db");
const backup = require("./lib/backup");

const app = express();
// Render (and most hosts) put a proxy in front: trust one hop so req.ip is the
// caller's address, which the sign-in code rate limit keys on.
app.set("trust proxy", 1);
app.use(cors());
// Default express.json() body limit is ~100kb -- fine for every other
// route here, but POST /plan-trip/parse-intent can now carry a base64-
// encoded photo (see planTrip.js) that easily exceeds that. The app
// resizes/compresses images client-side before sending, so 8mb is a
// generous ceiling, not an expected typical size.
app.use(express.json({ limit: "8mb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));
// Has the database survived restarts? createdAt is when the database file was first made and serverStarts how many
// times a server has started on it. After a restart or deploy, createdAt must be unchanged and serverStarts higher;
// "just now" and 1 mean the file was thrown away (temporary storage). pathConfigured is false on the default path.
// Holds no personal data.
app.get("/health/database", (_req, res) => {
  const read = (key) => db.prepare("SELECT value FROM meta WHERE key = ?").get(key)?.value ?? null;
  res.json({ createdAt: read("created_at"), serverStarts: Number(read("server_starts")) || 0, pathConfigured: !!process.env.SQLITE_PATH, backup: backup.backupStatus() });
});
// Public web pages the app stores need: /privacy, /terms, /delete-account.
app.use(legalRoutes);
app.use("/auth/facebook", facebookAuthRoutes);
// Mounted before /auth. It only answers /auth/google/status|start|callback|exchange, so the older
// POST /auth/google { idToken } still falls through to authRoutes.
app.use("/auth/google", googleAuthRoutes);
app.use("/auth", authRoutes);
app.use("/profile", profileRoutes);
app.use("/places", placesRoutes);
app.use("/plan-trip", planTripRoutes);
app.use("/ai-memory", aiMemoryRoutes);
app.use("/reports", reportsRoutes);
app.use("/ratings", ratingsRoutes);
// Travellers' photos, and the page where a moderator approves them before anyone else sees them.
app.use("/photos", photosRoutes);
app.use("/moderate", moderateRoutes);

const PORT = process.env.PORT || 4000;
// Bind to 0.0.0.0, not just localhost — the Expo Go app on your phone
// needs to reach this over the LAN, same as the Metro dev server does.
app.listen(PORT, "0.0.0.0", () => {
  console.log(`Journey backend listening on http://0.0.0.0:${PORT}`);
  // Only once this server is answering: from the first save on, it is the one that writes the backup.
  backup.startBackups(db);
  // Pictures that could not be deleted from storage last time.
  void emptyTrash();
});

// The host says when it is about to stop the server: save the last changes first (it allows 30 seconds).
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.once(signal, async () => {
    await Promise.race([backup.flush(), new Promise((resolve) => setTimeout(resolve, 25_000))]);
    process.exit(0);
  });
}
