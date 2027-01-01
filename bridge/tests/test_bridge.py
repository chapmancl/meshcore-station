"""The bridge against a stand-in radio. Readings are decoded from real CayenneLPP bytes."""
import asyncio
import io
import json
import pathlib
import signal
from datetime import datetime, timezone
from types import SimpleNamespace

from meshcore import EventType
from meshcore.parsing import lpp_parse_readings

import bridge
from bridge_settings import load_config, load_env
from parsing import load_routes, parse

ROOT = pathlib.Path(__file__).parents[2]
CONFIG = ROOT / "bridge/config.example.toml"
ROUTES = load_routes(load_config(ROOT / "ingest/config.toml"))

# channel 1 voltage 4.02 V; channel 2 temperature 3.4 C, humidity 71.5 %, pressure 1016.3 hPa
LPP = bytes.fromhex("01740192" "02670022" "0268 8f".replace(" ", "") + "027327b3")
CONTACT = {"public_key": "a1b2c3d4e5f6" + "0" * 52, "adv_name": "WX Backyard"}


class Commands:
    def __init__(self, answers):
        self.answers = answers

    async def get_contacts(self):
        return None

    async def req_telemetry_sync(self, contact, min_timeout=0):
        return self.answers.pop(0) if self.answers else None

    async def send_device_query(self):
        return SimpleNamespace(type=EventType.DEVICE_INFO, payload={"model": "RAK 4631"})


class Radio:
    is_connected = True
    self_info = {"name": "BASE-1"}

    def __init__(self, answers):
        self.commands = Commands(answers)

    def get_contact_by_key_prefix(self, prefix):
        return CONTACT if CONTACT["public_key"].startswith(prefix) else None

    async def disconnect(self):
        pass


def test_telemetry_goes_from_radio_to_a_storable_document(monkeypatch):
    readings, undecoded = lpp_parse_readings(LPP)
    assert not undecoded
    published, stop = [], asyncio.Event()

    class Client:
        def publish(self, topic, body, qos):
            published.append((topic, body.encode(), qos))
            stop.set()

    async def fake_connect(cfg):
        return Radio([readings])

    monkeypatch.setattr(bridge, "connect", fake_connect)
    cfg = load_config(CONFIG)
    cfg["bridge"]["log_topic"] = ""
    cfg["bridge"]["nodes"] = [{"name": "backyard", "key_prefix": "a1b2c3d4e5f6"}]
    asyncio.run(asyncio.wait_for(bridge.run(cfg, Client(), stop), 5))

    topic, body, qos = published[0]
    assert (topic, qos) == ("meshcore/backyard/telemetry", 1)
    assert json.loads(body)["pubkey"] == "a1b2c3d4e5f6"
    doc = parse(ROUTES, topic, body, None)
    assert doc["values"] == {"battery_v": 4.02, "temperature_c": 3.4, "humidity_pct": 71.5,
                             "pressure_hpa": 1016.3}


def test_silent_node_publishes_nothing():
    node = {"name": "backyard", "key_prefix": "a1b2"}
    contact, readings = asyncio.run(bridge.poll(Radio([]), node, set()))
    assert contact == CONTACT and readings is None


def test_an_interrupt_stops_the_bridge_and_closes_mqtt(monkeypatch):
    calls = []

    class Client:
        def __getattr__(self, name):
            return lambda *args, **kwargs: calls.append(name)

    async def fake_run(cfg, client, stop, outbound):
        signal.raise_signal(signal.SIGINT)
        await stop.wait()

    monkeypatch.setattr(bridge, "load_config", lambda path=None: load_config(CONFIG))
    monkeypatch.setattr(bridge, "mqtt_client", lambda cfg, client_id: Client())
    monkeypatch.setattr(bridge, "run", fake_run)
    before = signal.getsignal(signal.SIGINT)
    try:
        asyncio.run(asyncio.wait_for(bridge.amain(SimpleNamespace(list=False, config=None)), 5))
    finally:
        signal.signal(signal.SIGINT, before)
    assert calls[-2:] == ["disconnect", "loop_stop"]


def test_a_name_the_console_cannot_print_does_not_stop_the_list(monkeypatch):
    class Listed(Radio):
        self_info = {"public_key": "c0ff"}
        contacts = {"a1b2c3d4e5f6": {"type": 2, "adv_name": "Burger \U0001f354"}, "b1": {"type": 4, "adv_name": "WX"}}

    async def fake_connect(cfg):
        radio = Listed([])

        async def get_contacts():
            return SimpleNamespace(type=None)

        radio.commands.get_contacts = get_contacts
        return radio

    out = io.TextIOWrapper(io.BytesIO(), encoding="cp1252")
    monkeypatch.setattr(bridge, "connect", fake_connect)
    monkeypatch.setattr("sys.stdout", out)
    asyncio.run(bridge.list_contacts({"bridge": {}}))
    out.flush()
    assert b"Burger ?" in out.buffer.getvalue() and b"WX" in out.buffer.getvalue()


def companion(event):
    radio = Radio([])
    radio.self_info = {"public_key": "c0ffee123456" + "0" * 52}

    async def get_self_telemetry():
        return event

    radio.commands.get_self_telemetry = get_self_telemetry
    return radio


def test_the_companion_reports_its_own_readings():
    lpp = [{"channel": 1, "type": "voltage", "value": 4.26}, {"channel": 1, "type": "temperature", "value": 21.7}]
    radio = companion(SimpleNamespace(type=EventType.TELEMETRY_RESPONSE, payload={"lpp": lpp}))
    node = {"name": "companion", "companion": True}
    contact, readings = asyncio.run(bridge.poll(radio, node, set()))
    assert readings == lpp
    assert bridge.message(node, contact, readings)["pubkey"] == "c0ffee123456"


def test_a_companion_error_counts_as_no_answer():
    radio = companion(SimpleNamespace(type=EventType.ERROR, payload={}))
    assert asyncio.run(bridge.poll(radio, {"name": "c", "companion": True}, set()))[1] is None


def test_readings_carry_the_radio_they_came_from():
    companion = {"name": "BASE-1", "kind": "companion", "model": "RAK 4631", "firmware": None}
    own = bridge.message({"name": "desk", "companion": True}, {"public_key": "7c"}, [], companion=companion)
    assert own["device"] == {"name": "BASE-1", "kind": "companion", "model": "RAK 4631"}
    contact = {"adv_name": "Shed \U0001f354", "type": 4, "public_key": "ab" * 32, "out_path_len": -1}
    other = bridge.message({"name": "shed"}, contact, [], companion=companion)
    assert other["device"] == {"name": "Shed \U0001f354", "kind": "sensor", "public_key": "ab" * 32, "via": "BASE-1"}
    assert bridge.device({}, {**contact, "out_path_len": 0}, {})["hops"] == 0


def test_the_device_reaches_the_document_beside_the_values():
    body = bridge.message({"name": "desk", "companion": True}, {}, [{"channel": 1, "type": "voltage", "value": 4.2}],
                          companion={"name": "BASE-1"})
    routes = ROUTES
    doc = parse(routes, "meshcore/desk/telemetry", json.dumps(body).encode(), datetime.now(timezone.utc))
    assert doc["device"] == {"name": "BASE-1"} and doc["values"] == {"battery_v": 4.2}


def test_what_the_radio_hears_reaches_the_log():
    published, handlers = [], []

    class Hearing(Radio):
        contacts = {}

        def subscribe(self, event_type, handler):
            handlers.append(handler)

        async def start_auto_message_fetching(self):
            pass

        def get_contact_by_key_prefix(self, prefix):
            return {"adv_name": "Field mobile"} if prefix == "bead00112233" else None

    class Client:
        def publish(self, topic, body, qos):
            published.append((topic, body))

    radio = Hearing([])

    async def get_msg():
        return SimpleNamespace(type=EventType.NO_MORE_MSGS)

    async def get_channel(number):
        if number > 1:
            return SimpleNamespace(type=EventType.ERROR, payload={})
        return SimpleNamespace(type=EventType.CHANNEL_INFO, payload={"channel_name": ["Public", "NC"][number]})

    radio.commands.get_msg, radio.commands.get_channel = get_msg, get_channel
    asyncio.run(bridge.log_heard(radio, Client(), "meshcore/companion/heard", asyncio.run(bridge.channel_names(radio))))
    packet = {"raw_hex": "0a00", "payload": "0a00", "pkt_payload": b"\x00", "snr": 11.5, "odd": b"\x01"}
    handlers[0](SimpleNamespace(type=EventType.RX_LOG_DATA, payload=packet))
    handlers[0](SimpleNamespace(type=EventType.CONTACT_MSG_RECV, payload={"pubkey_prefix": "bead00112233", "text": "hi"}))
    handlers[0](SimpleNamespace(type=EventType.BATTERY, payload={"level": 1}))
    assert len(published) == 2
    handlers[0](SimpleNamespace(type=EventType.CHANNEL_MSG_RECV, payload={"channel_idx": 1, "text": "Ann: hello"}))
    assert json.loads(published.pop()[1])["summary"] == "NC: Ann: hello"
    routes = ROUTES
    first, second = (parse(routes, t, b.encode(), None) for t, b in published)
    assert first["kind"] == "packet" and first["data"]["raw_hex"] == "0a00" and first["data"]["snr_db"] == 11.5
    assert second["kind"] == "direct_message" and second["from"] == "Field mobile" and second["log"]
    assert second["summary"] == "Field mobile: hi"


def test_passwords_come_from_the_env_file_and_the_environment_goes_first(tmp_path, monkeypatch):
    file = tmp_path / ".env"
    file.write_text("# note\nMQTT_HOST=server\r\nMQTT_PASSWORD=a=b\nSERIAL_PORT=COM9\n", encoding="utf-8")
    for name in ("MQTT_PASSWORD", "SERIAL_PORT"):
        monkeypatch.setenv(name, "")
        monkeypatch.delenv(name)
    monkeypatch.setenv("MQTT_HOST", "other")
    load_env(file)
    cfg = load_config(CONFIG)
    assert (cfg["mqtt"]["host"], cfg["mqtt"]["password"], cfg["bridge"]["serial_port"]) == ("other", "a=b", "COM9")
    load_env(tmp_path / "missing")
