/**
 * A fixed sign-in for app-store reviewers.
 *
 * Google Play's reviewers must be able to sign in at any time with details that keep working, and they cannot
 * read a one-time code emailed to someone else. So one chosen address (REVIEWER_EMAIL) is never sent an email:
 * its sign-in code is always REVIEWER_CODE. Everything else about signing in is the same, including how long a
 * code stays open, the wrong-guess limit and the limit on how often a code can be asked for.
 *
 * Off unless both settings are there. Both are private: keep them in the host's settings and in the Play
 * Console only. Use an address that nobody else uses, because whoever knows the code can sign in to it.
 */

// The first codes anyone would try.
const OBVIOUS = new Set(["123456", "654321", "012345", "123123", "121212", "112233"]);

let warned = false;

/** { email, code } when the reviewer sign-in is set up properly, otherwise null. */
function reviewerLogin(env = process.env) {
  const email = String(env.REVIEWER_EMAIL || "").trim().toLowerCase();
  const code = String(env.REVIEWER_CODE || "").trim();
  if (!email && !code) return null;
  if (!email || !/^\d{6}$/.test(code) || /^(\d)\1{5}$/.test(code) || OBVIOUS.has(code)) {
    if (!warned) {
      // The code itself is never written to the log.
      console.warn("[auth] reviewer sign-in is OFF: set both REVIEWER_EMAIL and REVIEWER_CODE (six digits that are not easy to guess)");
      warned = true;
    }
    return null;
  }
  return { email, code };
}

module.exports = { reviewerLogin };
