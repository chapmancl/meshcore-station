import json
import pathlib
from datetime import datetime, timezone

import pytest

from ingest_settings import load_config
from parsing import Rejected, Route, load_routes, parse

ROOT = pathlib.Path(__file__).parent.parent
ROUTES = load_routes(load_config(ROOT / "config.toml"))
SAMPLES = json.loads((ROOT / "tests" / "sample_readings.json").read_text())
NOW = datetime(2026, 12, 27, 2, 0, tzinfo=timezone.utc)


def run(topic, payload, **kw):
    body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
    return parse(ROUTES, topic, body, NOW, **kw)


def test_meshcore_sample_is_named_by_channel():
    doc = run(**SAMPLES[0])
    assert doc["node"] == "backyard"
    assert doc["values"] == {"battery_v": 4.02, "temperature_c": 3.4, "humidity_pct": 71.5,
                             "pressure_hpa": 1016.3, "board_temperature_c": 9.1}
    assert doc["ts"] == datetime(2026, 12, 26, 21, 0, tzinfo=timezone.utc)
    assert doc["type"] == "meshcore"


def test_unmapped_repeated_and_gps_readings():
    doc = run("meshcore/n/telemetry", {"readings": [
        {"channel": 3, "type": "generic sensor", "value": 1},
        {"channel": 3, "type": "generic sensor", "value": 2},
        {"channel": 1, "type": "gps", "value": {"latitude": 1.0, "longitude": 2.0, "altitude": 3.0}}]})
    assert doc["values"]["generic_sensor_3"] == 1 and doc["values"]["generic_sensor_3_2"] == 2
    assert doc["values"]["gps_1"]["latitude"] == 1.0


@pytest.mark.parametrize("topic,payload", [
    ("other/x", {"a": 1}),
    ("weather/x/json", {"a": 1}),
    ("meshcore/x/telemetry", b"not json"),
    ("meshcore/x/telemetry", [1, 2]),
    ("meshcore/x/telemetry", {}),
    ("meshcore/x/telemetry", {"readings": []}),
    ("meshcore/x/telemetry", b'{"readings": [{"channel": 1, "type": "voltage", "value": NaN}]}'),
    ("meshcore/x/telemetry", {"readings": [{"channel": 1, "type": "voltage", "value": 4}], "ts": "yesterday"}),
    ("meshcore/x/telemetry", b"x" * 70000),
    ("meshcore/x/telemetry", {"readings": [{"type": "voltage"}]}),
])
def test_bad_payloads_are_rejected(topic, payload):
    with pytest.raises(Rejected):
        run(topic, payload)


def test_retained_without_ts_is_rejected():
    readings = [{"channel": 1, "type": "voltage", "value": 4}]
    with pytest.raises(Rejected):
        run("meshcore/x/telemetry", {"readings": readings}, retained=True)
    assert run("meshcore/x/telemetry", {"readings": readings, "ts": 1798300000}, retained=True)


def test_dots_and_dollars_are_removed_from_names():
    assert run("meshcore/x/telemetry", {"readings": [{"channel": 1, "type": "$a.b", "value": 1}]})["values"] == {"_a_b_1": 1}


def test_route_needs_node():
    with pytest.raises(ValueError):
        Route("meshcore/heard", "log")
