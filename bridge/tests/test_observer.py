"""Sharing packets with an analyzer, with a stand-in radio and MQTT client."""
import asyncio
import base64
import json
import pathlib
from types import SimpleNamespace

import pytest
from meshcore import EventType
from meshcore.meshcore_parser import MeshcorePacketParser

import observer
from bridge_settings import load_config

KEY = "ab" * 32
GOOD = {"enabled": True, "server": "mqtt.example.org", "region": "abc", "login": "none"}


def heard(raw_hex):
    """A packet as the library hands it over: two signal bytes, then the packet."""
    raw = bytes.fromhex(raw_hex)
    data = {"raw_hex": raw_hex, "snr": 12.25, "rssi": -60, "payload": raw[2:].hex()}
    return asyncio.run(MeshcorePacketParser().parsePacketPayload(raw[2:], data))


def test_a_packet_is_passed_on_as_received():
    body = "aabb" + "0123456789abcdef" * 2
    p = observer.packet(heard("31c4" + "0142c101c202" + body), "BASE", KEY.upper())
    assert p["raw"] == ("0142c101c202" + body).upper()  # without the two signal bytes
    assert (p["packet_type"], p["route"], p["direction"], p["SNR"], p["RSSI"]) == ("0", "F", "rx", "12.25", "-60")
    assert (p["len"], p["payload_len"], p["origin_id"]) == ("24", "18", "AB" * 32)
    # The same packet over another route has the same hash.
    assert p["hash"] == observer.packet(heard("31c4" + "0200" + body), "x", "y")["hash"]
    assert observer.packet(heard("31c4" + "01"), "x", "y") is None


def test_only_complete_and_enabled_blocks_count(monkeypatch):
    example = load_config(pathlib.Path(__file__).parents[1] / "config.example.toml")
    assert observer.settings(example) == []
    monkeypatch.delenv("OBSERVER_PASSWORD", raising=False)
    assert observer.settings({"observer": [GOOD]})[0]["region"] == "ABC"
    for wrong in ({"region": "XXX"}, {"region": "a/b"}, {"server": ""}, {"server": "mqtt://x"}, {"login": "key"},
                  {"login": "password", "username": "me"}):
        with pytest.raises(SystemExit):
            observer.settings({"observer": [{**GOOD, **wrong}]})
    monkeypatch.setenv("OBSERVER_PASSWORD", "secret")
    assert observer.settings({"observer": [{**GOOD, "login": "password", "username": "me"}]})[0]["password"] == "secret"


class Radio:
    self_info = {"name": "BASE", "public_key": KEY}

    def __init__(self, answer=EventType.SIGNATURE):
        self.signed, self.handlers = [], []

        async def sign(data):
            self.signed.append(data)
            return SimpleNamespace(type=answer, payload={"signature": b"\x01" * 64})
        self.commands = SimpleNamespace(sign=sign)

    def subscribe(self, kind, handler):
        self.handlers.append((kind, handler))


def test_the_radio_signs_the_login():
    radio = Radio()
    text = asyncio.run(observer.token(radio, KEY.upper(), "mqtt.example.org", now=1000))
    head, claims, signature = text.split(".")
    assert radio.signed == [f"{head}.{claims}".encode()] and signature == "01" * 64
    decoded = json.loads(base64.urlsafe_b64decode(claims + "=="))
    assert decoded == {"publicKey": KEY.upper(), "iat": 1000, "exp": 4600, "aud": "mqtt.example.org"}
    with pytest.raises(ConnectionError):
        asyncio.run(observer.token(Radio(EventType.ERROR), KEY, "x"))


def test_packets_flow_while_connected_and_a_failing_analyzer_harms_nothing(monkeypatch):
    clients = []

    class Client:
        def __init__(self, *args, **kwargs):
            self.up, self.published, self.calls = False, [], []
            clients.append(self)

        def is_connected(self):
            return self.up

        def publish(self, topic, body):
            self.published.append((topic, json.loads(body)))

        def connect_async(self, server, port, keepalive):
            if server == "bad":
                raise OSError("no such host")

        def __getattr__(self, name):
            return lambda *args, **kwargs: self.calls.append(name)

    monkeypatch.setattr(observer.mqtt, "Client", Client)
    event = SimpleNamespace(payload=heard("31c4" + "0200" + "aabb" + "00" * 16))

    async def main():
        observers, radio = observer.Observers({"observer": [{**GOOD, "server": "bad"}, GOOD]}), Radio()
        observers.start(radio, {"model": "X1", "frequency_mhz": 910.525, "bandwidth_khz": 62.5, "spreading_factor": 7, "coding_rate": 5})
        await asyncio.sleep(0)
        good = clients[1]
        assert [kind for kind, _ in radio.handlers] == [EventType.RX_LOG_DATA] * 2
        for _, handler in radio.handlers:
            handler(event)
        assert good.published == []  # not connected yet: dropped
        good.up = True
        good.on_connect(good, None, None, SimpleNamespace(is_failure=False), None)
        for _, handler in radio.handlers:
            handler(event)
        await observers.stop()
        topics = [(topic.rsplit("/", 1)[1], body.get("status")) for topic, body in good.published]
        assert topics == [("status", "online"), ("packets", None), ("status", "offline")]
        assert good.published[0][0] == f"meshcore/ABC/{KEY.upper()}/status"
        assert good.published[0][1]["radio"] == "910.525,62.5,7,5"
        assert "disconnect" in good.calls and clients[0].published == []
    asyncio.run(main())


def test_each_block_has_its_own_connection_and_signatures_do_not_mix():
    busy = []

    class Slow(Radio):
        def __init__(self):
            super().__init__()

            async def sign(data):
                assert not busy, "two signatures at once"
                busy.append(1)
                await asyncio.sleep(0.01)
                busy.clear()
                self.signed.append(data)
                return SimpleNamespace(type=EventType.SIGNATURE, payload={"signature": bytes(64)})
            self.commands = SimpleNamespace(sign=sign)

    async def main():
        radio, signing = Slow(), asyncio.Lock()
        blocks = observer.settings({"observer": [{**GOOD, "login": "token", "tls": False, "region": r} for r in ("AAA", "BBB")]})
        feeds = [observer.Feed(o, radio, {}, signing) for o in blocks]
        assert feeds[0].client._client_id != feeds[1].client._client_id
        await asyncio.gather(*(f.login() for f in feeds))
        await feeds[0].login()
        assert len(radio.signed) == 2  # still valid: not signed again
        feeds[0].on_connect(None, None, None, SimpleNamespace(is_failure=True), None)
        await feeds[0].login()
        assert len(radio.signed) == 3
    asyncio.run(main())
