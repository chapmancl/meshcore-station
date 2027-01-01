// Checks what a radio heard and turns it into the stored entry. No database or network code.
import { createHash } from "node:crypto";

const NAME = /^[\p{L}\p{N}_][\p{L}\p{N} _.:-]*$/u; // no "/", so a name fits in a URL path
const MAX_DEPTH = 8;
const MAX_STRING = 4096;
const OLDEST = Date.parse("2000-01-01T00:00:00Z"); // an unset device clock reads 1970
const AHEAD_MS = 24 * 3600000;

export class Invalid extends Error {}

function name(body, field, max) {
  const value = body[field];
  if (typeof value !== "string" || value.length > max || !NAME.test(value)) {
    throw new Invalid(`"${field}" is required: up to ${max} letters, numbers, spaces or _ . : -`);
  }
  return value;
}

/** ISO 8601 text or Unix seconds. */
function time(raw, now) {
  let ms = NaN;
  if (typeof raw === "number") ms = raw * 1000;
  else if (typeof raw === "string" && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d/.test(raw)) {
    // Without a zone the time is taken as UTC.
    ms = Date.parse(/(Z|[+-]\d\d:?\d\d)$/i.test(raw) ? raw : `${raw}Z`);
  }
  if (!Number.isFinite(ms) || ms < OLDEST || ms > now + AHEAD_MS) {
    throw new Invalid('"ts" must be a current ISO 8601 time or Unix seconds');
  }
  return new Date(ms);
}

// MongoDB treats "." and a leading "$" in field names specially.
const fieldName = (key) => key.replaceAll(".", "_").replaceAll("\0", "").replace(/^\$/, "_");

function clean(value, depth) {
  if (depth > MAX_DEPTH) throw new Invalid("data is nested too deeply");
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Invalid("number is out of range");
    return value;
  }
  if (typeof value === "string") {
    if (value.length > MAX_STRING) throw new Invalid(`text is longer than ${MAX_STRING} characters`);
    return value;
  }
  if (value === null || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => clean(item, depth + 1));
  // fromEntries makes an ordinary field even for a key such as "__proto__".
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [fieldName(k), clean(v, depth + 1)]));
}

/** Something a radio heard: a packet or a message. */
export function toLogEntry(body, now = new Date()) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Invalid("send one JSON object");
  const { data, from, summary } = body;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Invalid('"data" must be an object');
  const entry = {
    node: name(body, "node", 64),
    kind: name(body, "kind", 32),
    ts: time(body.ts, now.getTime()),
    ...(typeof from === "string" ? { from: clean(from, 0) } : {}),
    ...(typeof summary === "string" ? { summary: clean(summary, 0) } : {}),
    data: clean(data, 0),
  };
  // The same entry sent twice is stored once.
  entry._id = createHash("sha256")
    .update(JSON.stringify([entry.node, entry.kind, entry.ts.getTime(), entry.data]))
    .digest("hex");
  return entry;
}
