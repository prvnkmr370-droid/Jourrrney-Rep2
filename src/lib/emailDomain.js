/**
 * Can the part after the @ receive email at all? Asked of DNS before a code is sent, so a misspelt domain
 * ("gmail.comn") is told to the person on screen instead of bouncing where nobody sees it.
 *
 * Only a clear "no" counts. If DNS is slow or failing the answer is yes: a hiccup must never stop someone
 * signing in.
 */
const dns = require("node:dns").promises;
const { domainToASCII } = require("node:url");

const TIMEOUT_MS = 3000;
/** DNS answers that mean "there is nothing there", as opposed to "I could not find out". */
const NOTHING_THERE = ["ENOTFOUND", "ENODATA"];

async function ask(domain) {
  try {
    const mail = await dns.resolveMx(domain);
    // A single "." (or empty) mail server is how a domain says it takes no email (RFC 7505).
    if (mail.length) return mail.some((r) => r.exchange && r.exchange !== ".");
  } catch (err) {
    if (err.code === "ENOTFOUND") return false;
    if (err.code !== "ENODATA") return true;
  }
  // No mail server listed: email then goes to the domain's own address, if it has one.
  const addresses = [dns.resolve4(domain), dns.resolve6(domain)].map((p) => p.then((a) => a.length > 0, (err) => !NOTHING_THERE.includes(err.code)));
  return (await Promise.all(addresses)).some(Boolean);
}

async function canReceiveEmail(domain, timeoutMs = TIMEOUT_MS) {
  const ascii = domainToASCII(domain);
  if (!ascii) return false;
  let timer;
  const tooSlow = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs, true); });
  try {
    return await Promise.race([ask(ascii), tooSlow]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { canReceiveEmail };
