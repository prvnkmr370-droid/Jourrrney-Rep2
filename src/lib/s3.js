/**
 * The little of the S3 API that backups need (get, put, delete one object), signed with AWS Signature Version 4,
 * which Backblaze B2 and other S3-compatible stores require. No extra packages. scripts/test-backup.js checks the
 * signature against curl's own implementation.
 */
const crypto = require("node:crypto");

const sha256 = (data) => crypto.createHash("sha256").update(data).digest("hex");
const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
/** RFC 3986 encoding, as the signature requires. */
const encode = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

/** Returns the headers to send, including Authorization. `headers` are extra ones to sign. */
function sign({ method, url, headers = {}, body = Buffer.alloc(0), keyId, secret, region, date = new Date() }) {
  const target = new URL(url);
  const amzDate = date.toISOString().replace(/[-:]|\.\d{3}/g, "");
  const day = amzDate.slice(0, 8);
  const payload = sha256(body);
  const all = { host: target.host, "x-amz-content-sha256": payload, "x-amz-date": amzDate };
  for (const [name, value] of Object.entries(headers)) all[name.toLowerCase()] = value;
  const names = Object.keys(all).sort();
  const path = target.pathname.split("/").map((part) => encode(decodeURIComponent(part))).join("/");
  const query = [...target.searchParams].map(([k, v]) => `${encode(k)}=${encode(v)}`).sort().join("&");
  const canonical = [method, path, query, names.map((n) => `${n}:${String(all[n]).trim().replace(/\s+/g, " ")}\n`).join(""), names.join(";"), all["x-amz-content-sha256"]].join("\n");
  const scope = `${day}/${region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secret}`, day), region), "s3"), "aws4_request");
  const signature = crypto.createHmac("sha256", signingKey).update(toSign).digest("hex");
  delete all.host; // fetch sets it itself
  return { ...all, authorization: `AWS4-HMAC-SHA256 Credential=${keyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

/** A client for one bucket, using path-style addresses (endpoint/bucket/key). */
function createClient({ endpoint, bucket, keyId, secret, region, timeoutMs = 20_000 }) {
  async function call(method, key, body) {
    const url = `${endpoint}/${encode(bucket)}/${key.split("/").map(encode).join("/")}`;
    const headers = sign({ method, url, body: body ?? Buffer.alloc(0), keyId, secret, region });
    const res = await fetch(url, { method, headers, body, signal: AbortSignal.timeout(timeoutMs) });
    const data = Buffer.from(await res.arrayBuffer());
    return { status: res.status, data };
  }
  const refuse = (what, res) => {
    // The store explains itself with a short <Code>; the rest of its reply is not worth logging.
    const code = res.data.toString("utf8", 0, 600).match(/<Code>([A-Za-z0-9_]+)<\/Code>/)?.[1] ?? "no reason given";
    return new Error(`storage could not ${what} (${res.status}, ${code})`);
  };
  return {
    /** The object's bytes, or null when there is no object with that name (any other failure throws). */
    async get(key) {
      const res = await call("GET", key);
      if (res.status === 200) return res.data;
      if (res.status === 404 && res.data.includes("NoSuchKey")) return null;
      throw refuse(`read ${key}`, res);
    },
    async put(key, body) {
      const res = await call("PUT", key, body);
      if (res.status !== 200) throw refuse(`save ${key}`, res);
    },
    async remove(key) {
      const res = await call("DELETE", key);
      if (res.status !== 204 && res.status !== 200 && res.status !== 404) throw refuse(`delete ${key}`, res);
    },
  };
}

module.exports = { sign, createClient };
