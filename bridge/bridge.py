#!/usr/bin/env python3
"""The program that talks to a companion radio, over USB serial or TCP, and passes what it says to MQTT.

  python bridge.py --list           show the companion's contacts, then exit
  python bridge.py --config FILE    settings of another radio; each radio needs its own bridge
"""
import argparse
import asyncio
import json
import logging
import os
import signal
import socket
import sys
import time
from datetime import datetime, timezone

from meshcore import EventType, MeshCore

from bridge_settings import load_config, load_env, mqtt_client
from observer import Observers
from outbound import Outbound, one_at_a_time
from packets import KINDS, describe
from repeaters import CLI_REPLY

log = logging.getLogger("bridge")
# What the companion reports without being asked, and the kind it is logged as.
HEARD = {
    EventType.RX_LOG_DATA: "packet",  # every packet the radio receives, readable or not
    EventType.CONTACT_MSG_RECV: "direct_message",
    EventType.CHANNEL_MSG_RECV: "channel_message",
    EventType.CHANNEL_DATA_RECV: "channel_data",
    EventType.NEW_CONTACT: "new_contact",
    EventType.RAW_DATA: "raw_data",
    EventType.CONTROL_DATA: "control_data",
    EventType.PUSHED_TELEMETRY: "pushed_telemetry",
}


def own_name(cfg):
    """The name this bridge gives its companion: its topics, and which radio it is in the API."""
    name = next((n["name"] for n in cfg["bridge"].get("nodes", []) if n.get("companion")), "companion")
    if not name or len(name) > 64 or any(c in name for c in "/+#"):
        raise SystemExit(f"the companion's name {name!r} must be 1 to 64 characters, without / + or #")
    return name


async def connect(cfg):
    if cfg.get("connection", "serial") == "tcp":
        mc = await MeshCore.create_tcp(cfg["tcp_host"], int(cfg.get("tcp_port", 5000)))
    else:
        mc = await MeshCore.create_serial(cfg.get("serial_port", "/dev/ttyUSB0"), int(cfg.get("baudrate", 115200)))
    if mc is None:
        raise ConnectionError("no answer from the companion radio")
    one_at_a_time(mc)
    # Sensors ignore requests stamped earlier than the last one they saw, so keep the clock right.
    await mc.commands.set_time(int(time.time()))
    return mc


def find(mc, node):
    if node.get("key_prefix"):
        return mc.get_contact_by_key_prefix(node["key_prefix"])
    return mc.get_contact_by_name(node.get("contact_name", node["name"]))


async def poll_self(mc):
    """The companion's own readings, asked over USB; nothing is sent by radio."""
    event = await mc.commands.get_self_telemetry()
    readings = None if event.type == EventType.ERROR else event.payload.get("lpp")
    return {"public_key": mc.self_info.get("public_key", "")}, readings


async def poll(mc, node, logged_in):
    """Return (contact, readings); readings is None if the node did not answer."""
    if node.get("companion"):
        return await poll_self(mc)
    contact = find(mc, node)
    if contact is None:
        await mc.commands.get_contacts()
        contact = find(mc, node)
    if contact is None:
        log.warning("%s: not in the companion's contacts yet (has it advertised?)", node["name"])
        return None, None
    env = node.get("password_env")
    if env and node["name"] not in logged_in:
        password = os.environ.get(env)
        if not password:
            log.error("%s: environment variable %s is empty", node["name"], env)
        elif await mc.commands.send_login_sync(contact, password, min_timeout=10):
            logged_in.add(node["name"])
        else:
            log.warning("%s: login got no answer", node["name"])
    readings = await mc.commands.req_telemetry_sync(contact, min_timeout=10)
    if readings is None:
        logged_in.discard(node["name"])
    return contact, readings


async def companion_details(mc):
    """What the companion says about itself, stored with its readings."""
    me = mc.self_info
    event = await mc.commands.send_device_query()
    board = {} if event.type == EventType.ERROR else event.payload
    return {
        "name": me.get("name"),
        "kind": "companion",
        "public_key": me.get("public_key"),
        "model": board.get("model"),
        "firmware": board.get("ver"),
        "firmware_date": board.get("fw_build"),
        "frequency_mhz": me.get("radio_freq"),
        "bandwidth_khz": me.get("radio_bw"),
        "spreading_factor": me.get("radio_sf"),
        "coding_rate": me.get("radio_cr"),
        "tx_power_dbm": me.get("tx_power"),
    }


def device(node, contact, companion):
    """The radio a reading came from: its own name, not the one given in config.toml."""
    if node.get("companion"):
        details = companion
    else:
        hops = contact.get("out_path_len", -1)
        details = {
            "name": contact.get("adv_name"),
            "kind": KINDS.get(contact.get("type")),
            "public_key": contact.get("public_key"),
            "hops": hops if hops >= 0 else None,  # -1: no route known yet
            "via": companion.get("name"),
        }
    return {k: v for k, v in details.items() if v not in (None, "")}


def message(node, contact, readings, now=None, companion=None):
    return {
        "ts": (now or datetime.now(timezone.utc)).isoformat(timespec="seconds"),
        "node": node["name"],
        "pubkey": contact.get("public_key", "")[:12],
        "device": device(node, contact, companion or {}),
        "readings": readings,
    }


def heard(mc, event, channels=None, now=None):
    """One log entry for something the radio picked up."""
    data = dict(event.payload)
    sender = summary = None
    if event.type == EventType.RX_LOG_DATA:
        names = {key: contact.get("adv_name") for key, contact in mc.contacts.items()}
        names[mc.self_info.get("public_key", "")] = mc.self_info.get("name")
        sender, summary, data = describe(data, names)
    elif data.get("pubkey_prefix"):
        sender = (mc.get_contact_by_key_prefix(data["pubkey_prefix"]) or {}).get("adv_name")
    if "channel_idx" in data:
        data["channel"] = (channels or {}).get(data["channel_idx"], f"channel {data['channel_idx']}")
    if summary is None and data.get("text"):
        summary = f"{sender or data.get('channel') or data.get('pubkey_prefix')}: {data['text']}"
    entry = {
        "ts": (now or datetime.now(timezone.utc)).isoformat(timespec="milliseconds"),
        "kind": HEARD[event.type],
        "data": data,
    }
    if sender:
        entry["from"] = sender
    if summary:
        entry["summary"] = summary
    return entry


async def channel_names(mc):
    """The companion's channels by number. Asking also lets the library name channels in packets."""
    names = {}
    for number in range(40):
        event = await mc.commands.get_channel(number)
        if event.type != EventType.CHANNEL_INFO:
            break
        if event.payload.get("channel_name"):
            names[number] = event.payload["channel_name"]
    return names


async def log_heard(mc, client, topic, channels):
    """Publish everything the radio hears. Reading messages takes them off the companion."""
    def on_event(event):
        # A repeater's answers to commands stay out of the log: they can hold its passwords.
        if event.type in HEARD and not (event.type == EventType.CONTACT_MSG_RECV and event.payload.get("txt_type") == CLI_REPLY):
            body = json.dumps(heard(mc, event, channels), default=lambda v: v.hex() if isinstance(v, bytes) else str(v))
            client.publish(topic, body, qos=1)

    mc.subscribe(None, on_event)
    await mc.start_auto_message_fetching()
    for _ in range(300):  # messages that arrived while nothing was connected
        if (await mc.commands.get_msg()).type in (EventType.NO_MORE_MSGS, EventType.ERROR):
            break


def radio_state(mc, channels, settings=None):
    """The radio's settings and who it can talk to. Without channel secrets or other people's positions."""
    return {
        "name": mc.self_info.get("name"),
        "public_key": mc.self_info.get("public_key"),
        "contacts": [{"public_key": key, "name": c.get("adv_name"), "kind": KINDS.get(c.get("type"), "unknown"),
                      "path_hops": c.get("out_path_len", -1)}  # of the saved route; -1: none, so messages flood
                     for key, c in mc.contacts.items()],
        "can_add_contacts": True,
        "can_reset_path": True,
        "channels": list(channels.values()),
        "settings": settings or {},
        "channel_slots": [{"slot": number, "name": name} for number, name in channels.items()],
    }


async def pause(seconds, *events):
    """Wait, but not longer than until one of the events."""
    waiting = [asyncio.ensure_future(event.wait()) for event in events]
    await asyncio.wait(waiting, timeout=seconds, return_when=asyncio.FIRST_COMPLETED)
    for task in waiting:
        task.cancel()


async def run(cfg, client, stop, outbound=None):
    b = cfg["bridge"]
    nodes = b.get("nodes", [])
    if not nodes:
        raise SystemExit("config has no [[bridge.nodes]]")
    interval = max(int(b.get("interval_seconds", 600)), 60)  # spare the shared airtime
    topic = b.get("topic", "meshcore/{node}/telemetry")
    log_topic = b.get("log_topic")
    if log_topic:
        log_topic = log_topic.format(node=own_name(cfg))
    observers = Observers(cfg)
    mc, logged_in, silent_rounds, companion, channels = None, set(), 0, {}, {}
    while not stop.is_set():
        wait = interval
        try:
            if outbound and outbound.restarted.is_set():
                outbound.restarted.clear()
                raise ConnectionError("the radio was restarted; connecting again soon")
            if mc is None:
                mc = await connect(b)
                logged_in.clear()
                await mc.commands.get_contacts()
                companion = await companion_details(mc)
                observers.start(mc, companion)
                if log_topic or outbound:
                    channels = await channel_names(mc)
                if log_topic:
                    await log_heard(mc, client, log_topic, channels)
                    log.info("logging everything heard to %s", log_topic)
                elif outbound:
                    await mc.start_auto_message_fetching()  # repeaters answer commands with messages
                if outbound:
                    outbound.radio(mc, channels, companion)
                    await outbound.publish_state()
            elif outbound:  # people the radio met since the last round
                await mc.commands.get_contacts()
                await outbound.publish_state()
            answered = 0
            for node in nodes:
                contact, readings = await poll(mc, node, logged_in)
                if not readings:
                    log.warning("%s: no telemetry this round", node["name"])
                    continue
                answered += 1
                body = json.dumps(message(node, contact, readings, companion=companion))
                client.publish(topic.format(node=node["name"]), body, qos=1)
                log.info("%s: published %d readings", node["name"], len(readings))
            silent_rounds = 0 if answered else silent_rounds + 1
            if silent_rounds >= 3 or not mc.is_connected:
                raise ConnectionError("nothing heard, reconnecting to the companion")
        except Exception as e:  # USB unplugged, Wi-Fi drop, bad frame: start over
            log.error("%s", e)
            silent_rounds = 0
            await observers.stop()
            if outbound:
                outbound.radio(None, {})
            if mc is not None:
                try:
                    await mc.disconnect()
                except Exception:
                    log.debug("disconnect failed", exc_info=True)
                mc, wait = None, 30
            else:
                wait = 30
        await pause(wait, stop, *([outbound.restarted] if outbound else []))
    await observers.stop()
    if mc is not None:
        await mc.disconnect()


async def list_contacts(cfg):
    # Node names often hold emoji, which a Windows console may not be able to print.
    sys.stdout.reconfigure(errors="replace")
    mc = await connect(cfg["bridge"])
    print(f"this companion's public key: {mc.self_info.get('public_key')}")
    result = await mc.commands.get_contacts()
    if result.type == EventType.ERROR:
        log.error("could not read contacts: %s", result.payload)
    for key, contact in mc.contacts.items():
        print(f"{key[:12]}  type={contact.get('type')}  {contact.get('adv_name')}")
    await mc.disconnect()


async def amain(args):
    cfg = load_config(args.config)
    if args.list:
        try:
            await list_contacts(cfg)
        except OSError as e:  # no such port, port in use, no answer
            raise SystemExit(f"cannot reach the radio: {e}\nCheck serial_port in config.toml, and close other programs that use the radio.")
        return
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, stop.set)
        except NotImplementedError:  # Windows
            signal.signal(sig, lambda *_: loop.call_soon_threadsafe(stop.set))
    client = mqtt_client(cfg, f"meshcore-bridge-{own_name(cfg)}-{socket.gethostname()}")  # two alike would cut each other off
    m = cfg["mqtt"]
    outbound = worker = None
    if cfg["bridge"].get("send"):
        outbound = Outbound(client, own_name(cfg), cfg["bridge"].get("rooms", []), radio_state)
        worker = asyncio.create_task(outbound.work())
    client.connect_async(m.get("host", "localhost"), int(m.get("port", 1883)))
    client.loop_start()
    try:
        await run(cfg, client, stop, outbound)
    finally:
        if worker:
            worker.cancel()
        client.disconnect()
        client.loop_stop()


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("meshcore").setLevel(logging.INFO)  # its debug output shows repeaters' answers, passwords included
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--list", action="store_true", help="show the companion's contacts and exit")
    parser.add_argument("--config", metavar="FILE", help="settings file, instead of config.toml")
    args = parser.parse_args()
    load_env()
    asyncio.run(amain(args))


if __name__ == "__main__":
    main()
