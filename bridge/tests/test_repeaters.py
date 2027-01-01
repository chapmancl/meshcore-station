"""Repeaters: the library's own commands and events, with a stand-in for the radio and the repeater behind it."""
import asyncio
import json
import time
from types import SimpleNamespace

from meshcore import EventType
from meshcore.commands import CommandHandler
from meshcore.events import Event, EventDispatcher

import repeaters
from outbound import Outbound
from repeaters import Repeaters

KEY = "cc" * 32
TOWER = {"public_key": KEY, "adv_name": "Tower", "type": 2, "out_path_len": 0, "out_path": ""}
BOB = {"public_key": "a1" * 32, "adv_name": "Bob", "type": 1}


class Commands(CommandHandler):
    """Answers as the firmware would, including its rule that everything has to be newer than the last."""
    def __init__(self, radio):
        super().__init__()
        self.radio, self.dispatcher = radio, radio.dispatcher

    async def send(self, data, expected=None, timeout=None, **kwargs):
        radio, code = self.radio, data[0]
        if code == 0x05:
            return Event(EventType.CURRENT_TIME, {"time": radio.clock()})
        if code == 0x1D:
            return Event(EventType.OK, {})
        sent = Event(EventType.MSG_SENT, {"expected_ack": bytes(4), "suggested_timeout": 80})
        if code == 0x1A:  # login
            radio.air.append(("login", data[33:].decode()))
            if radio.fresh(radio.clock(), strict=True) and data[33:].decode() in radio.passwords:
                admin = radio.passwords[data[33:].decode()]
                radio.later(EventType.LOGIN_SUCCESS, {"is_admin": admin, "pubkey_prefix": radio.answers_as[:12]})
        elif code == 0x02:
            stamp, text = int.from_bytes(data[3:7], "little"), data[13:].decode()
            radio.air.append(("command", text[3:]))
            if radio.fresh(stamp, strict=True):
                reply = radio.reply(text[3:])
                if reply is not None:
                    radio.later(EventType.CONTACT_MSG_RECV, {"pubkey_prefix": KEY[:12], "txt_type": 1, "text": "zz|a late answer"})
                    radio.later(EventType.CONTACT_MSG_RECV, {"pubkey_prefix": KEY[:12], "txt_type": 1, "text": text[:3] + reply})
        elif code == 0x32:
            kind = data[33]
            radio.air.append(("ask", kind))
            if radio.fresh(radio.clock(), strict=True) and kind in radio.requests:
                event, payload = radio.requests[kind]
                radio.later(event, payload, {"tag": bytes(4).hex()})
        return sent


class Radio:
    def __init__(self):
        self.dispatcher = EventDispatcher()
        self.contacts = {c["public_key"]: c for c in (TOWER, BOB)}
        self.self_info = {"name": "BASE", "public_key": "ee" * 32}
        self.air, self.last, self.ahead = [], 0, 0
        self.passwords, self.answers_as = {"secret": True, "guest": False}, KEY
        self.settings = {"name": "Tower", "radio": "910.525,62.5,7,5", "tx": "22", "repeat": "on", "lat": "0.0", "lon": "0.0", "advert.interval": "0", "flood.advert.interval": "12", "flood.max": "64"}
        self.requests = {
            1: (EventType.STATUS_RESPONSE, {"pubkey_pre": KEY[:12], "bat": 4100, "uptime": 60, "recv_errors": None}),
            3: (EventType.TELEMETRY_RESPONSE, {"lpp": [{"channel": 1, "type": "voltage", "value": 4.1}]}),
            6: (EventType.NEIGHBOURS_RESPONSE, {"tag": "", "neighbours_count": 2, "results_count": 2, "neighbours": [
                {"pubkey": "a1" * 6, "secs_ago": 5, "snr": 9.5}, {"pubkey": "dd" * 6, "secs_ago": 70, "snr": -3}]}),
        }
        self.commands = Commands(self)

    def clock(self):
        return int(time.time()) + self.ahead

    def fresh(self, stamp, strict):
        ok = stamp > self.last
        self.last = max(self.last, stamp)
        return ok

    def later(self, event, payload, attributes=None):
        attributes = attributes or {k: payload[k] for k in ("pubkey_prefix", "txt_type") if k in payload}
        asyncio.get_running_loop().call_soon(lambda: asyncio.ensure_future(self.dispatcher.dispatch(Event(event, payload, attributes))))

    def reply(self, command):
        if command == "reboot":
            return None
        if command.startswith("get "):
            value = self.settings.get(command[4:])
            return f"??: {command[4:]}" if value is None else f"> {value}"
        if command.startswith("set "):
            name, value = command[4:].split(" ", 1)
            if value == "bad":
                return "Error, bad chars"
            self.settings[name] = value
            return "OK"
        if command.startswith("password "):
            return f"password now: {command[9:]}"
        return "v1.12"

    def get_contact_by_key_prefix(self, prefix):
        return next((c for k, c in self.contacts.items() if k.startswith(prefix)), None)

    def subscribe(self, *args, **kwargs):
        return self.dispatcher.subscribe(*args, **kwargs)


def play(scene, wait=0.3):
    """Run scene(ask, radio, known), where ask(action, **args) is what the page would ask."""
    async def main():
        radio, known = Radio(), Repeaters()
        await radio.dispatcher.start()
        try:
            async def ask(action, prefix=KEY[:12], **args):
                return await known.handle(radio, f"repeater:{action}:{prefix}", args)
            await scene(ask, radio, known)
        finally:
            await radio.dispatcher.stop()
    before, repeaters.WAIT = repeaters.WAIT, wait
    try:
        asyncio.run(asyncio.wait_for(main(), 50))
    finally:
        repeaters.WAIT = before


def test_login_first():
    async def scene(ask, radio, known):
        for action in ("status", "neighbours", "telemetry", "settings", "command"):
            assert await ask(action, command="ver") == ("failed", "Log in to the repeater first", {"login": None})
        assert (await ask("login", BOB["public_key"][:12], password="secret"))[1] == "The radio has no such repeater"
        assert (await ask("status", ""))[0] == "failed"
        assert radio.air == []
        status, detail, more = await ask("login", password="wrong")
        assert (status, more["login"]) == ("failed", None) and "password is wrong" in detail and "wrong" not in more
        radio.answers_as = "dd" * 32  # another repeater's late answer is not this one's
        assert (await ask("login", password="secret"))[0] == "failed"
        radio.answers_as = KEY
        status, detail, more = await ask("login", password="secret")
        assert (status, detail) == ("done", None) and more["login"]["admin"] and more["login"]["seconds"] in (599, 600)
        assert (await ask("logout"))[2] == {"login": None}
        assert (await ask("status"))[0] == "failed"
    play(scene)


def test_a_login_ends_by_itself_and_with_the_connection():
    async def scene(ask, radio, known):
        await ask("login", password="secret")
        known.logins[KEY] = (time.monotonic() + 5, True)
        await ask("command", command="ver")
        assert known.login(KEY)["seconds"] > 500  # use keeps it
        known.logins[KEY] = (time.monotonic() - 1, True)
        assert (await ask("command", command="ver"))[1] == "Log in to the repeater first"
        await ask("login", password="secret")
        known.forget()
        assert known.login(KEY) is None
    play(scene)


def test_a_login_that_may_only_look():
    async def scene(ask, radio, known):
        assert (await ask("login", password="guest"))[2]["login"]["admin"] is False
        count = len(radio.air)
        for action in ("settings", "change", "command"):
            assert "admin password" in (await ask(action, command="ver", settings={}))[1]
        assert len(radio.air) == count
        assert (await ask("status"))[2]["answer"] == {"status": {"bat": 4100, "uptime": 60}}
    play(scene)


def test_looking():
    async def scene(ask, radio, known):
        await ask("login", password="secret")
        assert (await ask("telemetry"))[2]["answer"]["telemetry"] == [{"channel": 1, "type": "voltage", "value": 4.1}]
        found = (await ask("neighbours"))[2]["answer"]
        assert found["total"] == 2 and [n["name"] for n in found["neighbours"]] == ["Bob", None]
        radio.requests.clear()
        assert (await ask("status"))[:2] == ("unconfirmed", "No answer from the repeater")
    play(scene)


def test_settings_and_commands():
    async def scene(ask, radio, known):
        radio.ahead = 3  # the radio's clock runs before this computer's
        await ask("login", password="secret")
        status, detail, more = await ask("settings")
        assert (status, detail) == ("done", None) and more["answer"]["settings"] == radio.settings  # without owner.info, which it does not know
        assert (await ask("status"))[0] == "done"  # its clock is behind the commands now
        assert (await ask("change", settings={"name": "Hill", "tx": "10"}))[:2] == ("done", None)
        assert (radio.settings["name"], radio.settings["tx"]) == ("Hill", "10")
        assert (await ask("change", settings={"name": "bad"}))[:2] == ("failed", "name: Error, bad chars")
        assert (await ask("command", command="ver"))[2]["answer"] == {"reply": "v1.12"}
        assert (await ask("command", command="password hunter2"))[2]["answer"] == {"reply": "OK"}
        assert (await ask("command", command="reboot"))[:2] == ("sent", "It does not answer this one")
        radio.reply = lambda command: None
        count = len(radio.air)
        assert (await ask("settings"))[0] == "unconfirmed" and len(radio.air) == count + 2  # gives up early
        status, detail, _ = await ask("change", settings={"tx": "5", "name": "X"})
        assert status == "unconfirmed" and "about tx" in detail and len(radio.air) == count + 3
    play(scene)


def test_through_the_bridge(caplog):
    caplog.set_level("DEBUG")

    async def main():
        out, sent = [], []
        client = SimpleNamespace(publish=lambda topic, body, qos: out.append(json.loads(body)))
        radio = Radio()
        await radio.dispatcher.start()

        async def chan(number, text):
            sent.append(text)
            return Event(EventType.OK, {})
        radio.commands.send_chan_msg = chan
        bridge = Outbound(client, "base")
        bridge.radio(radio, {0: "Public"})
        worker = asyncio.create_task(bridge.work())
        for id, to, args in (("1", f"repeater:login:{KEY[:12]}", {"password": "wrongone"}), ("2", "channel:Public", None), ("3", f"repeater:login:{KEY[:12]}", {"password": "secret"})):
            bridge.queue.put_nowait(json.dumps({"id": id, "to": to, "text": "hi", "args": args, "expires": time.time() + 60}))
        for _ in range(100):
            await asyncio.sleep(0.05)
            if any(b["id"] == "3" and b["status"] == "done" for b in out):
                break
        ends = [b["id"] for b in out if b["status"] != "sending"]
        assert ends == ["2", "1", "3"] and sent == ["hi"]  # a message does not wait for a slow repeater
        assert out[-1]["login"]["admin"] is True
        bridge.radio(None, {})
        assert bridge.repeaters.login(KEY) is None
        worker.cancel()
        await radio.dispatcher.stop()
    before, repeaters.WAIT = repeaters.WAIT, 0.3
    try:
        asyncio.run(asyncio.wait_for(main(), 30))
    finally:
        repeaters.WAIT = before
    assert "wrongone" not in caplog.text and "secret" not in caplog.text
