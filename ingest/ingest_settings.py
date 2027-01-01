"""The ingest service's settings: config.toml, with addresses and passwords from the environment."""
import os
import tomllib

import paho.mqtt.client as mqtt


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
    for part, key, env in (("api", "url", "API_URL"), ("api", "key", "RADIO_KEY"),
                           ("sensors", "url", "SENSORS_API_URL"), ("sensors", "key", "SENSORS_API_KEY")):
        if os.environ.get(env):
            cfg.setdefault(part, {})[key] = os.environ[env]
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
