"""Turn an MQTT topic and payload into a reading for the API. No network code here."""
import json
import math
import re
from datetime import datetime, timezone

FORMATS = ("readings", "log", "radio_state", "send_result")
RADIO = ("radio_state", "send_result")  # from the bridge, about messages: not readings
MAX_BYTES = 64 * 1024


class Rejected(ValueError):
    """The payload cannot be stored."""


class Route:
    """A topic pattern such as meshcore/{node}/telemetry, and how to read its payload."""

    def __init__(self, topic, format, fields=None, type="meshcore"):
        if format not in FORMATS:
            raise ValueError(f"unknown format {format!r} for topic {topic!r}")
        self.format = format
        self.type = type  # stored with each reading, to tell the sources apart
        self.fields = fields or {}
        levels = topic.split("/")
        self.subscription = "/".join("+" if lv.startswith("{") else lv for lv in levels)
        parts = [f"(?P<{lv[1:-1]}>[^/]+)" if lv.startswith("{") else re.escape(lv) for lv in levels]
        self.pattern = re.compile("/".join(parts) + r"\Z")
        if "node" not in self.pattern.groupindex:
            raise ValueError(f"topic {topic!r} needs a {{node}} level")


def load_routes(cfg):
    routes = [Route(**r) for r in cfg.get("routes", [])]
    if not routes:
        raise ValueError("config has no [[routes]]")
    return routes


def match(routes, topic):
    for route in routes:
        m = route.pattern.match(topic)
        if m:
            return route, m.groupdict()
    return None, {}


def _key(name):
    """MongoDB field names may not contain dots or start with $."""
    return str(name).replace(".", "_").replace("$", "_").replace("\0", "")


def _clean(value):
    """Keep numbers, booleans, short strings and one level of named parts (GPS, for one)."""
    if isinstance(value, bool):
        return value
    if isinstance(value, int):
        if not -(2**63) <= value < 2**63:
            raise Rejected("integer out of range")
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise Rejected("number is not finite")
        return value
    if isinstance(value, str) and len(value) <= 256:
        return value
    if isinstance(value, dict):
        return {_key(k): _clean(v) for k, v in value.items() if not isinstance(v, dict)}
    raise Rejected(f"unsupported value of type {type(value).__name__}")


def _as_sent(value):
    """Any JSON value, unchanged."""
    try:
        json.dumps(value, allow_nan=False)
    except (ValueError, RecursionError):
        raise Rejected("number is not finite, or data is nested too deeply") from None
    return value


def _timestamp(raw):
    """ISO 8601 text or Unix seconds, returned in UTC."""
    try:
        if isinstance(raw, (int, float)) and not isinstance(raw, bool):
            return datetime.fromtimestamp(raw, timezone.utc)
        ts = datetime.fromisoformat(raw)
    except (TypeError, ValueError, OverflowError, OSError):
        raise Rejected("bad ts") from None
    return ts.astimezone(timezone.utc) if ts.tzinfo else ts.replace(tzinfo=timezone.utc)


def parse(routes, topic, payload, received_at, retained=False):
    """Return {node, type, ts, received_at, topic, values}, or raise Rejected.

    A "log" route returns the entry itself, marked with log: True. The routes in RADIO return the
    object with its node, marked with radio: the format."""
    route, names = match(routes, topic)
    if route is None:
        raise Rejected("no route for topic")
    if len(payload) > MAX_BYTES:
        raise Rejected("payload too large")
    try:
        data = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        raise Rejected("payload is not JSON") from None

    if route.format in RADIO:
        if not isinstance(data, dict):
            raise Rejected("payload is not a JSON object")
        return {**_as_sent(data), "node": names["node"], "radio": route.format}

    if route.format == "log":  # not a reading: something the radio heard
        if not isinstance(data, dict) or not isinstance(data.get("data"), dict) or "ts" not in data:
            raise Rejected("a log entry needs ts, kind and data")
        return {**_as_sent(data), "node": names["node"], "ts": _timestamp(data["ts"]), "log": True}

    if not isinstance(data, dict):
        raise Rejected("payload is not a JSON object")
    readings = data.get("readings")
    if not isinstance(readings, list):
        raise Rejected("no readings list")
    ts = _timestamp(data["ts"]) if "ts" in data else None
    device = _as_sent(data["device"]) if isinstance(data.get("device"), dict) else None
    values = {}
    for r in readings:
        try:
            channel, measure, value = r["channel"], r["type"], r["value"]
        except (KeyError, TypeError):
            raise Rejected("reading needs channel, type and value") from None
        name = _key(route.fields.get(f"{channel}.{measure}", f"{measure}_{channel}")).replace(" ", "_")
        key, n = name, 2
        while key in values:  # a node can repeat a type on one channel
            key, n = f"{name}_{n}", n + 1
        values[key] = _clean(value)
    if not values:
        raise Rejected("no values")

    if retained and not ts:
        raise Rejected("retained message without ts would be stored with the wrong time")
    doc = {
        "ts": ts or received_at,
        "received_at": received_at,
        "node": names["node"],
        "type": route.type,
        "topic": topic,
        "values": values,
    }
    if device:
        doc["device"] = device  # who measured: name, model and so on
    return doc
