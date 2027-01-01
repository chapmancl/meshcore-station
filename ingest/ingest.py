#!/usr/bin/env python3
"""Carry what the radio bridges report to the API, and queued messages from the API to the bridges.

A message is acknowledged to the broker only after the API has stored it, so
it waits at the broker while this service, the API or the database is down.
"""
import json
import logging
import queue
import signal
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone

from ingest_settings import load_config, mqtt_client
from parsing import Rejected, load_routes, parse

log = logging.getLogger("ingest")
# Answers that say this message will never be accepted. Anything else is retried.
PERMANENT = (400, 413)
READINGS = "/api/v1/readings"
PERMANENT_RADIO = (400, 401, 404, 409, 413)  # 409: two radios with one name
RADIO_PATHS = {"radio_state": "/api/v1/radio/state", "send_result": "/api/v1/radio/result"}
OUTBOX_SECONDS = 2


def target(cfg, part):
    """The address and key of one of the two APIs."""
    url, key = (cfg.get(part, {}).get(name) for name in ("url", "key"))
    if not url or not key:
        raise SystemExit("set API_URL and RADIO_KEY" if part == "api" else "set both SENSORS_API_URL and SENSORS_API_KEY, or neither")
    return url.rstrip("/"), key


def connections(cfg):
    """The parts to run: what the radios report, and their readings if there is somewhere to send them."""
    routes, client_id = load_routes(cfg), cfg["mqtt"].get("client_id", "meshcore-ingest")
    parts = [Ingest(cfg, [r for r in routes if r.format != "readings"], client_id, outbox=True)]
    if cfg.get("sensors"):
        parts.append(Ingest(cfg, [r for r in routes if r.format == "readings"], f"{client_id}-readings"))
    return parts


class Ingest:
    """One connection to the broker, for some of the routes. outbox: also hand out queued messages."""

    def __init__(self, cfg, routes, client_id, outbox=False):
        self.api = target(cfg, "api")
        self.sensors = target(cfg, "sensors") if cfg.get("sensors") else None
        self.routes = routes
        self.has_outbox = outbox
        self.queue = queue.Queue()
        self.pending = {}  # mid -> payload, to skip a redelivery of something still queued
        self.lock = threading.Lock()
        self.stop = threading.Event()
        # A fixed client id and clean_session=False make the broker queue while we are away.
        self.client = mqtt_client(cfg, client_id, clean_session=False, manual_ack=True)
        self.client.on_connect = self.on_connect
        self.client.on_subscribe = self.on_subscribe
        self.client.on_message = self.on_message
        self.cfg = cfg

    def on_connect(self, client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            log.error("MQTT connection refused: %s", reason_code)
            return
        client.subscribe([(r.subscription, 1) for r in self.routes])

    def on_subscribe(self, client, userdata, mid, reason_codes, properties):
        for route, code in zip(self.routes, reason_codes):
            if code.is_failure:
                log.error("broker refused subscription to %s", route.subscription)
            else:
                log.info("subscribed to %s", route.subscription)

    def on_message(self, client, userdata, msg):
        with self.lock:
            if msg.dup and self.pending.get(msg.mid) == msg.payload:
                return
            self.pending[msg.mid] = msg.payload
        self.queue.put((msg, datetime.now(timezone.utc)))

    def request(self, msg, received_at):
        """The API path and JSON body for one MQTT message."""
        try:
            doc = parse(self.routes, msg.topic, msg.payload, received_at, msg.retain)
            if "radio" in doc:
                return RADIO_PATHS[doc.pop("radio")], doc
            if doc.pop("log", False):
                return "/api/v1/log", {**doc, "ts": doc["ts"].isoformat()}
            # sensor, type and ts come last so that no field in the payload replaces them.
            body = {**doc["values"], "sensor": doc["node"], "type": doc["type"], "ts": doc["ts"].isoformat()}
            if "device" in doc:
                body["device"] = doc["device"]
            return READINGS, body
        except Rejected as e:
            log.warning("rejected message on %s: %s", msg.topic, e)
            payload = msg.payload[:4096].decode("utf-8", "replace")
            return "/api/v1/rejected", {"topic": msg.topic, "reason": str(e), "payload": payload}

    def post(self, path, body):
        url, key = self.sensors if path == READINGS else self.api
        request = urllib.request.Request(
            url + path,
            data=json.dumps(body).encode(),
            headers={"Content-Type": "application/json", "X-API-Key": key},
            method="POST",
        )
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read()

    def store(self, path, body):
        """Post, retrying while the API cannot take it. False if told to stop."""
        radio = path.startswith("/api/v1/radio/")
        delay = 1
        while not self.stop.is_set():
            try:
                self.post(path, body)
                return True
            except urllib.error.HTTPError as e:
                if e.code in (PERMANENT_RADIO if radio else PERMANENT):
                    log.error("dropping a message the API will not accept (%s): %s", e.code, e.read()[:500])
                    return True
                log.error("the API%s answered %s, retrying in %ss", " for sensors" if path == READINGS else "", e.code, delay)
            except OSError as e:  # refused, timed out, name not found
                log.error("cannot reach the API%s, retrying in %ss: %s", " for sensors" if path == READINGS else "", delay, e)
            self.stop.wait(delay)
            delay = min(delay * 2, 60)
        return False

    def worker(self):
        while not self.stop.is_set():
            try:
                msg, received_at = self.queue.get(timeout=0.5)
            except queue.Empty:
                continue
            path, body = self.request(msg, received_at)
            if self.store(path, body):
                self.client.ack(msg.mid, msg.qos)
                with self.lock:
                    self.pending.pop(msg.mid, None)
                if path == READINGS:
                    log.info("sent %s from %s", msg.topic, body["sensor"])

    def outbox(self):
        """Hand each queued message to the bridge. The API gives every message out only once."""
        while not self.stop.wait(OUTBOX_SECONDS):
            try:
                while not self.stop.is_set() and (m := json.loads(self.post("/api/v1/radio/next", {}))["message"]):
                    self.client.publish(f"radio/{m['node']}/send", json.dumps(m), qos=1)
                    log.info("passed message %s to the bridge of %s", m["id"], m["node"])
            except (OSError, ValueError) as e:  # HTTPError is an OSError
                log.error("cannot read the outbox: %s", e)
                self.stop.wait(15)

    def start(self):
        self.thread = threading.Thread(target=self.worker, daemon=True)
        self.thread.start()
        if self.has_outbox:
            threading.Thread(target=self.outbox, daemon=True).start()
        m = self.cfg["mqtt"]
        self.client.connect_async(m.get("host", "localhost"), int(m.get("port", 1883)), keepalive=60)
        self.client.loop_start()

    def close(self):
        self.stop.set()
        self.thread.join(timeout=10)
        self.client.disconnect()
        self.client.loop_stop()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    parts, stop = connections(load_config()), threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stop.set())
    for part in parts:
        part.start()
    stop.wait()
    for part in parts:
        part.close()


if __name__ == "__main__":
    main()
