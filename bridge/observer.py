"""Share what this radio hears with CoreScope and other MeshCore analyzers, as an observer.

Every packet goes out as it was received, still encrypted, with its signal strength, in the format
of meshcoretomqtt, which these analyzers read. It goes straight from the bridge to the analyzer's
MQTT broker. Trouble there never holds up the bridge.
"""
import asyncio
import base64
import hashlib
import json
import logging
import os
import re
import time
from datetime import datetime, timezone

import paho.mqtt.client as mqtt
from meshcore import EventType

log = logging.getLogger("observer")
STATUS_SECONDS = 300
TOKEN_SECONDS = 3600
TRACE = 9
LOGINS = ("password", "token", "none")


def settings(cfg):
    """The enabled [[observer]] blocks, checked."""
    found = []
    for o in cfg.get("observer", []):
        if not o.get("enabled"):
            continue
        server, region, login = o.get("server", ""), str(o.get("region", "")).upper(), o.get("login", "password")
        if not server or "/" in server:
            raise SystemExit("[[observer]] needs server: the name of the analyzer's MQTT broker, without mqtt:// or a path")
        if not re.fullmatch("[A-Z]{3}", region) or region == "XXX":
            raise SystemExit(f"[[observer]] {server}: region must be the three-letter airport code the analyzer uses for your area")
        if login not in LOGINS:
            raise SystemExit(f"[[observer]] {server}: login must be one of {', '.join(LOGINS)}")
        password = os.environ.get(o.get("password_env", "OBSERVER_PASSWORD"), "")
        if login == "password" and not (o.get("username") and password):
            raise SystemExit(f"[[observer]] {server}: login by password needs username, and the password in .env")
        found.append({**o, "region": region, "login": login, "password": password})
    return found


def packet(event_data, name, key, now=None):
    """One received packet, or None if the radio gave only part of it."""
    raw, code = event_data.get("payload"), event_data.get("payload_type")
    body = event_data.get("pkt_payload")
    if not raw or not isinstance(code, int) or not 0 <= code <= 15 or body is None:
        return None
    now = now or datetime.now(timezone.utc)
    # The same packet gets the same hash at every observer, whatever route it took.
    trace = bytes([event_data.get("path_len", 0), 0]) if code == TRACE else b""
    return {
        "origin": name,
        "origin_id": key,
        "timestamp": now.isoformat(),
        "type": "PACKET",
        "direction": "rx",
        "time": now.strftime("%H:%M:%S"),
        "date": now.strftime("%d/%m/%Y"),
        "len": str(len(raw) // 2),
        "packet_type": str(code),
        "route": "D" if event_data.get("route_type") in (2, 3) else "F",
        "payload_len": str(len(body)),
        "raw": raw.upper(),
        "SNR": str(event_data.get("snr")),
        "RSSI": str(event_data.get("rssi")),
        "hash": hashlib.sha256(bytes([code]) + trace + body).hexdigest()[:16].upper(),
    }


def status(state, name, key, companion, now=None):
    radio = [companion.get(k) for k in ("frequency_mhz", "bandwidth_khz", "spreading_factor", "coding_rate")]
    return {
        "status": state,
        "timestamp": (now or datetime.now(timezone.utc)).isoformat(),
        "origin": name,
        "origin_id": key,
        "role": "companion",
        "radio": ",".join(map(str, radio)) if None not in radio else "unknown",
        "model": companion.get("model") or "unknown",
        "firmware_version": companion.get("firmware") or "unknown",
        "client_version": "meshcore-station",
    }


def _part(value):
    return base64.urlsafe_b64encode(json.dumps(value, separators=(",", ":")).encode()).rstrip(b"=").decode()


async def token(mc, key, audience, now=None):
    """A login the radio signs itself, good for an hour. Its private key stays in the radio."""
    now = int(now or time.time())
    text = _part({"alg": "Ed25519", "typ": "JWT"}) + "." + _part(
        {"publicKey": key, "iat": now, "exp": now + TOKEN_SECONDS, "aud": audience})
    event = await mc.commands.sign(text.encode())
    if event.type != EventType.SIGNATURE:
        raise ConnectionError(f"the radio did not sign the login: {event.payload}")
    return f"{text}.{event.payload['signature'].hex().upper()}"


class Feed:
    """One radio's connection to one analyzer."""

    def __init__(self, options, mc, companion, signing):
        self.o, self.mc, self.companion, self.signing = options, mc, companion, signing
        self.key = mc.self_info["public_key"].upper()
        self.topic = f"meshcore/{options['region']}/{self.key}/"
        self.renew_at = 0
        self.sent = 0
        websockets = options.get("transport", "tcp") == "websockets"
        # A broker drops the older of two connections with the same id, so each block has its own.
        login = hashlib.sha256(f"{options['login']} {options.get('username')}".encode()).hexdigest()[:6]
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                                  client_id=f"meshcore_{self.key[:16]}_{options['region']}_{login}",
                                  transport="websockets" if websockets else "tcp")
        if websockets:
            self.client.ws_set_options(path=options.get("path", "/"))
        if options.get("tls", True):
            self.client.tls_set()
        self.client.will_set(self.topic + "status", json.dumps(self.status("offline")))
        self.client.reconnect_delay_set(5, 300)
        self.client.on_connect = self.on_connect
        self.client.on_disconnect = self.on_disconnect

    @property
    def name(self):  # it can be changed on the page
        return self.mc.self_info.get("name") or ""

    def status(self, state):
        return status(state, self.name, self.key, self.companion)

    # These two run in the MQTT client's thread.
    def on_connect(self, client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            log.error("%s refused the connection: %s", self.o["server"], reason_code)
            self.renew_at = 0  # sign a new login before trying again
        else:
            log.info("sharing packets with %s as %s in %s", self.o["server"], self.name, self.o["region"])
            client.publish(self.topic + "status", json.dumps(self.status("online")))

    def on_disconnect(self, client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            log.warning("connection to %s lost: %s", self.o["server"], reason_code)

    async def login(self):
        if self.o["login"] == "password":
            self.client.username_pw_set(self.o["username"], self.o["password"])
        elif self.o["login"] == "token" and time.time() >= self.renew_at:
            # Used at the next connection, so one is always ready when the broker ends the old login.
            async with self.signing:  # several commands: two at once would mix
                signed = await token(self.mc, self.key, self.o.get("audience", self.o["server"]))
            self.client.username_pw_set(f"v1_{self.key}", signed)
            self.renew_at = time.time() + TOKEN_SECONDS / 2

    def heard(self, event):
        # Live data only: what is heard while the analyzer is away is not kept for later.
        body = packet(event.payload, self.name, self.key)
        if body and self.client.is_connected():
            self.client.publish(self.topic + "packets", json.dumps(body))
            self.sent += 1

    async def run(self):
        started = False
        try:
            while True:
                try:
                    await self.login()
                    if not started:
                        port = int(self.o.get("port", 8883 if self.o.get("tls", True) else 1883))
                        self.client.connect_async(self.o["server"], port, keepalive=60)
                        self.client.loop_start()
                        started = True
                    elif self.client.is_connected():
                        self.client.publish(self.topic + "status", json.dumps(self.status("online")))
                        log.info("%d packets shared with %s so far", self.sent, self.o["server"])
                except Exception as e:  # never the bridge's problem
                    log.error("%s: %s", self.o["server"], e)
                await asyncio.sleep(STATUS_SECONDS)
        finally:
            if started:
                if self.client.is_connected():
                    self.client.publish(self.topic + "status", json.dumps(self.status("offline")))
                self.client.disconnect()
                self.client.loop_stop()


class Observers:
    """All analyzers this bridge shares with, for as long as the radio is connected."""

    def __init__(self, cfg):
        self.settings = settings(cfg)
        self.signing = asyncio.Lock()
        self.tasks = []

    def start(self, mc, companion):
        for options in self.settings:
            try:
                feed = Feed(options, mc, companion, self.signing)
            except Exception as e:
                log.error("%s: %s", options["server"], e)
                continue
            mc.subscribe(EventType.RX_LOG_DATA, feed.heard)
            self.tasks.append(asyncio.create_task(feed.run()))

    async def stop(self):
        tasks, self.tasks = self.tasks, []
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
