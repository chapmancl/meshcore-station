"""Send messages that people queued on the page, through this bridge's companion radio.

They arrive from the broker on radio/{node}/send; what became of each goes back on
meshcore/{node}/result. One is sent at a time, to spare the shared airtime.
"""
import asyncio
import hashlib
import json
import logging
import os
import re
import time
from collections import deque

from meshcore import EventType

import own_radio
from packets import KINDS
from repeaters import Repeaters

log = logging.getLogger("outbound")
TABLE_FULL = 3  # the radio's error code
ROOM = 3  # contact type of a room server
PEOPLE_AND_ROOMS = (1, ROOM)
PUBLIC_KEY = bytes.fromhex("8b3387e9c5cdea6ac9e5edbaa115cd72")  # everyone has this one: it is no secret


async def read_channels(mc):
    """Every channel slot of the radio, empty ones too: {number: (name, key)}."""
    slots = {}
    for number in range(256):
        event = await mc.commands.get_channel(number)
        if event.type == EventType.ERROR:
            if (event.payload or {}).get("reason") in ("timeout", "no_event_received"):
                raise TimeoutError("no answer about a channel")  # not the same as the end of the list
            break
        slots[number] = (event.payload.get("channel_name") or "", bytes(event.payload.get("channel_secret") or b""))
    return slots


def one_at_a_time(mc):
    """Let each command get its own answer before the next one starts.

    The library matches an answer to whichever command waits for that kind of answer, so a message
    sent while a sensor is asked for telemetry could take the other's answer.
    """
    lock, send = asyncio.Lock(), mc.commands.send

    async def locked(*args, **kwargs):
        async with lock:
            return await send(*args, **kwargs)

    mc.commands.send = locked


class Outbound:
    def __init__(self, client, node, rooms=(), state=None):
        self.client = client
        self.describe = state  # what to tell the page about the radio, after a change
        self.send_topic = f"radio/{node}/send"
        self.result_topic = f"meshcore/{node}/result"
        self.state_topic = f"meshcore/{node}/radio"
        self.rooms = rooms  # [{key_prefix, password_env}]
        self.loop = asyncio.get_running_loop()
        self.queue = asyncio.Queue()
        self.key = None  # of the radio last connected
        self.done = deque(maxlen=500)  # the broker may deliver a message twice
        self.settings = {}
        self.repeaters = Repeaters()
        self.asked = asyncio.Queue()  # of repeaters: slow, so messages do not wait for it
        self.restarted = asyncio.Event()  # tells the bridge to connect again
        self.radio(None, {})
        client.on_connect = self.on_connect
        client.on_message = self.on_message

    def radio(self, mc, channels, companion=None):
        self.mc, self.channels, self.joined = mc, channels, set()
        self.repeaters.forget()
        self.companion = {} if companion is None else companion  # sent along with its readings
        if mc is not None:
            self.key = mc.self_info.get("public_key")

    async def publish_state(self, fresh=True):
        mc = self.mc
        if mc is None or not self.describe:
            return
        if fresh:
            self.settings = await own_radio.read(mc)
        self.client.publish(self.state_topic, json.dumps(self.describe(mc, self.channels, self.settings)), qos=1)

    # These two run in the MQTT client's thread.
    def on_connect(self, client, userdata, flags, reason_code, properties):
        if reason_code.is_failure:
            log.error("MQTT connection refused: %s", reason_code)
        else:
            client.subscribe(self.send_topic, 1)

    def on_message(self, client, userdata, msg):
        self.loop.call_soon_threadsafe(self.queue.put_nowait, msg.payload)

    def report(self, id, status, detail=None, more=None):
        body = {"id": id, "status": status, **({"detail": detail} if detail else {}), **(more or {})}
        self.client.publish(self.result_topic, json.dumps(body), qos=1)
        log.info("message %s: %s%s", id, status, f" ({detail})" if detail else "")

    async def work(self):
        helper = asyncio.create_task(self.work_on_repeaters())
        try:
            await self.work_on_messages()
        finally:
            helper.cancel()

    async def work_on_repeaters(self):
        while True:
            id, to, args, expires = await self.asked.get()
            mc = self.mc
            if mc is None or time.time() > expires:
                self.report(id, "failed", "Not sent: it waited too long")
                continue
            self.report(id, "sending")
            try:
                self.report(id, *await self.repeaters.handle(mc, to, args))
            except Exception as e:
                log.error("a repeater request failed: %s", type(e).__name__)  # no more: it could show a password
                self.report(id, "unconfirmed", f"The radio stopped answering: {type(e).__name__}")

    async def work_on_messages(self):
        while True:
            payload = await self.queue.get()
            try:
                m = json.loads(payload)
                id, to, text, expires = m["id"], m["to"], m["text"], m["expires"]
            except (ValueError, KeyError, TypeError):
                log.error("ignored a send request that cannot be read")
                continue
            if id in self.done:
                continue
            if m.get("radio_key") and m["radio_key"] != self.key:
                # Another radio uses this one's name; that one reports what became of the message.
                log.error("message %s is for another radio with the same name; not sent here", id)
                continue
            self.done.append(id)
            if time.time() > expires:
                self.report(id, "failed", "Not sent: it waited too long")
                continue
            if self.mc is None:
                self.report(id, "failed", "Not sent: the radio is not connected")
                continue
            if to.startswith("repeater:"):
                self.asked.put_nowait((id, to, m.get("args") or {}, expires))
                continue
            self.report(id, "sending")
            try:
                if to.startswith("channels:"):
                    self.report(id, *await self.change_channels(to, m.get("args") or {}))
                elif to.startswith("contacts:"):
                    self.report(id, *await self.add_contact(to, m.get("args") or {}))
                elif to.startswith("settings:"):
                    self.report(id, *await self.change_settings(to, m.get("args") or {}))
                elif to.startswith("path:"):
                    self.report(id, *await self.reset_path(to.removeprefix("path:")))
                else:
                    self.report(id, *await self.send(to, text))
            except Exception as e:  # USB unplugged half way, for one
                log.exception("sending failed")
                self.report(id, "unconfirmed", f"The radio stopped answering: {type(e).__name__}")

    async def send(self, to, text):
        """(status, detail)"""
        mc = self.mc
        kind, _, name = to.partition(":")
        if kind == "advert":
            event = await mc.commands.send_advert(flood=name == "flood")
            if event.type == EventType.ERROR:
                return "failed", f"The radio refused it: {event.payload}"
            return "sent", None  # nobody confirms an advert
        if kind == "channel":
            number = next((n for n, known in self.channels.items() if known == name), None)
            if number is None:
                return "failed", "The radio has no such channel"
            event = await mc.commands.send_chan_msg(number, text)
            if event.type == EventType.ERROR:
                return "failed", f"The radio refused it: {event.payload}"
            return "sent", None  # nobody confirms a channel message
        contact = mc.get_contact_by_key_prefix(name) if kind == "contact" and name else None
        if contact is None or contact.get("type") not in PEOPLE_AND_ROOMS:
            return "failed", "The radio has no such person or room"
        if contact["type"] == ROOM and not await self.join(mc, contact):
            return "failed", "Could not log in to the room"
        if await mc.commands.send_msg_with_retry(contact, text):
            return "delivered", None
        return "unconfirmed", "No confirmation came back; it may still have arrived"

    async def add_contact(self, to, args):
        """(status, detail). Nothing is transmitted."""
        mc, key, name = self.mc, args.get("public_key"), args.get("name")
        kind = next((n for n, known in KINDS.items() if known == args.get("kind")), None)
        if to != "contacts:add":
            return "failed", "This bridge does not know how to do that"
        if not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key) or kind is None:
            return "failed", "The contact's key or kind is missing or wrong"
        if not name or not isinstance(name, str) or len(name.encode()) > 31:
            return "failed", "The contact's name is missing or too long"
        await mc.commands.get_contacts()  # adding one it has would forget the way there
        if key in mc.contacts:
            return "failed", "The radio already has this contact"
        # -1: no route known, so the first message goes out as a flood and the answer brings the route.
        event = await mc.commands.add_contact({
            "public_key": key, "type": kind, "adv_name": name, "flags": 0, "out_path": "", "out_path_len": -1,
            "out_path_hash_mode": -1, "last_advert": 0, "adv_lat": 0, "adv_lon": 0})
        if event.type == EventType.ERROR:
            full = (event.payload or {}).get("error_code") == TABLE_FULL
            return "failed", "The radio has no room for another contact" if full else "The radio refused the contact"
        await mc.commands.get_contacts()
        await self.publish_state(fresh=False)
        return ("done", None) if key in mc.contacts else ("failed", "The radio did not keep the contact")

    async def reset_path(self, key):
        """(status, detail). Forget the saved route to one contact; the next message floods. Nothing is transmitted."""
        mc = self.mc
        contact = mc.get_contact_by_key_prefix(key) if re.fullmatch("[0-9a-f]{12}", key) else None
        if contact is None:
            return "failed", "The radio has no such contact"
        event = await mc.commands.reset_path(contact)
        if event.type == EventType.ERROR:
            return "failed", "The radio refused to clear the path"
        await mc.commands.get_contacts()
        await self.publish_state(fresh=False)
        return "done", None

    async def change_settings(self, to, args):
        mc = self.mc
        if to == "settings:restart":
            await mc.commands.reboot()  # gives no answer
            self.radio(None, {})
            self.restarted.set()
            return "done", None
        if to != "settings:change":
            return "failed", "This bridge does not know how to do that"
        result = await own_radio.change(mc, args)
        me = mc.self_info
        self.companion.update({ours: me.get(theirs) for ours, theirs in (
            ("name", "name"), ("frequency_mhz", "radio_freq"), ("bandwidth_khz", "radio_bw"),
            ("spreading_factor", "radio_sf"), ("coding_rate", "radio_cr"), ("tx_power_dbm", "tx_power"))})
        await self.publish_state()
        return result

    async def change_channels(self, to, args):
        """(status, detail). The key is never logged or reported."""
        mc, name = self.mc, args.get("name")
        if not name or not isinstance(name, str) or len(name.encode()) > 31:
            return "failed", "The channel's name is missing or too long"
        slots = await read_channels(mc)
        if to == "channels:leave":
            number, key = args.get("slot"), bytes(16)
            if slots.get(number, ("",))[0] != name:
                return "failed", "The radio has no such channel in that place"
            event = await mc.commands.set_channel(number, "", key)
        elif to == "channels:join":
            if name.startswith("#"):
                key = hashlib.sha256(name.encode()).digest()[:16]
            else:
                try:
                    key = bytes.fromhex(args.get("key") or "") or (PUBLIC_KEY if name == "Public" else b"")
                except ValueError:
                    key = b""
            if len(key) != 16 or not any(key):
                return "failed", "The channel's key is missing or wrong"
            same = next((known for known, k in slots.values() if known and (known == name or k == key)), None)
            if same:
                return "failed", f"The radio already has this channel: {same}" if same != name else "The radio already has a channel with this name"
            number = next((n for n, (known, k) in slots.items() if not known and not any(k)), None)
            if number is None:
                return "failed", "The radio has no room for another channel. Leave one first"
            event = await mc.commands.set_channel(number, name, key)
        else:
            return "failed", "This bridge does not know how to do that"
        if event.type == EventType.ERROR:
            return "failed", "The radio refused the change"
        after = await read_channels(mc)
        self.channels.clear()  # shared with the log and the radio's reports, so changed in place
        self.channels.update({n: known for n, (known, _) in after.items() if known})
        await self.publish_state(fresh=False)
        if after.get(number) != ("" if to == "channels:leave" else name, key):
            return "failed", "The radio did not keep the change"
        return "done", None

    async def join(self, mc, contact):
        """A room takes posts, and passes on other people's, only after a login."""
        key = contact["public_key"]
        if key in self.joined:
            return True
        room = next((r for r in self.rooms if r.get("key_prefix") and key.startswith(r["key_prefix"])), {})
        password = os.environ.get(room.get("password_env", ""), "")
        if not await mc.commands.send_login_sync(contact, password, min_timeout=10):
            return False
        self.joined.add(key)
        return True
