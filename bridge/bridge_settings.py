"""The bridge's settings: config.toml, and .env beside it for passwords and the broker's address."""
import os
import pathlib
import tomllib

import paho.mqtt.client as mqtt


def load_env(path=pathlib.Path(__file__).with_name(".env")):
    """Take NAME=value lines from .env. What the environment already has goes first."""
    try:
        lines = path.read_text(encoding="utf-8-sig").splitlines()
    except FileNotFoundError:
        return
    for line in lines:
        name, equals, value = line.strip().partition("=")
        if equals and name and not name.startswith("#"):
            os.environ.setdefault(name.strip(), value.strip())


def load_config(path=None):
    """Read the TOML config, then let environment variables override the connection settings."""
    path = path or os.environ.get("CONFIG", "config.toml")
    with open(path, "rb") as f:
        cfg = tomllib.load(f)
    m = cfg.setdefault("mqtt", {})
    for key, env in (("host", "MQTT_HOST"), ("port", "MQTT_PORT"),
                     ("username", "MQTT_USERNAME"), ("password", "MQTT_PASSWORD")):
        if os.environ.get(env):
            m[key] = os.environ[env]
    if os.environ.get("SERIAL_PORT"):
        cfg.setdefault("bridge", {})["serial_port"] = os.environ["SERIAL_PORT"]
    return cfg


def mqtt_client(cfg, client_id, **kwargs):
    """A paho client with login and TLS taken from the [mqtt] section."""
    m = cfg["mqtt"]
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, client_id=client_id, **kwargs)
    if m.get("username"):
        client.username_pw_set(m["username"], m.get("password"))
    if m.get("tls"):
        client.tls_set(ca_certs=m.get("ca_cert"))
    client.reconnect_delay_set(1, 60)
    return client
