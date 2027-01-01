// Messages. Without a database this runs on a small stand-in for the few calls radio.js makes. With
//   MONGO_TEST_URI=... node --test test/radio.test.js
// it uses the real one: three collections with random names, dropped afterwards, and nothing else.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, beforeEach, test } from "node:test";
import { MongoClient } from "mongodb";
import { createRadio } from "../radio.js";
import { createApp } from "../server.js";

const get = (doc, path) => path.split(".").reduce((v, k) => v?.[k], doc);
const eq = (a, b) => String(a?.valueOf()) === String(b?.valueOf());
const fits = (doc, filter) => Object.entries(filter).every(([k, want]) => {
  const v = get(doc, k);
  if (want?.$exists !== undefined) return (v !== undefined) === want.$exists;
  if (want?.$ne !== undefined) return !eq(v, want.$ne);
  if (want?.$in) return want.$in.some((w) => eq(v, w));
  if (want?.$lt || want?.$gt) return (!want.$lt || v < want.$lt) && (!want.$gt || v > want.$gt);
  return eq(v, want);
});
class Fake {
  docs = [];
  sorted(sort, docs = this.docs) {
    const [[key, way]] = Object.entries(sort);
    return [...docs].sort((a, b) => way * (get(a, key) > get(b, key) ? 1 : get(a, key) < get(b, key) ? -1 : 0));
  }
  async createIndex() {}
  async insertOne(doc) { this.docs.push({ ...doc }); return { insertedId: doc._id }; }
  async countDocuments(f) { return this.docs.filter((d) => fits(d, f)).length; }
  async findOne(f) { return this.docs.find((d) => fits(d, f)) ?? null; }
  find(f) {
    let out = this.docs.filter((d) => fits(d, f));
    const cursor = { sort: (s) => { out = this.sorted(s, out); return cursor; }, limit: (n) => { out = out.slice(0, n); return cursor; }, toArray: async () => out };
    return cursor;
  }
  async updateMany(f, { $unset }) { for (const d of this.docs.filter((x) => fits(x, f))) for (const k of Object.keys($unset)) delete d[k]; }
  async updateOne(f, { $set, $unset = {} }, { upsert } = {}) {
    let doc = this.docs.find((d) => fits(d, f));
    if (!doc && upsert) this.docs.push(doc = { ...f });
    if (doc) Object.assign(doc, $set);
    if (doc) for (const k of Object.keys($unset)) delete doc[k];
    return { modifiedCount: doc ? 1 : 0 };
  }
  async findOneAndUpdate(f, { $set }, { sort }) {
    const doc = this.sorted(sort).find((d) => fits(d, f));
    return doc ? { ...Object.assign(doc, $set) } : null;
  }
  aggregate(stages) {
    const seen = new Map();
    const match = stages.find((s) => s.$match)?.$match ?? {};
    const { _id } = stages.find((s) => s.$group).$group;
    for (const d of this.sorted(stages.find((s) => s.$sort).$sort, this.docs.filter((x) => fits(x, match)))) {
      const id = typeof _id === "string" ? get(d, _id.slice(1)) : Object.fromEntries(Object.entries(_id).map(([k, p]) => [k, get(d, p.slice(1))]));
      if (!seen.has(JSON.stringify(id))) seen.set(JSON.stringify(id), { _id: id, last: d });
    }
    return { toArray: async () => [...seen.values()] };
  }
}

const uri = process.env.MONGO_TEST_URI;
const BOB = "a1b2c3d4e5f6" + "0".repeat(52);
const ROOM = "bbbbbbbbbbbb" + "0".repeat(52);
const RPT = "cccccccccccc" + "0".repeat(52);
const bob = "contact:a1b2c3d4e5f6";
let client, parts, radio;
const wipe = () => Promise.all(Object.values(parts).map((c) => c.deleteMany({})));

before(async () => {
  if (!uri) return;
  client = await new MongoClient(uri).connect();
  const name = `radiotest_${randomBytes(6).toString("hex")}`;
  parts = Object.fromEntries(["radioLog", "outbox", "state"].map((p) => [p, client.db().collection(`${name}_${p}`)]));
});
after(async () => {
  if (!uri) return;
  for (const c of Object.values(parts)) await c.drop().catch(() => {});
  await client.close();
});
beforeEach(async () => {
  if (uri) await wipe();
  else parts = { radioLog: new Fake(), outbox: new Fake(), state: new Fake() };
  radio = createRadio({ ...parts, perMinute: 3, perHour: 4 });
  await radio.report({
    node: "companion", name: "BASE1", channels: ["Public", "Public", ""],
    contacts: [{ public_key: BOB, name: "Bob", kind: "companion", secret: "x" }, { public_key: ROOM, name: "Lodge", kind: "room server" },
      { public_key: RPT, name: "Tower", kind: "repeater" }, { public_key: "short" }],
  });
});
const heard = (kind, ts, data, from) => parts.radioLog.insertOne({ _id: randomBytes(8).toString("hex"), node: "companion", kind, ts: new Date(ts), data, ...(from ? { from } : {}) });

test("conversations hold what was heard and what was sent", async () => {
  const t = Date.now() - 100000;
  await heard("channel_message", t, { channel: "Public", text: "Ann: hello: there", SNR: 12.5 });
  await heard("direct_message", t + 1000, { pubkey_prefix: "a1b2c3d4e5f6", text: "hi" }, "Bob");
  await heard("direct_message", t + 1500, { pubkey_prefix: "bbbbbbbbbbbb", signature: "a1b2c3d4", text: "in the room" }, "Lodge");
  await heard("channel_message", t + 1600, { channel: "Old", text: "Zed: gone" });
  await heard("packet", t + 1700, { type: "advert" });
  await radio.send({ to: bob, text: " hello Bob \n", by: "script", via: "api" });

  const { conversations, online, name } = await radio.overview();
  assert.deepEqual([online, name], [true, "BASE1"]);
  assert.deepEqual(conversations.map((c) => [c.name, c.can_send, c.last?.text]), [
    ["Bob", true, "hello Bob"], ["Old", false, "gone"], ["Lodge", true, "in the room"], ["Public", true, "hello: there"]]);
  assert.equal(conversations[2].last.from, "Bob");

  const talk = await radio.messages(new URLSearchParams({ with: bob }));
  assert.deepEqual(talk.messages.map((m) => [m.mine, m.text, m.status, m.by]), [[false, "hi", undefined, undefined], [true, "hello Bob", "queued", "script"]]);
  const one = await radio.messages(new URLSearchParams({ with: bob, limit: "1" }));
  assert.deepEqual([one.more, one.messages[0].text], [true, "hello Bob"]);
  const older = await radio.messages(new URLSearchParams({ with: bob, before: String(one.messages[0].ts) }));
  assert.deepEqual([older.more, older.messages.map((m) => m.text)], [false, ["hi"]]);
});

const VAN = "dd".repeat(32);
const van = { node: "van", name: "BASE1-van", public_key: VAN, channels: ["Public"], contacts: [{ public_key: BOB, name: "Bobby", kind: "companion" }] };
const query = (o) => new URLSearchParams(o);

test("with two radios each has its own conversations, and nothing is sent without a choice", async () => {
  assert.equal((await radio.overview()).radio, "companion"); // one radio: no choice needed
  await radio.report(van);
  const t = Date.now() - 100000;
  await heard("direct_message", t, { pubkey_prefix: "a1b2c3d4e5f6", text: "to the house" }, "Bob");
  await parts.radioLog.insertOne({ _id: "v1", node: "van", kind: "direct_message", ts: new Date(t), data: { pubkey_prefix: "a1b2c3d4e5f6", text: "to the van" }, from: "Bobby" });

  const none = await radio.overview();
  assert.deepEqual([none.radio, none.conversations, none.radios.map((r) => [r.radio, r.name, r.online])], [null, [], [["companion", "BASE1", true], ["van", "BASE1-van", true]]]);
  await assert.rejects(radio.messages(query({ with: bob })), (e) => e.status === 409 && /companion \(BASE1\), van \(BASE1-van\)/.test(e.message));
  await assert.rejects(radio.send({ to: bob, text: "x" }), (e) => e.status === 409);
  for (const wrong of ["boat", { $ne: 1 }, 7]) await assert.rejects(radio.send({ radio: wrong, to: bob, text: "x" }), (e) => e.status === 404);
  await assert.rejects(radio.send({ radio: "van", to: "contact:bbbbbbbbbbbb", text: "x" }), /no such person/); // only the other radio knows it
  assert.equal(await parts.outbox.countDocuments({}), 0);

  const sent = await radio.send({ radio: "van", to: bob, text: "from the van" });
  assert.equal(sent.radio, "van");
  const texts = async (r) => (await radio.messages(query({ radio: r, with: bob }))).messages.map((m) => m.text);
  assert.deepEqual([await texts("companion"), await texts("van")], [["to the house"], ["to the van", "from the van"]]);
  const last = async (r) => (await radio.overview(query({ radio: r }))).conversations.find((c) => c.key === bob).last.text;
  assert.deepEqual([await last("companion"), await last("van")], ["to the house", "from the van"]);
  const { message } = await radio.next();
  assert.deepEqual([message.node, message.radio_key], ["van", VAN]);

  // The radio's own name works as well, unless two share it.
  assert.equal((await radio.overview(query({ radio: "base1-VAN" }))).radio, "van");
  await radio.report({ node: "boat", name: "BASE1-van", public_key: "ff".repeat(32), channels: [], contacts: [] });
  await assert.rejects(radio.send({ radio: "BASE1-van", to: bob, text: "x" }), /Several radios/);
  assert.equal((await radio.overview(query({ radio: "van" }))).radio, "van");

  // One radio's limit does not use up the other's.
  for (const text of ["2", "3"]) await radio.send({ radio: "van", to: bob, text });
  await assert.rejects(radio.send({ radio: "van", to: bob, text: "4" }), /3 messages a minute/);
  await radio.send({ radio: "companion", to: bob, text: "ok" });
});

test("a second radio cannot take over a name in use", async () => {
  await radio.report(van);
  const other = { ...van, name: "Boat", public_key: "ee".repeat(32), channels: [] };
  await assert.rejects(radio.report(other), (e) => e.status === 409);
  await radio.report(van);
  const shown = (await radio.overview(query({ radio: "van" })));
  assert.deepEqual([shown.name, shown.radios[1].clash], ["BASE1-van", "Boat"]);
  await radio.report(other, new Date(Date.now() + 26 * 60000)); // the first is gone: the name is free
  assert.equal((await radio.overview(query({ radio: "van" }))).name, "Boat");
});

test("adverts go through the same queue, apart from the conversations, and floods are rare", async () => {
  for (const wrong of [{}, { flood: "yes" }, null]) await assert.rejects(radio.advert(wrong), /flood/);
  const { id } = await radio.advert({ flood: true, via: "web" });
  const { message } = await radio.next();
  assert.deepEqual([message.id, message.to, message.text], [id, "advert:flood", ""]);
  await assert.rejects(radio.advert({ flood: true }), (e) => e.status === 429 && /5 minutes/.test(e.message));
  await radio.result({ id, status: "failed", detail: "no" });
  await radio.advert({ flood: true }); // the first never went out
  const later = new Date(Date.now() + 1000);
  await radio.advert({ flood: false }, later);
  const shown = await radio.overview();
  assert.deepEqual([shown.advert.flood, shown.advert.status], [false, "queued"]);
  assert.ok(shown.conversations.every((c) => !c.key.startsWith("advert") && !c.last));
  await assert.rejects(radio.advert({ flood: false }, later), /3 messages a minute/); // one limit for all it sends
});

test("joining and leaving channels: the key does not stay, and no airtime is used", async () => {
  const KEY = "0123456789ABCDEF 0123456789abcdef";
  const keys = async () => (await parts.outbox.find({}).sort({ created: 1 }).toArray()).filter((d) => d.args).length;
  for (const [wrong, why] of [[{ name: "x" }, /join or leave/], [{ action: "join" }, /name/], [{ action: "join", name: "Family" }, /needs its key/],
    [{ action: "join", name: "Family", key: "12" }, /32 characters/], [{ action: "join", name: "#a", key: KEY }, /no key/], [{ action: "join", name: "#" }, /after the #/],
    [{ action: "join", name: "é".repeat(16), key: KEY }, /31 bytes/], [{ action: "leave", name: "Public" }, /slot/], [{ action: "leave", name: "Public", slot: 0 }, /no such channel/]]) {
    await assert.rejects(radio.channel(wrong), why);
  }
  await radio.channel({ action: "join", name: "Family", key: KEY });
  assert.equal(await keys(), 1);
  const { message } = await radio.next();
  assert.deepEqual([message.to, message.args], ["channels:join", { name: "Family", key: KEY.replace(" ", "").toLowerCase() }]);
  assert.equal(await keys(), 0);
  await radio.channel({ action: "join", name: "Late", key: KEY }, new Date(Date.now() - 100000));
  await radio.next(); // nobody took it in time
  assert.equal(await keys(), 0);

  await radio.report({ node: "companion", name: "BASE1", channels: ["Public"], contacts: [], channel_slots: [{ slot: 0, name: "Public", secret: "x" }, { slot: -1, name: "a" }, 7] });
  await radio.channel({ action: "leave", name: "Public", slot: 0 }, new Date(Date.now() + 1000));
  await radio.channel({ action: "join", name: "Public" }, new Date(Date.now() + 2000));
  const shown = await radio.overview();
  assert.deepEqual(shown.channel_slots, [{ slot: 0, name: "Public" }]);
  assert.deepEqual([shown.channel_change.change, shown.channel_change.name, shown.channel_change.status], ["join", "Public", "queued"]);
  assert.ok(!JSON.stringify(shown).includes("0123456789abcdef") && shown.conversations.every((c) => !c.key.startsWith("channels")));
  await radio.result({ id: message.id, status: "done" });
  for (const text of ["1", "2", "3"]) await radio.send({ to: "channel:Public", text }); // the changes did not count
});

test("adding a contact: who is offered, what is refused and what the bridge gets", async () => {
  const ann = { public_key: "ab".repeat(32), name: "Ann", kind: "companion" };
  await assert.rejects(radio.addContact(ann), (e) => e.status === 409 && /too old/.test(e.message));
  const state = { node: "companion", name: "BASE1", public_key: "ee".repeat(32), can_add_contacts: true, channels: ["Public"], contacts: [{ public_key: BOB, name: "Bob", kind: "companion" }] };
  await radio.report(state);
  const advert = (ts, public_key, name, node_kind = "companion", more = {}) => heard("packet", Date.now() - ts, { type: "advert", public_key, name, node_kind, ...more });
  await advert(5000, ann.public_key, "Old name");
  await advert(1000, ann.public_key, "Ann", "companion", { latitude: 1, raw_hex: "00" });
  await advert(2000, BOB, "Bob");
  await advert(3000, "cd".repeat(32), "Tower", "repeater");
  await advert(8 * 86400000, "ef".repeat(32), "Gone");
  await heard("packet", Date.now(), { type: "direct message" });
  const offered = await radio.heardContacts();
  assert.deepEqual(offered.heard.map(({ ts, ...c }) => c), [ann, { public_key: "cd".repeat(32), name: "Tower", kind: "repeater" }]);

  await assert.rejects(radio.addContact({ ...ann, public_key: BOB }), /already has this contact: Bob/);
  await assert.rejects(radio.addContact({ ...ann, public_key: "ee".repeat(32) }), /itself/);
  await assert.rejects(radio.addContact({ ...ann, radio: "boat" }), (e) => e.status === 404);
  await assert.rejects(radio.addContact(null), /JSON object/);
  const asked = await radio.addContact({ ...ann, via: "web" });
  assert.deepEqual([asked.what, asked.status], ["Add Ann", "queued"]);
  const { message } = await radio.next();
  assert.deepEqual([message.to, message.args], ["contacts:add", ann]);
  await radio.result({ id: message.id, status: "done" });
  const shown = await radio.overview();
  assert.deepEqual([shown.can_add_contacts, shown.contact_change.what, shown.contact_change.status], [true, "Add Ann", "done"]);
  assert.ok(shown.conversations.every((c) => !c.key.startsWith("contacts")));
  await radio.report({ ...state, contacts: [...state.contacts, ann] });
  assert.equal((await radio.heardContacts()).heard.length, 1);
  await radio.send({ to: `contact:${ann.public_key.slice(0, 12)}`, text: "hello" });
});

test("the radio's settings: what is reported, checked and handed over", async () => {
  await radio.report({ node: "companion", name: "BASE1", channels: [], contacts: [],
    settings: { tx_power: 20, max_tx_power: 22, lat: 1.5, model: "X".repeat(99), auto_add: ["people", "cats"], secret: "x", battery_mv: "4100", share_position: false } });
  const { settings } = await radio.overview();
  assert.deepEqual(settings, { tx_power: 20, max_tx_power: 22, lat: 1.5, share_position: false, model: "X".repeat(64), auto_add: ["people"] });
  const params = { frequency_mhz: 910.525, bandwidth_khz: 62.5, spreading_factor: 7, coding_rate: 5 };
  for (const [wrong, why] of [[{}, /nothing to change/], [{ name: " " }, /needs a name/], [{ name: "x".repeat(32) }, /31 bytes/], [{ position: { lat: 91, lon: 0 } }, /latitude/],
    [{ position: { lat: "1", lon: 0 } }, /latitude/], [{ position: 5 }, /position/], [{ share_position: 1 }, /share_position/], [{ tx_power: 0 }, /power/], [{ tx_power: 1.5 }, /whole/], [{ tx_power: 23 }, /up to 22/],
    [{ auto_add: ["cats"] }, /auto_add/], [{ params: { ...params, bandwidth_khz: 60 } }, /bandwidth/], [{ params: { ...params, spreading_factor: 4 } }, /spreading/], [{ params: { ...params, frequency_mhz: NaN } }, /frequency/], [{ restart: "yes" }, /nothing/]]) {
    await assert.rejects(radio.settings(wrong), why);
  }
  const asked = await radio.settings({ name: " Hilltop ", position: null, auto_add: ["sensors", "people"], params });
  assert.equal(asked.what, "Name, Position, Contacts to add, Frequency");
  const { message } = await radio.next();
  assert.deepEqual([message.to, message.args], ["settings:change", { name: "Hilltop", position: null, auto_add: ["people", "sensors"], params: [910.525, 62.5, 7, 5] }]);
  await radio.settings({ restart: true }, new Date(Date.now() + 1000));
  const shown = await radio.overview();
  assert.deepEqual([shown.settings_change.what, shown.settings_change.status, shown.conversations], ["Restart", "queued", []]);
});

test("repeaters: asked, handed over once, answered, and nothing secret stored", async () => {
  await radio.report({ node: "companion", name: "BASE1", channels: [], contacts: [{ public_key: RPT, name: "Tower", kind: "repeater" }, { public_key: BOB, name: "Bob", kind: "companion" }] });
  const repeater = RPT.slice(0, 12);
  for (const [wrong, why] of [[{ action: "login" }, /password/], [{ action: "login", password: "x".repeat(16) }, /15/], [{ action: "dance" }, /action/], [{ action: "constructor" }, /action/],
    [{ action: "command", command: " " }, /empty/], [{ action: "command", command: "ver\nerase" }, /control/], [{ action: "command", command: " erase" }, /erasing/], [{ action: "command", command: "set prv.key 00" }, /private/],
    [{ action: "command", command: "poweroff" }, /off/], [{ action: "command", command: "region load" }, /regions/], [{ action: "command", command: "password 0123456789abcdef" }, /15/],
    [{ action: "change", settings: {} }, /nothing/], [{ action: "change", settings: { "prv.key": "1" } }, /unknown/], [{ action: "change", settings: { tx: "99" } }, /power/], [{ action: "change", settings: { tx: 9 } }, /power/],
    [{ action: "change", settings: { radio: "910.525,62.5,7" } }, /Frequency/], [{ action: "change", settings: { name: "a\nb" } }, /Name/], [{ action: "change", settings: { "advert.interval": "5" } }, /60/]]) {
    await assert.rejects(radio.askRepeater({ repeater, ...wrong }), why);
  }
  await assert.rejects(radio.askRepeater({ repeater: BOB.slice(0, 12), action: "status" }), /no such repeater/);

  const asked = await radio.askRepeater({ repeater, action: "login", password: "hunter2" });
  assert.deepEqual([asked.what, asked.status, asked.answer], ["Log in", "queued", undefined]);
  const stored = async () => JSON.stringify(await parts.outbox.find({}).sort({ created: 1 }).toArray());
  assert.ok(!(await stored()).includes("hunter2"));
  const { message } = await radio.next();
  assert.deepEqual([message.to, message.args], [`repeater:login:${repeater}`, { password: "hunter2" }]);
  await radio.result({ id: asked.id, status: "done", login: { admin: true, seconds: 600 } });
  let seen = await radio.repeaters();
  assert.deepEqual(seen.repeaters.map((r) => [r.name, r.key, r.login?.admin]), [["Tower", repeater, true]]);

  const command = await radio.askRepeater({ repeater, action: "command", command: "set guest.password letmein" }, new Date(Date.now() + 1));
  assert.equal(command.what, "set guest.password •••");
  assert.equal((await radio.next()).message.args.command, "set guest.password letmein");
  await radio.result({ id: command.id, status: "done", login: null, answer: { reply: "OK" } });
  seen = await radio.repeaters();
  assert.deepEqual([seen.requests[0].answer, seen.repeaters[0].login], [{ reply: "OK" }, undefined]);
  assert.ok(!/letmein|hunter2|"reply"/.test(await stored() + JSON.stringify(seen).replace('"answer":{"reply":"OK"}', "")));
  assert.deepEqual((await radio.overview()).conversations.filter((c) => c.key.startsWith("repeater")), []);
  await radio.send({ to: bob, text: "hi" }); // repeater requests do not use up the messages
});

test("a repeater request whose password was lost is not sent, and there is a limit", async () => {
  await radio.report({ node: "companion", name: "BASE1", channels: [], contacts: [{ public_key: RPT, name: "Tower", kind: "repeater" }] });
  const repeater = RPT.slice(0, 12);
  await radio.askRepeater({ repeater, action: "login", password: "hunter2" });
  const restarted = createRadio(parts);
  assert.equal((await restarted.next()).message, null);
  assert.match((await restarted.repeaters()).requests[0].detail, /restarted/);
  for (let i = 1; i < 12; i++) await radio.askRepeater({ repeater, action: "status" });
  await assert.rejects(radio.askRepeater({ repeater, action: "status" }), /12 repeater requests a minute/);
});

test("a message is given out once and its result does not go backwards", async () => {
  const { id } = await radio.send({ to: "channel:Public", text: "one" });
  const { message } = await radio.next();
  assert.deepEqual([message.id, message.node, message.to, message.text], [id, "companion", "channel:Public", "one"]);
  assert.equal((await radio.next()).message, null);
  const status = async () => (await radio.messages(new URLSearchParams({ with: "channel:Public" }))).messages[0].status;
  await radio.result({ id, status: "sending" });
  assert.equal(await status(), "sending");
  await radio.result({ id, status: "sent" });
  await radio.result({ id, status: "sending" });
  assert.equal(await status(), "sent");
  await assert.rejects(radio.result({ id: "x", status: "sent" }));
});

test("a message nobody takes is never sent late", async () => {
  await radio.send({ to: bob, text: "late" }, new Date(Date.now() - 120000));
  assert.equal((await radio.next()).message, null);
  const [m] = (await radio.messages(new URLSearchParams({ with: bob }))).messages;
  assert.deepEqual([m.status, m.detail], ["failed", "Not sent: the radio bridge is not running"]);
});

test("what cannot be sent is refused, and so is too much", async () => {
  for (const body of [null, {}, { to: bob }, { to: bob, text: " " }, { to: "bob", text: "x" }, { to: "contact:cccccccccccc", text: "reboot" },
    { to: "contact:dddddddddddd", text: "x" }, { to: "channel:Nope", text: "x" }, { to: bob, text: "é".repeat(76) },
    { to: "channel:Public", text: "x".repeat(144) }, { to: bob, text: "a\u0000b" }, { to: { $ne: 1 }, text: "x" }]) await assert.rejects(radio.send(body), JSON.stringify(body));
  assert.equal(await parts.outbox.countDocuments({}), 0);
  await radio.send({ to: "channel:Public", text: "x".repeat(143) });
  await radio.send({ to: bob, text: "x".repeat(150) });
  await radio.send({ to: bob, text: "3" });
  await assert.rejects(radio.send({ to: bob, text: "4" }), /3 messages a minute/);
  await radio.send({ to: bob, text: "4" }, new Date(Date.now() + 61000));
  await assert.rejects(radio.send({ to: bob, text: "5" }, new Date(Date.now() + 130000)), /4 messages a hour/);
});

test("only the radio key opens messages", async () => {
  const [otherKey, radioKey] = ["sensor-key-0123456789", "radio-key-0123456789"];
  const app = (more) => createApp({ rejected: {}, radioLog: parts.radioLog, ping: async () => {}, radio, ...more });
  for (const bad of [undefined, "", "short"]) assert.throws(() => app({ radioKey: bad }), /RADIO_KEY/);
  for (const [options, key, want] of [[{ radioKey }, undefined, 401], [{ radioKey }, otherKey, 401], [{ radioKey }, radioKey, 200]]) {
    const server = app(options).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const url = `http://127.0.0.1:${server.address().port}/api/v1/radio`;
    const headers = key ? { "X-API-Key": key } : {};
    assert.equal((await fetch(url, { headers })).status, want);
    const sent = await fetch(`${url}/messages`, { method: "POST", headers, body: JSON.stringify({ to: bob, text: "x" }) });
    assert.equal(sent.status, want === 200 ? 202 : want);
    if (want === 200) assert.equal((await fetch(`${url}/messages`, { method: "POST", headers, body: '{"to":"x"}' })).status, 400);
    server.close();
    server.closeAllConnections();
  }
});

test("clearing a saved path: one contact, no airtime, not a conversation", async () => {
  const state = { node: "companion", name: "BASE1", channels: ["Public"], contacts: [{ public_key: BOB, name: "Bob", kind: "companion", path_hops: 3 }] };
  const to = `contact:${BOB.slice(0, 12)}`;
  await radio.report(state);
  await assert.rejects(radio.resetPath({ to }), (e) => e.status === 409 && /too old/.test(e.message));
  await radio.report({ ...state, can_reset_path: true });
  await assert.rejects(radio.resetPath({ to: "channel:Public" }), /contact:/);
  await assert.rejects(radio.resetPath({ to: "contact:000000000000" }), (e) => e.status === 404);
  const asked = await radio.resetPath({ to, via: "web" });
  assert.deepEqual([asked.conversation, asked.status], [to, "queued"]);
  const { message } = await radio.next();
  assert.deepEqual([message.to, message.args], [`path:${BOB.slice(0, 12)}`, undefined]);
  await radio.result({ id: message.id, status: "done" });
  const shown = await radio.overview();
  assert.deepEqual([shown.can_reset_path, shown.path_change.status, shown.path_change.conversation], [true, "done", to]);
  assert.equal(shown.conversations.find((c) => c.key === to).path_hops, 3);
  assert.ok(shown.conversations.every((c) => !c.key.startsWith("path")));
});
