// Messages over the radio: conversations made of what it heard and what was sent, and the queue of
// messages waiting to be sent. Each radio has its own bridge, the only program that talks to it; ingest
// carries messages to the bridges. A radio is known by its node, the name its bridge gives it, and each
// radio has its own conversations, history and limits.
import { ObjectId } from "mongodb";
import { toContact, toHeard } from "./contacts.js";
import { Invalid } from "./entries.js";
import { createMemory, toRequest } from "./repeaters.js";

const MAX_TIME_MS = 15000;
const TAKE_WITHIN_MS = 90 * 1000; // a message the bridge has not taken by then is never sent
const RESULT_WITHIN_MS = 10 * 60 * 1000;
const ONLINE_MS = 25 * 60 * 1000; // the bridge reports at least every 10 minutes by default
const FLOOD_ADVERT_MS = 5 * 60 * 1000; // every repeater passes a flood on, so not more often than this
const MAX_CHANNEL_NAME = 31;
const MAX_NAME = 31;
const MAX_WAITING = 10;
const ASKS = [[60000, 12, "minute"], [3600000, 120, "hour"]]; // of repeaters, by one radio
const MAX_BYTES = 150; // a MeshCore text packet holds 160, and the radio cuts longer text off
const HEARD_DAYS = 7; // whose adverts are offered as new contacts
const KINDS = ["direct_message", "channel_message"];
const TALKS = ["companion", "room server"]; // repeaters and sensors have nobody reading
const RESULTS = ["sending", "sent", "delivered", "unconfirmed", "failed", "done"];
const AUTO_ADD = ["people", "repeaters", "rooms", "sensors"];
const BANDWIDTHS = [7.8, 10.4, 15.6, 20.8, 31.25, 41.7, 62.5, 125, 250, 500];
const SETTINGS = { // what a bridge may report about its radio
  number: ["tx_power", "max_tx_power", "frequency_mhz", "bandwidth_khz", "spreading_factor", "coding_rate", "lat", "lon", "battery_mv", "uptime_secs", "noise_floor", "last_rssi", "last_snr"],
  boolean: ["share_position", "repeat", "auto_add_choice"],
  string: ["model", "firmware"],
};
const CONTACT = /^contact:([0-9a-f]{12})$/;

export class Refused extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const isText = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** {kind, field, value} of "contact:<12 hex>" or "channel:<name>". */
export function parseKey(key) {
  if (typeof key === "string") {
    const contact = key.match(CONTACT);
    if (contact) return { kind: "direct_message", field: "data.pubkey_prefix", value: contact[1] };
    if (key.startsWith("channel:") && isText(key.slice(8), 64)) {
      return { kind: "channel_message", field: "data.channel", value: key.slice(8) };
    }
  }
  throw new Invalid('"to" must be contact:<first 12 characters of the public key> or channel:<name>');
}

/** What the bridge reports: the radio itself, its contacts and its channels. Never a channel's secret. */
export function toState(body, now = new Date()) {
  if (!isObject(body) || !isText(body.node, 64)) throw new Invalid('"node" is required');
  if (!Array.isArray(body.contacts) || !Array.isArray(body.channels)) throw new Invalid("contacts and channels must be lists");
  const contacts = body.contacts.filter((c) => isObject(c) && /^[0-9a-f]{64}$/.test(c.public_key)).slice(0, 2000)
    .map((c) => ({ public_key: c.public_key, name: String(c.name ?? "").slice(0, 64), kind: String(c.kind ?? "").slice(0, 32), ...(Number.isInteger(c.path_hops) && c.path_hops >= -1 && c.path_hops < 256 ? { path_hops: c.path_hops } : {}) }));
  const channels = body.channels.filter((c) => isText(c, 64)).slice(0, 64);
  const slots = (Array.isArray(body.channel_slots) ? body.channel_slots : [])
    .filter((c) => isObject(c) && Number.isInteger(c.slot) && c.slot >= 0 && c.slot < 256 && isText(c.name, 64)).slice(0, 256).map(({ slot, name }) => ({ slot, name }));
  const told = isObject(body.settings) ? body.settings : {};
  const settings = Object.fromEntries(Object.entries(SETTINGS).flatMap(([type, names]) => names.filter((n) => typeof told[n] === type).map((n) => [n, type === "string" ? told[n].slice(0, 64) : told[n]])));
  if (Array.isArray(told.auto_add)) settings.auto_add = AUTO_ADD.filter((k) => told.auto_add.includes(k));
  const key = /^[0-9a-f]{64}$/.test(body.public_key) ? { public_key: body.public_key } : {};
  return { node: body.node, name: String(body.name ?? "").slice(0, 64), ...key, seen: now, can_add_contacts: body.can_add_contacts === true, can_reset_path: body.can_reset_path === true, contacts, channels: [...new Set(channels)], channel_slots: slots, settings };
}

/** The stored state, or what is true once its time ran out. */
function outcome({ status, detail, created, updated }, now) {
  if ((status === "queued" || status === "taken") && now - created > TAKE_WITHIN_MS) {
    return { status: "failed", detail: "Not sent: the radio bridge is not running" };
  }
  if (status === "sending" && now - updated > RESULT_WITHIN_MS) {
    return { status: "unconfirmed", detail: "The bridge stopped before it reported a result" };
  }
  return { status: status === "taken" ? "queued" : status, ...(detail ? { detail } : {}) };
}

const sentView = (doc, now) => ({
  id: String(doc._id), radio: doc.node, ts: doc.created.getTime(), mine: true, text: doc.text, via: doc.via, ...(doc.by ? { by: doc.by } : {}), ...outcome(doc, now),
});

const advertView = (doc, now) => ({ id: String(doc._id), radio: doc.node, ts: doc.created.getTime(), flood: doc.to === "advert:flood", ...outcome(doc, now) });

const changeView = (doc, now) => ({ id: String(doc._id), radio: doc.node, ts: doc.created.getTime(), change: doc.to.slice("channels:".length), name: doc.to_name, ...outcome(doc, now) });

const settingsView = (doc, now) => ({ id: String(doc._id), radio: doc.node, ts: doc.created.getTime(), what: doc.to_name, ...outcome(doc, now) });

const pathView = (doc, now) => ({ ...settingsView(doc, now), conversation: `contact:${doc.to.slice("path:".length)}` });

/** {args, names} of a change to the radio's settings: what the bridge needs, and what to call it. */
export function toSettings(body) {
  const [args, names] = [{}, []];
  const take = (name, title, value) => { args[name] = value; names.push(title); };
  const number = (v, low, high, what) => {
    if (typeof v !== "number" || !(v >= low && v <= high)) throw new Invalid(`${what} must be a number from ${low} to ${high}`);
    return v;
  };
  const whole = (v, low, high, what) => {
    if (!Number.isInteger(number(v, low, high, what))) throw new Invalid(`${what} must be a whole number`);
    return v;
  };
  if (body.name !== undefined) {
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new Invalid("the radio needs a name");
    if (Buffer.byteLength(name) > MAX_NAME) throw new Invalid(`the radio's name is longer than ${MAX_NAME} bytes`);
    take("name", "Name", name);
  }
  if (body.position !== undefined) { // null forgets it
    if (body.position !== null && !isObject(body.position)) throw new Invalid('"position" must be {lat, lon} or null');
    take("position", "Position", body.position && [number(body.position.lat, -90, 90, "the latitude"), number(body.position.lon, -180, 180, "the longitude")]);
  }
  if (body.share_position !== undefined) {
    if (typeof body.share_position !== "boolean") throw new Invalid('"share_position" must be true or false');
    take("share_position", "Sharing the position", body.share_position);
  }
  if (body.tx_power !== undefined) take("tx_power", "Transmit power", whole(body.tx_power, 1, 30, "the transmit power"));
  if (body.auto_add !== undefined) {
    if (!Array.isArray(body.auto_add) || !body.auto_add.every((k) => AUTO_ADD.includes(k))) throw new Invalid(`"auto_add" is a list of ${AUTO_ADD.join(", ")}`);
    take("auto_add", "Contacts to add", AUTO_ADD.filter((k) => body.auto_add.includes(k)));
  }
  if (body.params !== undefined) {
    const p = isObject(body.params) ? body.params : {};
    if (!BANDWIDTHS.includes(p.bandwidth_khz)) throw new Invalid(`the bandwidth must be one of ${BANDWIDTHS.join(", ")} kHz`);
    take("params", "Frequency", [number(p.frequency_mhz, 150, 2500, "the frequency"), p.bandwidth_khz, whole(p.spreading_factor, 5, 12, "the spreading factor"), whole(p.coding_rate, 5, 8, "the coding rate")]);
  }
  if (!names.length) throw new Invalid("there is nothing to change");
  return { args, names };
}

export function heardView(entry, contacts) {
  const { data } = entry;
  const view = { id: String(entry._id), ts: entry.ts.getTime(), mine: false, text: String(data.text ?? "") };
  if (entry.kind === "channel_message") {
    // Anyone on a channel can type any name here: it is what the message says, not proof.
    const named = view.text.match(/^([^:\n]{1,40}): ([\s\S]*)$/);
    if (named) [view.from, view.text] = [named[1], named[2]];
  } else if (data.signature) { // a room passes on other people's posts, with the start of the writer's key
    view.from = contacts.find((c) => c.public_key.startsWith(data.signature))?.name || data.signature;
  } else if (entry.from) view.from = entry.from;
  if (typeof data.SNR === "number") view.snr_db = data.SNR;
  return view;
}

export function createRadio({ radioLog, outbox, state, perMinute = 6, perHour = 60 }) {
  let indexed = false;
  const memory = createMemory();
  async function ensureIndexes() {
    if (indexed) return;
    await radioLog.createIndex({ node: 1, kind: 1, ts: -1 });
    await outbox.createIndex({ node: 1, to: 1, created: -1 });
    await outbox.createIndex({ node: 1, created: 1 });
    await outbox.createIndex({ status: 1, created: 1 });
    indexed = true;
  }

  const all = () => state.find({}, { maxTimeMS: MAX_TIME_MS }).sort({ node: 1 }).toArray();
  const isOnline = (radio, now) => now - radio.seen.getTime() < ONLINE_MS;

  /** The radio asked for, by node or by its own name. Without one: the only radio there is, or null; never a guess among several. */
  function pick(radios, asked) {
    if (asked === undefined || asked === null || asked === "") return radios.length === 1 ? radios[0] : null;
    const same = (name) => typeof asked === "string" && name.toLowerCase() === asked.trim().toLowerCase();
    const named = radios.filter((r) => same(r.name));
    const radio = radios.find((r) => r.node === asked) ?? named[0];
    // Someone can name a radio after another one's node, or two alike: then it has to be the exact node.
    if (named.length > 1 && radio.node !== asked) throw new Refused(409, `Several radios are named ${radio.name}. Use one of: ${names(named)}`);
    if (!radio) throw new Refused(404, `There is no radio "${String(asked).slice(0, 64)}". Radios: ${names(radios)}`);
    return radio;
  }
  const names = (radios) => radios.map((r) => (r.name ? `${r.node} (${r.name})` : r.node)).join(", ") || "none yet";
  function pickOne(radios, node) {
    const radio = pick(radios, node);
    if (!radio && radios.length) throw new Refused(409, `Choose a radio: ${names(radios)}`);
    return radio;
  }

  /** The radios, and for the chosen one who it can talk to and the newest message of each conversation. */
  async function overview(params = new URLSearchParams()) {
    await ensureIndexes();
    const now = Date.now();
    const known = await all();
    const radio = pick(known, params.get("radio"));
    const radios = known.map((r) => ({
      radio: r.node, name: r.name, online: isOnline(r, now), seen: r.seen.getTime(),
      ...(r.clash && now - r.clash.seen.getTime() < ONLINE_MS ? { clash: r.clash.name || "another radio" } : {}),
    }));
    if (!radio) return { now, radio: null, name: null, seen: null, online: false, max_bytes: MAX_BYTES, radios, conversations: [] };
    const { node, contacts } = radio;
    const heard = await radioLog.aggregate([
      { $match: { node, kind: { $in: KINDS } } },
      { $sort: { ts: -1 } },
      { $group: { _id: { kind: "$kind", contact: "$data.pubkey_prefix", channel: "$data.channel" }, last: { $first: "$$ROOT" } } },
    ], { maxTimeMS: MAX_TIME_MS, allowDiskUse: true }).toArray();
    const sent = await outbox.aggregate([
      { $match: { node } },
      { $sort: { created: -1 } },
      { $group: { _id: "$to", last: { $first: "$$ROOT" } } },
    ], { maxTimeMS: MAX_TIME_MS, allowDiskUse: true }).toArray();

    const talks = new Map();
    const add = (key, more) => talks.set(key, { key, ...talks.get(key), ...more });
    for (const name of radio.channels) add(`channel:${name}`, { name, kind: "channel", can_send: true });
    for (const c of contacts) {
      if (TALKS.includes(c.kind)) {
        const key = c.public_key.slice(0, 12);
        add(`contact:${key}`, { name: c.name || key, kind: c.kind, can_send: true, ...(c.path_hops === undefined ? {} : { path_hops: c.path_hops }) });
      }
    }
    const newest = (key, last, name) => {
      const known = talks.get(key);
      if (!known) add(key, { name, kind: key.startsWith("channel:") ? "channel" : "unknown", can_send: false });
      if (!known?.last || known.last.ts < last.ts) add(key, { last });
    };
    for (const { last } of heard) {
      const { pubkey_prefix: contact, channel } = last.data;
      if (last.kind === "channel_message" ? !channel : !contact) continue;
      const key = last.kind === "channel_message" ? `channel:${channel}` : `contact:${contact}`;
      newest(key, heardView(last, contacts), channel ?? last.from ?? contact);
    }
    let [advert, change, setting, added, path] = [null, null, null, null, null]; // the last ones asked for
    for (const { _id: key, last } of sent) {
      if (key.startsWith("channels:")) change = !change || last.created > change.created ? last : change;
      else if (key.startsWith("contacts:")) added = !added || last.created > added.created ? last : added;
      else if (key.startsWith("settings:")) setting = !setting || last.created > setting.created ? last : setting;
      else if (key.startsWith("repeater:")) continue; // not for this page
      else if (key.startsWith("path:")) path = !path || last.created > path.created ? last : path;
      else if (!key.startsWith("advert:")) newest(key, sentView(last, now), last.to_name ?? key);
      else if (!advert || last.created > advert.created) advert = last;
    }

    return {
      now, radio: node, name: radio.name, seen: radio.seen.getTime(), online: isOnline(radio, now),
      max_bytes: MAX_BYTES, radios,
      ...(radio.public_key ? { public_key: radio.public_key } : {}), ...(advert ? { advert: advertView(advert, now) } : {}),
      channel_slots: radio.channel_slots ?? [], ...(change ? { channel_change: changeView(change, now) } : {}),
      can_add_contacts: radio.can_add_contacts === true, ...(added ? { contact_change: settingsView(added, now) } : {}),
      settings: radio.settings ?? {}, ...(setting ? { settings_change: settingsView(setting, now) } : {}),
      can_reset_path: radio.can_reset_path === true, ...(path ? { path_change: pathView(path, now) } : {}),
      conversations: [...talks.values()].sort((a, b) => (b.last?.ts ?? 0) - (a.last?.ts ?? 0) || a.name.localeCompare(b.name)),
    };
  }

  /** One conversation, oldest first: the newest `limit` messages before `before`. */
  async function messages(params) {
    const key = params.get("with");
    const { kind, field, value } = parseKey(key);
    await ensureIndexes();
    const radio = pickOne(await all(), params.get("radio"));
    if (!radio) return { now: Date.now(), radio: null, with: key, more: false, messages: [] };
    const { node, contacts } = radio;
    const number = (name) => (/^\d{1,15}$/.test(params.get(name) ?? "") ? Number(params.get(name)) : 0);
    const limit = Math.min(number("limit") || 50, 200);
    const before = number("before") ? { $lt: new Date(number("before")) } : null;
    const options = { maxTimeMS: MAX_TIME_MS };
    const [heard, sent] = await Promise.all([
      radioLog.find({ node, kind, [field]: value, ...(before && { ts: before }) }, options).sort({ ts: -1 }).limit(limit + 1).toArray(),
      outbox.find({ node, to: key, ...(before && { created: before }) }, options).sort({ created: -1 }).limit(limit + 1).toArray(),
    ]);
    const now = Date.now();
    const both = [...heard.map((e) => heardView(e, contacts)), ...sent.map((d) => sentView(d, now))].sort((a, b) => b.ts - a.ts);
    return { now, radio: node, with: key, more: both.length > limit, messages: both.slice(0, limit).reverse() };
  }

  /** Queue one message for one radio. With several radios, body.radio has to say which. */
  async function send(body, now = new Date()) {
    if (!isObject(body)) throw new Invalid("send one JSON object");
    const { value, kind } = parseKey(body.to);
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) throw new Invalid('"text" is empty');
    if (/[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) throw new Invalid('"text" holds control characters');
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    let name = value;
    let room = MAX_BYTES;
    if (kind === "channel_message") {
      if (!radio.channels.includes(value)) throw new Refused(404, "The radio has no channel with that name");
      room -= Buffer.byteLength(`${radio.name}: `); // the radio puts its own name in front
    } else {
      const contact = radio.contacts.find((c) => c.public_key.startsWith(value));
      if (!contact || !TALKS.includes(contact.kind)) throw new Refused(404, "The radio has no such person or room in its contacts");
      name = contact.name || value;
    }
    const size = Buffer.byteLength(text);
    if (size > room) throw new Invalid(`the message is ${size} bytes; ${room} fit here`);
    await spareAirtime(radio, now);
    return sentView(await queue(radio, { to: body.to, to_name: name, text }, body, now), now);
  }

  /** Announce the radio: to those in direct range, or with flood through every repeater. */
  async function advert(body, now = new Date()) {
    if (!isObject(body) || typeof body.flood !== "boolean") throw new Invalid('"flood" must be true or false');
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    const to = body.flood ? "advert:flood" : "advert:hop";
    if (body.flood && await outbox.countDocuments({ node: radio.node, to, status: { $in: ["queued", "taken", "sending", "sent", "unconfirmed"] }, created: { $gt: new Date(now - FLOOD_ADVERT_MS) } })) {
      throw new Refused(429, `Not sent: one flood advert every ${FLOOD_ADVERT_MS / 60000} minutes is enough, because every repeater passes it on`);
    }
    await spareAirtime(radio, now);
    return advertView(await queue(radio, { to, text: "" }, body, now), now);
  }

  /** Let the radio join or leave a channel. Nothing is transmitted, so this has no part in the limits. */
  async function channel(body, now = new Date()) {
    if (!isObject(body) || !["join", "leave"].includes(body.action)) throw new Invalid('"action" must be join or leave');
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || /[\u0000-\u001f\u007f]/.test(name)) throw new Invalid("the channel needs a name");
    if (Buffer.byteLength(name) > MAX_CHANNEL_NAME) throw new Invalid(`the channel's name is longer than ${MAX_CHANNEL_NAME} bytes`);
    const args = { name };
    if (body.action === "leave") {
      if (!Number.isInteger(body.slot)) throw new Invalid('"slot" is required to leave a channel');
      args.slot = body.slot;
    } else {
      const key = typeof body.key === "string" ? body.key.replace(/\s/g, "").toLowerCase() : "";
      if (name === "#") throw new Invalid("the channel needs a name after the #");
      if (name.startsWith("#") && key) throw new Invalid("a channel with # has no key of its own: leave the key empty, or the # out");
      if (key && !/^[0-9a-f]{32}$/.test(key)) throw new Invalid("the key must be 32 characters, 0 to 9 and a to f");
      if (!key && !name.startsWith("#") && name !== "Public") throw new Invalid("this channel needs its key; only names that start with # work without one");
      if (key) args.key = key;
    }
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    if (body.action === "leave" && !radio.channel_slots?.some((c) => c.slot === args.slot && c.name === name)) throw new Refused(404, "The radio has no such channel");
    return changeView(await queueChange(radio, { to: `channels:${body.action}`, to_name: name, args }, body, now), now);
  }

  /** Put someone in the radio's contacts. Nothing is transmitted. */
  async function addContact(body, now = new Date()) {
    if (!isObject(body)) throw new Invalid("send one JSON object");
    const args = toContact(body);
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    if (!radio.can_add_contacts) throw new Refused(409, "This radio's bridge is too old to add contacts: update and restart it");
    if (args.public_key === radio.public_key) throw new Refused(409, "That is this radio itself");
    const same = radio.contacts.find((c) => c.public_key === args.public_key);
    if (same) throw new Refused(409, `The radio already has this contact: ${same.name || args.public_key.slice(0, 12)}`);
    return settingsView(await queueChange(radio, { to: "contacts:add", to_name: `Add ${args.name}`, args }, body, now), now);
  }

  /** Forget the saved route to one contact, so that the next message floods. Nothing is transmitted. */
  async function resetPath(body, now = new Date()) {
    if (!isObject(body)) throw new Invalid("send one JSON object");
    const key = typeof body.to === "string" ? body.to.match(CONTACT)?.[1] : undefined;
    if (!key) throw new Invalid('"to" must be contact:<first 12 characters of the public key>');
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    if (!radio.can_reset_path) throw new Refused(409, "This radio's bridge is too old to clear a path: update and restart it");
    const contact = radio.contacts.find((c) => c.public_key.startsWith(key));
    if (!contact) throw new Refused(404, "The radio has no such contact");
    return pathView(await queueChange(radio, { to: `path:${key}`, to_name: `Clear the path to ${contact.name || key}` }, body, now), now);
  }

  /** Whose adverts one radio heard lately and who is not in its contacts, newest first. */
  async function heardContacts(params = new URLSearchParams()) {
    await ensureIndexes();
    const now = Date.now();
    const radio = pickOne(await all(), params.get("radio"));
    if (!radio) return { now, radio: null, heard: [] };
    const adverts = await radioLog.aggregate([
      { $match: { node: radio.node, kind: "packet", ts: { $gt: new Date(now - HEARD_DAYS * 86400000) }, "data.type": "advert" } },
      { $sort: { ts: -1 } },
      { $group: { _id: "$data.public_key", last: { $first: { ts: "$ts", data: { public_key: "$data.public_key", name: "$data.name", node_kind: "$data.node_kind" } } } } },
    ], { maxTimeMS: MAX_TIME_MS, allowDiskUse: true }).toArray();
    return { now, radio: radio.node, heard: toHeard(adverts, radio).slice(0, 500) };
  }

  /** Change the radio's own settings, or restart it. */
  async function settings(body, now = new Date()) {
    if (!isObject(body)) throw new Invalid("send one JSON object");
    const { args, names } = body.restart === true ? { names: ["Restart"] } : toSettings(body);
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    const most = radio.settings?.max_tx_power;
    if (args?.tx_power > most) throw new Invalid(`this radio's transmit power goes up to ${most} dBm`);
    return settingsView(await queueChange(radio, { to: args ? "settings:change" : "settings:restart", to_name: names.join(", "), ...(args ? { args } : {}) }, body, now), now);
  }

  /** Ask something of a repeater. What exactly is kept in memory only. */
  async function askRepeater(body, now = new Date()) {
    if (!isObject(body)) throw new Invalid("send one JSON object");
    const { action, args, says } = toRequest(body);
    await ensureIndexes();
    const radio = pickOne(await all(), body.radio);
    if (!radio) throw new Refused(409, "The radio bridge has not reported yet");
    const contact = /^[0-9a-f]{12}$/.test(body.repeater) && radio.contacts.find((c) => c.kind === "repeater" && c.public_key.startsWith(body.repeater));
    if (!contact) throw new Refused(404, "The radio has no such repeater in its contacts");
    for (const [ms, most, period] of ASKS) {
      if (await outbox.countDocuments({ node: radio.node, airtime: "repeater", created: { $gt: new Date(now - ms) } }) >= most) {
        throw new Refused(429, `Not sent: at most ${most} repeater requests a ${period} from one radio, because everyone shares the airtime`);
      }
    }
    const _id = new ObjectId();
    memory.add(String(_id), { args, says, node: radio.node, repeater: body.repeater, created: now });
    const doc = await queue(radio, { _id, to: `repeater:${action}:${body.repeater}`, to_name: contact.name || body.repeater, text: "", airtime: "repeater" }, body, now);
    return requestView(doc, now);
  }

  const requestView = (doc, now) => {
    const [, action, repeater] = doc.to.split(":");
    const kept = memory.get(String(doc._id));
    return { id: String(doc._id), repeater, action, what: kept?.says ?? action, ts: doc.created.getTime(), ...outcome(doc, now), ...(kept?.answer ? { answer: kept.answer } : {}) };
  };

  /** The repeaters one radio knows, who is logged in, and what was asked lately, newest first. */
  async function repeaters(params = new URLSearchParams()) {
    await ensureIndexes();
    const now = new Date();
    memory.forget(now, TAKE_WITHIN_MS);
    const radio = pickOne(await all(), params.get("radio"));
    if (!radio) return { now: now.getTime(), radio: null, online: false, repeaters: [], requests: [] };
    const asked = await outbox.find({ node: radio.node, airtime: "repeater", created: { $gt: new Date(now - memory.keepMs) } }, { maxTimeMS: MAX_TIME_MS }).sort({ created: -1 }).limit(50).toArray();
    return {
      now: now.getTime(), radio: radio.node, online: isOnline(radio, now),
      repeaters: radio.contacts.filter((c) => c.kind === "repeater").map(({ public_key, name }) => {
        const key = public_key.slice(0, 12);
        return { key, name, login: memory.login(radio.node, key, now) };
      }).sort((a, b) => !!b.login - !!a.login || a.name.localeCompare(b.name)),
      requests: asked.map((doc) => requestView(doc, now)),
    };
  }

  async function queueChange(radio, what, body, now) {
    if (await outbox.countDocuments({ node: radio.node, airtime: false, status: "queued", created: { $gt: new Date(now - TAKE_WITHIN_MS) } }) >= MAX_WAITING) {
      throw new Refused(429, "Too many changes are waiting for the radio");
    }
    return queue(radio, { ...what, text: "", airtime: false }, body, now);
  }

  async function spareAirtime(radio, now) {
    for (const [ms, most, period] of [[60000, perMinute, "minute"], [3600000, perHour, "hour"]]) {
      if (await outbox.countDocuments({ node: radio.node, airtime: { $exists: false }, created: { $gt: new Date(now - ms) } }) >= most) {
        throw new Refused(429, `Not sent: at most ${most} messages a ${period} from one radio, because everyone shares the airtime`);
      }
    }
  }

  async function queue(radio, what, body, now) {
    const doc = {
      _id: new ObjectId(), node: radio.node, ...(radio.public_key ? { radio_key: radio.public_key } : {}), ...what, status: "queued", created: now, updated: now,
      via: body.via === "web" ? "web" : "api", ...(isText(body.by, 64) ? { by: body.by } : {}),
    };
    await outbox.insertOne(doc);
    return doc;
  }

  /** The oldest waiting message, given out once, so that nothing is sent twice. */
  async function next(now = new Date()) {
    // args can hold a channel's key: gone as soon as it is handed over, or too late to be.
    memory.forget(now, TAKE_WITHIN_MS);
    await outbox.updateMany({ args: { $exists: true }, created: { $lt: new Date(now - TAKE_WITHIN_MS) } }, { $unset: { args: "" } });
    const doc = await outbox.findOneAndUpdate(
      { status: "queued", created: { $gt: new Date(now - TAKE_WITHIN_MS) } },
      { $set: { status: "taken", updated: now } },
      { sort: { created: 1 }, returnDocument: "after" },
    );
    if (!doc) return { message: null };
    if (doc.airtime === "repeater") {
      doc.args = memory.take(String(doc._id));
      if (!doc.args) {
        await outbox.updateOne({ _id: doc._id }, { $set: { status: "failed", detail: "Not sent: the server restarted meanwhile. Try again" } });
        return next(now);
      }
    } else if (doc.args) await outbox.updateOne({ _id: doc._id }, { $unset: { args: "" } });
    return { message: { id: String(doc._id), node: doc.node, ...(doc.radio_key ? { radio_key: doc.radio_key } : {}), to: doc.to, text: doc.text, ...(doc.args ? { args: doc.args } : {}), expires: (doc.created.getTime() + TAKE_WITHIN_MS) / 1000 } };
  }

  async function result(body, now = new Date()) {
    if (!isObject(body) || !/^[0-9a-f]{24}$/.test(body.id) || !RESULTS.includes(body.status)) throw new Invalid("needs id and status");
    const detail = isText(body.detail, 300) ? { detail: body.detail } : {};
    // "sending" can arrive again after the final result; it must not replace it.
    const from = body.status === "sending" ? ["queued", "taken"] : ["queued", "taken", "sending"];
    const done = await outbox.updateOne({ _id: new ObjectId(body.id), status: { $in: from } }, { $set: { status: body.status, updated: now, ...detail } });
    if (done.modifiedCount === 1) memory.answered(body.id, body, now);
    return { stored: done.modifiedCount === 1 };
  }

  async function report(body, now = new Date()) {
    const { node, ...rest } = toState(body, now);
    const known = await state.findOne({ _id: node }, { maxTimeMS: MAX_TIME_MS });
    // Two radios under one name would mix their messages, so the one that was there first keeps it while it runs.
    if (known?.public_key && rest.public_key && known.public_key !== rest.public_key && isOnline(known, now)) {
      await state.updateOne({ _id: node }, { $set: { clash: { name: rest.name, seen: now } } });
      throw new Refused(409, `the radio ${rest.name} also calls itself "${node}": give it a name of its own in its config.toml`);
    }
    await state.updateOne({ _id: node }, { $set: { node, ...rest } }, { upsert: true });
    return { stored: true };
  }

  return { overview, messages, send, advert, channel, addContact, resetPath, heardContacts, settings, repeaters, askRepeater, next, result, report };
}
