"""Sending through a stand-in radio, and the relay in ingest."""
import asyncio
import hashlib
import json
import pathlib
import time
from types import SimpleNamespace

import pytest
from meshcore import EventType
from meshcore.commands.contact import ContactCommands

import bridge
import ingest
import outbound
from outbound import Outbound, one_at_a_time
from parsing import load_routes, parse
from ingest_settings import load_config

CONFIG = pathlib.Path(__file__).parents[2] / "ingest/config.toml"
BOB = {"public_key": "a1b2c3d4e5f6" + "0" * 52, "adv_name": "Bob", "type": 1, "adv_lat": 50.0}
RPT = {"public_key": "cccccccccccc" + "0" * 52, "adv_name": "Tower", "type": 2}
ROOM = {"public_key": "bbbbbbbbbbbb" + "0" * 52, "adv_name": "Lodge", "type": 3}


class Client:
    def __init__(self):
        self.out, self.subscribed = [], []

    def publish(self, topic, body, qos):
        self.out.append((topic, json.loads(body)))

    def subscribe(self, topic, qos):
        self.subscribed.append(topic)


class Radio:
    def __init__(self, ack=True, login=True, error=False):
        self.contacts = {c["public_key"]: c for c in (BOB, RPT, ROOM)}
        self.self_info = {"name": "BASE-1", "public_key": "ee" * 32}
        self.calls = []
        self.commands = SimpleNamespace(send_chan_msg=self.chan, send_advert=self.advert, send_msg_with_retry=self.direct, send_login_sync=self.login)
        self.ack, self.ok, self.error = ack, login, error

    def get_contact_by_key_prefix(self, prefix):
        return next((c for k, c in self.contacts.items() if k.startswith(prefix)), None)

    async def chan(self, number, text):
        self.calls.append(("chan", number, text))
        return SimpleNamespace(type=EventType.ERROR if self.error else EventType.OK, payload={"code": 1})

    async def advert(self, flood):
        self.calls.append(("advert", flood))
        return SimpleNamespace(type=EventType.ERROR if self.error else EventType.OK, payload={"code": 1})

    async def direct(self, contact, text):
        self.calls.append(("direct", contact["adv_name"], text))
        return self.ack or None

    async def login(self, contact, password, min_timeout):
        self.calls.append(("login", password))
        return self.ok or None


def deliver(radio, *messages, rooms=()):
    """Hand messages to the bridge as the broker would, and return what it reported."""
    async def main():
        client = Client()
        out = Outbound(client, "companion", rooms)
        out.on_connect(client, None, None, SimpleNamespace(is_failure=False), None)
        assert client.subscribed == ["radio/companion/send"]
        out.radio(radio, {0: "Public", 3: "Lake"})
        worker = asyncio.create_task(out.work())
        for m in messages:
            body = m if isinstance(m, bytes) else json.dumps({"id": "1", "text": "hi", "expires": time.time() + 60, **m}).encode()
            out.on_message(client, None, SimpleNamespace(payload=body))
        await asyncio.sleep(0.05)
        worker.cancel()
        assert all(topic == "meshcore/companion/result" for topic, _ in client.out)
        return [(b["status"], b.get("detail")) for _, b in client.out]
    return asyncio.run(main())


def test_channel_and_direct_messages(monkeypatch):
    radio = Radio()
    assert deliver(radio, b"junk", {"id": "a", "to": "channel:Lake"}, {"id": "a", "to": "channel:Lake"}, {"id": "b", "to": "contact:a1b2c3d4e5f6"}) == [
        ("sending", None), ("sent", None), ("sending", None), ("delivered", None)]
    assert radio.calls == [("chan", 3, "hi"), ("direct", "Bob", "hi")]
    assert deliver(Radio(ack=False), {"to": "contact:a1b2c3d4e5f6"})[1][0] == "unconfirmed"
    assert deliver(Radio(error=True), {"to": "channel:Lake"})[1][0] == "failed"
    monkeypatch.setenv("LODGE_PASSWORD", "pw")
    radio = Radio()
    rooms = [{"key_prefix": "bbbb", "password_env": "LODGE_PASSWORD"}]
    deliver(radio, {"id": "a", "to": "contact:bbbbbbbbbbbb"}, {"id": "b", "to": "contact:bbbbbbbbbbbb"}, rooms=rooms)
    assert radio.calls == [("login", "pw"), ("direct", "Lodge", "hi"), ("direct", "Lodge", "hi")]
    assert deliver(Radio(login=False), {"to": "contact:bbbbbbbbbbbb"})[1] == ("failed", "Could not log in to the room")


@pytest.mark.parametrize("message", [{"to": "contact:cccccccccccc"}, {"to": "contact:"}, {"to": "contact:dddd"}, {"to": "channel:Nope"},
                                     {"to": "channel:Lake", "expires": 1}])
def test_not_sent(message):
    radio = Radio()
    assert deliver(radio, message)[-1][0] == "failed"
    assert not radio.calls


def test_adverts():
    radio = Radio()
    assert deliver(radio, {"id": "a", "to": "advert:hop", "text": ""}, {"id": "b", "to": "advert:flood", "text": ""}) == [
        ("sending", None), ("sent", None)] * 2
    assert radio.calls == [("advert", False), ("advert", True)]
    assert deliver(Radio(error=True), {"to": "advert:hop"})[1][0] == "failed"


class Slots(Radio):
    """A radio with four channel slots."""
    def __init__(self, **options):
        super().__init__(**options)
        self.slots = {n: ("", bytes(16)) for n in range(4)}
        self.slots[0], self.slots[2] = ("Public", outbound.PUBLIC_KEY), ("Lake", b"\5" * 16)
        self.commands.get_channel, self.commands.set_channel = self.get, self.set
        self.deaf = False

    async def get(self, n):
        if self.deaf or n not in self.slots:
            return SimpleNamespace(type=EventType.ERROR, payload={"reason": "no_event_received"} if self.deaf else {"error_code": 2})
        name, key = self.slots[n]
        return SimpleNamespace(type=EventType.CHANNEL_INFO, payload={"channel_idx": n, "channel_name": name, "channel_secret": key})

    async def set(self, n, name, key):
        self.slots[n] = (name, key)
        return SimpleNamespace(type=EventType.OK, payload={})


def change(radio, *changes):
    """What the bridge reports for each change, and the radio's state it published last."""
    async def main():
        client, channels = Client(), {0: "Public", 2: "Lake"}
        out = Outbound(client, "companion", (), bridge.radio_state)
        out.radio(radio, channels)
        worker = asyncio.create_task(out.work())
        for i, (to, args) in enumerate(changes):
            out.on_message(client, None, SimpleNamespace(payload=json.dumps({"id": str(i), "to": to, "text": "", "args": args, "expires": time.time() + 60}).encode()))
        await asyncio.sleep(0.05)
        worker.cancel()
        results = [(b["status"], b.get("detail")) for topic, b in client.out if topic.endswith("/result") and b["status"] != "sending"]
        states = [b for topic, b in client.out if topic.endswith("/radio")]
        assert "\\u0005" not in str(client.out) and KEY not in str(client.out)
        return results, states[-1] if states else None, channels
    return asyncio.run(main())


KEY = "0123456789abcdef" * 2


def test_joining_and_leaving_channels(caplog):
    caplog.set_level("DEBUG")
    radio = Slots()
    results, state, channels = change(radio, ("channels:join", {"name": "#hiking"}), ("channels:join", {"name": "Family", "key": KEY}))
    assert results == [("done", None)] * 2
    assert radio.slots[1] == ("#hiking", hashlib.sha256(b"#hiking").digest()[:16]) and radio.slots[3] == ("Family", bytes.fromhex(KEY))
    assert channels == {0: "Public", 1: "#hiking", 2: "Lake", 3: "Family"}
    assert state["channel_slots"][1] == {"slot": 1, "name": "#hiking"} and KEY not in caplog.text
    assert "no room" in change(radio, ("channels:join", {"name": "#more"}))[0][0][1]
    results, state, channels = change(radio, ("channels:leave", {"name": "Public", "slot": 0}), ("channels:join", {"name": "Public"}))
    assert results == [("done", None)] * 2 and radio.slots[0] == ("Public", outbound.PUBLIC_KEY)


@pytest.mark.parametrize("to, args", [
    ("join", {"name": "Lake", "key": KEY}), ("join", {"name": "Other", "key": "05" * 16}), ("join", {"name": "NoKey"}),
    ("join", {"name": "Short", "key": "ab"}), ("join", {"name": "Bad", "key": "zz" * 16}), ("join", {"name": "Zero", "key": "00" * 16}),
    ("join", {"name": "x" * 32, "key": KEY}), ("join", {}), ("leave", {"name": "Lake", "slot": 0}), ("leave", {"name": "Lake"}), ("rename", {"name": "Lake", "slot": 2})])
def test_channel_changes_that_are_refused(to, args):
    radio = Slots()
    before = dict(radio.slots)
    assert change(radio, (f"channels:{to}", args))[0][0][0] == "failed"
    assert radio.slots == before


def test_a_radio_that_does_not_answer_keeps_its_channels():
    radio = Slots()
    before, radio.deaf = dict(radio.slots), True
    assert change(radio, ("channels:join", {"name": "#hiking"}))[0][0][0] == "unconfirmed"
    assert radio.slots == before


def test_restarting_the_radio():
    async def main():
        client, calls = Client(), []

        async def reboot():
            calls.append("reboot")
        radio = SimpleNamespace(self_info={"name": "A", "public_key": "ee" * 32}, contacts={}, commands=SimpleNamespace(reboot=reboot))
        out = Outbound(client, "companion", (), bridge.radio_state)
        out.radio(radio, {})
        worker = asyncio.create_task(out.work())
        for i, to in enumerate(("settings:restart", "channel:Lake")):
            out.on_message(client, None, SimpleNamespace(payload=json.dumps({"id": str(i), "to": to, "text": "x", "expires": time.time() + 60}).encode()))
        started = time.time()
        await bridge.pause(5, out.restarted)
        await asyncio.sleep(0.02)
        worker.cancel()
        assert calls == ["reboot"] and time.time() - started < 1
        assert [b["status"] for _, b in client.out] == ["sending", "done", "failed"]  # nothing is sent until it is back
    asyncio.run(main())


def test_radio_unplugged():
    assert deliver(None, {"to": "channel:Lake"}) == [("failed", "Not sent: the radio is not connected")]


def test_a_message_for_another_radio_of_the_same_name_is_left_alone():
    radio = Radio()
    assert deliver(radio, {"to": "channel:Lake", "radio_key": "dd" * 32}) == []
    assert not radio.calls
    assert deliver(radio, {"to": "channel:Lake", "radio_key": "ee" * 32})[-1][0] == "sent"


def test_each_bridge_has_its_own_name():
    cfg = lambda *nodes: {"bridge": {"nodes": list(nodes)}}
    assert bridge.own_name(cfg({"name": "porch"}, {"name": "van", "companion": True})) == "van"
    assert bridge.own_name(cfg()) == "companion"
    for bad in ("a/b", "+", "", "x" * 65):
        with pytest.raises(SystemExit):
            bridge.own_name(cfg({"name": bad, "companion": True}))


def test_commands_wait_for_each_other():
    running = []

    async def send(name):
        running.append(name)
        assert len(running) == 1
        await asyncio.sleep(0.01)
        running.pop()
        return name

    async def main():
        mc = SimpleNamespace(commands=SimpleNamespace(send=send))
        one_at_a_time(mc)
        return await asyncio.gather(mc.commands.send("telemetry"), mc.commands.send("message"))
    assert asyncio.run(main()) == ["telemetry", "message"]


def test_ingest_carries_state_and_results(monkeypatch):
    routes = load_routes(load_config(CONFIG))
    body = json.dumps(bridge.radio_state(Radio(), {0: "Public"})).encode()
    assert b"50.0" not in body  # nobody's position
    monkeypatch.setenv("RADIO_KEY", "radio-key")
    [service] = ingest.connections(load_config(CONFIG))  # no sensors named, so one connection
    message = lambda topic, payload: SimpleNamespace(topic=topic, payload=payload, retain=False)
    path, doc = service.request(message("meshcore/companion/radio", body), None)
    assert (path, doc["node"], doc["public_key"], doc["channels"], len(doc["contacts"])) == ("/api/v1/radio/state", "companion", "ee" * 32, ["Public"], 3)
    path, doc = service.request(message("meshcore/companion/result", b'{"id":"x","status":"sent"}'), None)
    assert (path, doc) == ("/api/v1/radio/result", {"id": "x", "status": "sent", "node": "companion"})
    assert parse(routes, "meshcore/companion/result", b"{}", None)["radio"] == "send_result"

    answers = [{"message": {"id": "x", "node": "companion", "to": "channel:Public", "text": "hi", "expires": 5}}, {"message": None}]
    sent = []
    monkeypatch.setattr(ingest, "OUTBOX_SECONDS", 0.01)
    monkeypatch.setattr(service, "post", lambda path, body: json.dumps(answers.pop(0)))
    monkeypatch.setattr(service.client, "publish", lambda topic, body, qos: (sent.append((topic, json.loads(body)["id"])), service.stop.set()))
    service.outbox()
    assert sent == [("radio/companion/send", "x")]


ANN = {"public_key": "ab" * 32, "name": "Ann \U0001f43b", "kind": "companion"}


class Contacts(Radio):
    """A radio that keeps contacts, written to it by the real library."""
    def __init__(self, error=None, forgets=False):
        super().__init__()
        self.written, self.code, self.forgets = [], error, forgets
        self.contacts = dict(self.contacts)
        real = ContactCommands()
        real.send = self.write
        self.commands.add_contact, self.commands.get_contacts = real.add_contact, self.read

    async def write(self, data, expected):
        self.written.append(data)
        if self.code:
            return SimpleNamespace(type=EventType.ERROR, payload={"error_code": self.code})
        if not self.forgets:
            key = data[1:33].hex()
            self.contacts[key] = {"public_key": key, "type": data[33], "adv_name": data[100:132].rstrip(b"\0").decode()}
        return SimpleNamespace(type=EventType.OK, payload={})

    async def read(self):
        return SimpleNamespace(type=EventType.CONTACTS, payload=self.contacts)


def test_adding_a_contact():
    radio = Contacts()
    results, state, _ = change(radio, ("contacts:add", ANN), ("contacts:add", ANN), ("contacts:add", {**ANN, "public_key": "cd" * 32, "name": "Mast", "kind": "repeater"}))
    assert results == [("done", None), ("failed", "The radio already has this contact"), ("done", None)]
    first = radio.written[0]
    assert len(first) == 1 + 32 + 1 + 1 + 1 + 64 + 32 + 4 + 4 + 4 and first[:1] == b"\x09" and first[33:36] == bytes([1, 0, 255])
    assert first[36:100] == bytes(64) and first[132:] == bytes(12) and radio.written[1][33] == 2
    assert state["can_add_contacts"] and {"public_key": "ab" * 32, "name": ANN["name"], "kind": "companion", "path_hops": -1} in state["contacts"]


@pytest.mark.parametrize("radio, args, why", [
    ({"error": 3}, {}, "no room"), ({"error": 6}, {}, "refused"), ({"forgets": True}, {}, "did not keep"), ({}, {"public_key": "AB" * 32}, "key"), ({}, {"public_key": None}, "key"),
    ({}, {"kind": "cat"}, "kind"), ({}, {"name": ""}, "name"), ({}, {"name": "\u00e9" * 16}, "name"), ({}, {"public_key": BOB["public_key"]}, "already")])
def test_contacts_that_are_not_added(radio, args, why):
    [(status, detail)], _, _ = change(Contacts(**radio), ("contacts:add", {**ANN, **args}))
    assert status == "failed" and why in detail


def test_clearing_the_saved_path_of_a_contact():
    radio = Radio()
    cleared = []

    async def reset_path(contact):
        cleared.append(contact["adv_name"])
        return SimpleNamespace(type=EventType.OK, payload={})

    async def get_contacts():
        return SimpleNamespace(type=EventType.OK, payload={})

    radio.commands.reset_path, radio.commands.get_contacts = reset_path, get_contacts
    assert deliver(radio, {"to": "path:a1b2c3d4e5f6", "text": ""}) == [("sending", None), ("done", None)]
    assert cleared == ["Bob"] and radio.calls == []  # nothing is transmitted


def test_clearing_the_path_of_a_stranger_fails():
    for to in ("path:000000000000", "path:", "path:a1"):
        assert deliver(Radio(), {"to": to, "text": ""})[-1] == ("failed", "The radio has no such contact")
