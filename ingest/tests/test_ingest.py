"""ingest.py against a stand-in API on localhost."""
import json
import pathlib
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from types import SimpleNamespace

from ingest_settings import load_config
from ingest import connections

RADIO_KEY, SENSORS_KEY = "radio-key", "sensors-key"


class Api(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.seen.append((self.path, self.headers["X-API-Key"], body))
        self.send_response(self.server.answers.pop(0) if self.server.answers else 201)
        self.end_headers()

    def log_message(self, *args):
        pass


def message(topic, payload, mid=1, retain=False):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return SimpleNamespace(topic=topic, payload=body, mid=mid, qos=1, dup=False, retain=retain)


READING = {"ts": 1798300000, "readings": [{"channel": 1, "type": "voltage", "value": 4.1}], "device": {"name": "VAN"}}
HEARD = {"ts": 1798300000, "kind": "packet", "data": {"type": "advert"}}


def stand_in():
    server = HTTPServer(("127.0.0.1", 0), Api)
    server.seen, server.answers = [], []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class IngestTest(unittest.TestCase):
    def setUp(self):
        self.api, self.sensors = stand_in(), stand_in()
        self.cfg = load_config(pathlib.Path(__file__).parents[1] / "config.toml")
        self.cfg["api"] = {"url": f"http://127.0.0.1:{self.api.server_port}", "key": RADIO_KEY}
        self.cfg["sensors"] = {"url": f"http://127.0.0.1:{self.sensors.server_port}", "key": SENSORS_KEY}
        self.radio, self.readings = connections(self.cfg)
        self.acked = []
        for part in (self.radio, self.readings):
            part.done = threading.Event()
            part.client.ack = lambda mid, qos, part=part: (self.acked.append(mid), part.done.set())
            threading.Thread(target=part.worker, daemon=True).start()

    def tearDown(self):
        for part in (self.radio, self.readings):
            part.stop.set()
        for server in (self.api, self.sensors):
            server.shutdown()
            server.server_close()

    def deliver(self, part, msg):
        part.done.clear()
        part.on_message(None, None, msg)
        self.assertTrue(part.done.wait(10), "not acknowledged")

    def test_each_connection_has_its_own_topics_and_name(self):
        self.assertEqual([r.subscription for r in self.readings.routes], ["meshcore/+/telemetry"])
        self.assertEqual([r.subscription for r in self.radio.routes], ["meshcore/+/heard", "meshcore/+/radio", "meshcore/+/result"])
        self.assertNotEqual(self.radio.client._client_id, self.readings.client._client_id)
        self.assertEqual([self.radio.has_outbox, self.readings.has_outbox], [True, False])

    def test_reading_goes_to_the_sensors_with_their_key_only(self):
        self.deliver(self.readings, message("meshcore/van/telemetry", READING))
        path, key, body = self.sensors.seen[0]
        self.assertEqual((path, key), ("/api/v1/readings", SENSORS_KEY))
        self.assertEqual(body, {"battery_v": 4.1, "sensor": "van", "type": "meshcore", "ts": "2026-12-26T15:46:40+00:00", "device": {"name": "VAN"}})
        self.assertEqual(self.api.seen, [])

    def test_what_was_heard_goes_to_the_radio_api(self):
        self.deliver(self.radio, message("meshcore/van/heard", HEARD))
        self.deliver(self.radio, message("meshcore/van/radio", {"name": "VAN"}, mid=2))
        self.assertEqual([seen[:2] for seen in self.api.seen], [("/api/v1/log", RADIO_KEY), ("/api/v1/radio/state", RADIO_KEY)])
        self.assertEqual(self.sensors.seen, [])

    def test_sensors_that_are_down_do_not_hold_up_the_radio(self):
        self.sensors.answers = [503] * 20
        self.readings.on_message(None, None, message("meshcore/van/telemetry", READING, mid=7))
        self.deliver(self.radio, message("meshcore/van/heard", HEARD, mid=8))
        self.assertEqual(self.acked, [8])

    def test_outage_is_retried_with_the_same_body_before_acking(self):
        self.sensors.answers = [503]
        self.deliver(self.readings, message("meshcore/van/telemetry", READING))
        self.assertEqual(len(self.sensors.seen), 2)
        self.assertEqual(self.sensors.seen[0], self.sensors.seen[1])
        self.assertEqual(self.acked, [1])

    def test_refused_reading_is_dropped_not_retried(self):
        self.sensors.answers = [400]
        self.deliver(self.readings, message("meshcore/van/telemetry", READING))
        self.assertEqual(len(self.sensors.seen), 1)

    def test_unreadable_message_is_recorded_at_the_radio_api(self):
        self.deliver(self.readings, message("meshcore/van/telemetry", b"not json"))
        path, key, body = self.api.seen[0]
        self.assertEqual((path, key, body["payload"]), ("/api/v1/rejected", RADIO_KEY, "not json"))

    def test_without_sensors_there_is_one_connection(self):
        self.assertEqual(len(connections({**self.cfg, "sensors": {}})), 1)
        with self.assertRaises(SystemExit):
            connections({**self.cfg, "sensors": {"url": "http://x"}})


if __name__ == "__main__":
    unittest.main()
