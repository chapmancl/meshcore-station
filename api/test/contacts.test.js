import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { test } from "node:test";
import { toContact, toHeard } from "../contacts.js";

const KEY = "a1b2c3d4e5f6" + "0".repeat(52);

/** An advert as a radio sends it, signed. */
function advert({ about, start = [0x11, 0] }) {
  let pair;
  do pair = generateKeyPairSync("ed25519"); while (/^(00|ff)/.test(pair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("hex")));
  const { publicKey, privateKey } = pair;
  const head = Buffer.concat([publicKey.export({ format: "der", type: "spki" }).subarray(-32), Buffer.from([1, 2, 3, 4])]);
  const packet = Buffer.concat([Buffer.from(start), head, sign(null, Buffer.concat([head, about]), privateKey), about]);
  return { key: head.subarray(0, 32).toString("hex"), link: `meshcore://${packet.toString("hex")}` };
}

test("a contact link of the app", () => {
  const link = `meshcore://contact/add?name=Ann+%F0%9F%90%BB&public_key=${KEY.toUpperCase()}&type=3`;
  assert.deepEqual(toContact({ link }), { public_key: KEY, name: "Ann \u{1F43B}", kind: "room server" });
  assert.equal(toContact({ link, name: " Lodge " }).name, "Lodge");
  assert.equal(toContact({ link: `meshcore://contact/add?name=Ann&public_key=${KEY}` }).kind, "companion");
  assert.throws(() => toContact({ link: `meshcore://contact/add?name=Ann&public_key=${KEY}&type=9` }), /kind/);
});

test("a link that holds an advert, with and without a position and a route", () => {
  const plain = advert({ about: Buffer.concat([Buffer.from([0x81]), Buffer.from("Ann")]) });
  assert.deepEqual(toContact({ link: plain.link }), { public_key: plain.key, name: "Ann", kind: "companion" });
  const far = advert({ about: Buffer.concat([Buffer.from([0x92]), Buffer.alloc(8, 65), Buffer.from("Tower")]), start: [0x10, 9, 9, 9, 9, 0x42, 1, 2, 3, 4] });
  assert.deepEqual(toContact({ link: far.link }), { public_key: far.key, name: "Tower", kind: "repeater" });
  const nameless = advert({ about: Buffer.from([1]) });
  assert.throws(() => toContact({ link: nameless.link }), /needs a name/);
  assert.equal(toContact({ link: nameless.link, name: "Ann" }).name, "Ann");
  const { link } = plain;
  for (const wrong of [link.slice(0, -2), `${link}00`, link.replace("//11", "//15"), link.slice(0, 40), "meshcore://11", "meshcore://11ff"]) assert.throws(() => toContact({ link: wrong }), /damaged/);
});

test("what is refused", () => {
  const good = { public_key: KEY, name: "Ann" };
  assert.deepEqual(toContact({ ...good, public_key: ` ${KEY.slice(0, 32)} ${KEY.slice(32)}` }), { ...good, kind: "companion" });
  for (const [wrong, why] of [[{ public_key: "ab" }, /64 characters/], [{ public_key: undefined }, /64 characters/], [{ public_key: "00".repeat(32) }, /not the public key/], [{ name: " " }, /name/], [{ name: "a\nb" }, /name/],
    [{ name: "\u00e9".repeat(16) }, /31 bytes/], [{ kind: "cat" }, /kind/], [{ link: 5 }, /link/], [{ link: "https://example.org" }, /meshcore:/], [{ link: "meshcore://abc" }, /damaged/], [{ link: `meshcore://${"a".repeat(1000)}` }, /link/]]) {
    assert.throws(() => toContact({ ...good, ...wrong }), why);
  }
});

test("those heard, without the radio itself, its contacts and what it cannot keep", () => {
  const key = (n) => n.repeat(64);
  const from = (n, name, node_kind, ts) => ({ last: { ts: new Date(ts), data: { public_key: key(n), name, node_kind } } });
  const heard = toHeard([from("1", "Me", "companion", 1), from("2", "Bob", "companion", 2), from("3", "Ann", "companion", 3), from("4", "Tower", "repeater", 4),
    from("5", undefined, "companion", 5), from("6", "X", "unknown kind", 6), from("7", "a\u0007", "sensor", 7)], { public_key: key("1"), contacts: [{ public_key: key("2") }] });
  assert.deepEqual(heard, [{ public_key: key("4"), name: "Tower", kind: "repeater", ts: 4 }, { public_key: key("3"), name: "Ann", kind: "companion", ts: 3 }]);
});
