// Adding a contact: what a person pasted, or picked from the adverts heard, checked before it goes to a radio.
import { createPublicKey, verify } from "node:crypto";
import { Invalid } from "./entries.js";

const KINDS = { 1: "companion", 2: "repeater", 3: "room server", 4: "sensor" };
const MAX_NAME = 31; // bytes: the radio keeps 32, the last one empty
const ADVERT = 4; // packet type
const CONTROL = /[\u0000-\u001f\u007f]/;

function check({ public_key, name, kind }) {
  const key = typeof public_key === "string" ? public_key.replace(/\s/g, "").toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Invalid("the public key must be 64 characters, 0 to 9 and a to f");
  if (/^(00|ff)/.test(key)) throw new Invalid("that is not the public key of a MeshCore radio");
  const text = typeof name === "string" ? name.trim() : "";
  if (!text || CONTROL.test(text)) throw new Invalid("the contact needs a name");
  if (Buffer.byteLength(text) > MAX_NAME) throw new Invalid(`the contact's name is longer than ${MAX_NAME} bytes`);
  if (!Object.values(KINDS).includes(kind)) throw new Invalid(`"kind" must be one of ${Object.values(KINDS).join(", ")}`);
  return { public_key: key, name: text, kind };
}

/** The advert inside meshcore://<hex>, which the app copies as a contact's link. Its signature shows whether it is complete. */
function fromAdvert(hex) {
  const bad = new Invalid("that contact link is damaged or incomplete: copy it again");
  const packet = Buffer.from(hex, "hex");
  const route = packet[0] & 3;
  let at = 1 + (route === 0 || route === 3 ? 4 : 0); // these two kinds of route carry four more bytes
  const path = packet[at];
  at += 1 + (path & 63) * ((path >> 6) + 1);
  const body = packet.subarray(at);
  if (((packet[0] >> 2) & 15) !== ADVERT || body.length < 101) throw bad;
  const [key, signature, about] = [body.subarray(0, 32), body.subarray(36, 100), body.subarray(100)];
  let genuine = false;
  try {
    const signer = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") }, format: "jwk" });
    genuine = verify(null, Buffer.concat([body.subarray(0, 36), about]), signer, signature);
  } catch { /* not a key at all */ }
  if (!genuine) throw bad;
  const flags = about[0];
  const skip = 1 + (flags & 0x10 ? 8 : 0) + (flags & 0x20 ? 2 : 0) + (flags & 0x40 ? 2 : 0); // position and two spare fields
  return { public_key: key.toString("hex"), name: flags & 0x80 ? about.subarray(skip).toString("utf8").replace(/\0.*$/s, "") : "", kind: KINDS[flags & 15] };
}

function fromLink(link) {
  const text = link.trim();
  const hex = text.match(/^meshcore:\/\/([0-9a-f]+)$/i);
  if (hex) return fromAdvert(hex[1]);
  const query = text.match(/^meshcore:\/\/contact\/add\/?\?(.+)$/i);
  if (!query) throw new Invalid("that is not a MeshCore contact link: it starts with meshcore://");
  const params = new URLSearchParams(query[1]);
  return { public_key: params.get("public_key"), name: params.get("name"), kind: KINDS[params.get("type") ?? 1] };
}

/** {public_key, name, kind} of {link}, where a name given with it wins, or of the three themselves. */
export function toContact(body) {
  if (body.link === undefined || body.link === null) return check({ ...body, kind: body.kind ?? "companion" });
  if (typeof body.link !== "string" || body.link.length > 1000) throw new Invalid('"link" must be a contact link');
  const found = fromLink(body.link);
  return check(typeof body.name === "string" && body.name.trim() ? { ...found, name: body.name } : found);
}

/** Those whose adverts a radio heard, newest first, without the ones it has. Names are what strangers call themselves. */
export function toHeard(adverts, radio) {
  const known = new Set([radio.public_key, ...radio.contacts.map((c) => c.public_key)]);
  return adverts.flatMap(({ last }) => {
    try {
      const contact = check({ public_key: last.data.public_key, name: last.data.name, kind: last.data.node_kind });
      return known.has(contact.public_key) ? [] : [{ ...contact, ts: last.ts.getTime() }];
    } catch {
      return []; // no name, or a kind the radio cannot keep
    }
  }).sort((a, b) => b.ts - a.ts);
}
