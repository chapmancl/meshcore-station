import assert from "node:assert/strict";
import { test } from "node:test";
import { advertNote, answerRows, changedSettings, changeNote, duration, findTalks, firstRadio, heardGroups, isRisky, link, logDetails, logLine, mergeMessages, messageNote, pageNumbers, readReply, readState, requestNote, settingsNote, typedContact, writeReply } from "../public/view.js";
import { createApp } from "../server.js";

test("the page server passes reads to the API and nothing else", async (t) => {
  t.mock.method(console, "error", () => {});
  const down = createApp({ apiUrl: "http://127.0.0.1:1" }).listen(0, "127.0.0.1");
  t.after(() => down.close());
  await new Promise((resolve) => down.once("listening", resolve));
  const base = `http://127.0.0.1:${down.address().port}`;
  assert.equal((await fetch(`${base}/api/v1/readings`, { method: "POST" })).status, 405);
  assert.equal((await fetch(`${base}/api/v1/readings`)).status, 404);
  assert.equal((await fetch(`${base}/..%2fserver.js`)).status, 404);
  assert.equal((await fetch(`${base}/config.json`)).status, 404);
  for (const file of ["/", "/app.js", "/dom.js", "/log.js", "/view.js", "/style.css", "/icon.svg"]) assert.equal((await fetch(base + file)).status, 200);
  assert.equal((await fetch(`${base}/api/v1/sensors`)).status, 404);
  assert.equal((await fetch(`${base}/api/v1/log?q=x`)).status, 502);
});

test("log entries read as a line and a list, in the old format too", () => {
  const entry = { kind: "packet", summary: "Advert from Hill, 2 hops", data: { type: "advert", hops: 2, path: ["12fa A", "b8bb"], rssi_dbm: -60, snr_db: 12, text: null } };
  assert.deepEqual(logLine(entry), { tag: "Advert", text: "Advert from Hill, 2 hops", signal: "-60 dBm · SNR 12" });
  assert.deepEqual(logDetails(entry)[2], ["Path", "12fa A → b8bb"]);
  assert.equal(logDetails(entry).length, 5);
  assert.deepEqual(logLine({ kind: "packet", data: { payload_typename: "REQ", rssi: -60 } }), { tag: "Req", text: "No description", signal: "-60 dBm" });
  assert.equal(link(readState("?tab=log&show=messages&q=hi"), {}), "?tab=log&show=messages&q=hi");
});

test("page links show both ends and the pages nearby", () => {
  assert.deepEqual(pageNumbers(1, 1), [1]);
  assert.deepEqual(pageNumbers(1, 4), [1, 2, 3, 4]);
  assert.deepEqual(pageNumbers(10, 20), [1, null, 8, 9, 10, 11, 12, null, 20]);
  const state = readState("?tab=log&page=3&size=50");
  assert.equal(link(state, {}), "?tab=log&page=3&size=50");
  assert.equal(link(state, { size: 25, page: 1 }), "?tab=log");
  assert.deepEqual([readState("?page=-2&size=7").page, readState("?page=x&size=7").size], [1, 25]);
});

test("only what was changed in the settings goes to the radio", () => {
  const now = { tx_power: 20, share_position: false, auto_add: ["people"] };
  const form = { name: "A", tx_power: 20, lat: null, lon: null, share_position: false, auto_add: ["people"] };
  assert.deepEqual(changedSettings(form, now, "A"), {});
  assert.deepEqual(changedSettings({ ...form, name: "B", lat: 1, lon: 2, auto_add: [] }, now, "A"), { name: "B", position: { lat: 1, lon: 2 }, auto_add: [] });
  assert.deepEqual(changedSettings(form, { ...now, lat: 1, lon: 2 }, "A"), { position: null });
  assert.match(settingsNote({ what: "Name", status: "done", ts: 0 }, 0), /^Name · Done · /);
  assert.deepEqual([duration(59), duration(3700), duration(90000)], ["0 min", "1 h 1 min", "1 d 1 h"]);
});

test("a repeater's answers in words", () => {
  assert.deepEqual(answerRows({ status: { bat: 4100, uptime: 7200, airtime: 72 } }).rows, [["Battery", "4.10 V"], ["Running for", "2 h 0 min"], ["Time sending", "1 min (1.0 %)"]]);
  assert.deepEqual(answerRows({ neighbours: [{ key: "ab", name: null, seconds: 60, snr: -3 }] }).table.rows, [["ab", "1 min ago", "-3"]]);
  assert.deepEqual(answerRows({ telemetry: [{ channel: 1, type: "gps", value: { latitude: 1 } }] }).rows, [["gps (1)", '{"latitude":1}']]);
  assert.deepEqual([answerRows(undefined), answerRows({ reply: "OK" })], [{}, { text: "OK" }]);
  assert.equal(requestNote({ status: "failed", detail: "Not sent: too late" }), "Failed · too late");
  assert.deepEqual(["set tx", "set radio 1", "tempradio 1", "set name x", "ver", "set txdelay 1"].map(isRisky), [true, true, true, false, false, false]);
  assert.equal(readState("?tab=repeaters").tab, "repeaters");
});

test("messages: the address, the note under a message and merging pages", () => {
  assert.equal(link(readState("?tab=messages&talk=channel%3APublic"), {}), "?tab=messages&talk=channel%3APublic");
  assert.equal(link(readState("?tab=nonsense"), {}), "?tab=messages");
  assert.equal(link(readState("?tab=radio&radio=van"), {}), "?tab=radio&radio=van");
  assert.match(advertNote({ flood: true, status: "failed", detail: "Not sent: no", ts: 0 }, 0), /^Flood advert · Not sent · no · /);
  assert.equal(advertNote(undefined, 0), "");
  assert.match(changeNote({ change: "join", name: "#hiking", status: "failed", detail: "no room", ts: 0 }, 0), /^Join #hiking · Failed · no room · /);
  assert.equal(link(readState("?tab=messages&radio=van&talk=channel%3APublic"), {}), "?tab=messages&radio=van&talk=channel%3APublic");
  const radios = [{ radio: "a", online: false }, { radio: "b", online: true }];
  assert.deepEqual([firstRadio(radios, "a"), firstRadio(radios, "gone"), firstRadio(radios.slice(0, 1), null), firstRadio([], null)], ["a", "b", "a", null]);
  assert.equal(messageNote({ mine: true, status: "failed", detail: "Not sent: the radio bridge is not running", via: "web" }), "Not sent · the radio bridge is not running");
  assert.equal(messageNote({ mine: true, status: "sent", via: "api", by: "script" }), "Sent · by script");
  const merged = mergeMessages([{ id: "a", ts: 1 }, { id: "b", ts: 3, status: "queued" }], [{ id: "b", ts: 3, status: "sent" }, { id: "c", ts: 2 }]);
  assert.deepEqual(merged.map((m) => m.id + (m.status ?? "")), ["a", "c", "bsent"]);
  assert.equal(findTalks([{ name: "Public", kind: "channel", last: { text: "Hello" } }, { name: "Bob", kind: "companion" }], "hello pub").length, 1);
});

test("a reply names who it answers", () => {
  assert.deepEqual(readReply("@[Ann \u{1F43B} (hill)] yes\nand no"), { to: "Ann \u{1F43B} (hill)", text: "yes\nand no" });
  assert.deepEqual(readReply("@[A]B] hi"), { to: "A]B", text: "hi" });
  for (const plain of ["hello @[Ann] hi", "@[Ann]", "@[Ann] ", "@[] x", "@Ann hi", ""]) assert.equal(readReply(plain), null);
  assert.equal(writeReply("Ann", ""), "@[Ann] ");
  assert.equal(writeReply("Ann", "typed"), "@[Ann] typed");
  assert.equal(writeReply("Bob", "@[Ann] typed"), "@[Bob] typed");
  assert.equal(writeReply("Bob", "@[Ann]"), "@[Bob] ");
});

test("new contacts: the list of those heard, and what was typed", () => {
  const now = 1e12;
  const heard = [{ public_key: "ab".repeat(32), name: "Tower", kind: "repeater", ts: now - 7200000 }, { public_key: "cd".repeat(32), name: "Ann", kind: "companion", ts: now }];
  assert.deepEqual(heardGroups(heard, now), [["People", [["cd".repeat(32), "Ann (cdcdcdcd), heard just now"]]], ["Repeaters", [["ab".repeat(32), "Tower (abababab), heard 2 h ago"]]]]);
  assert.deepEqual(typedContact({ key: " meshcore://11ab ", name: " ", kind: "sensor" }), { link: "meshcore://11ab" });
  assert.deepEqual(typedContact({ key: "MeshCore://11ab", name: "Ann", kind: "sensor" }), { link: "MeshCore://11ab", name: "Ann" });
  assert.deepEqual(typedContact({ key: " ab ", name: "Ann", kind: "companion" }), { public_key: "ab", name: "Ann", kind: "companion" });
});
