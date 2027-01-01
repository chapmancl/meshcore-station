"""Log in to repeaters and manage them over the air, for the page.

Passwords, commands and answers are never logged here. A repeater does not answer a wrong
password, so that looks the same as being out of reach.
"""
import asyncio
import time

from meshcore import EventType

REPEATER = 2  # contact type
CLI_REPLY = 1  # text type of an answer to a command
LOGIN_SECONDS = 600  # without use; then the password is asked for again
WAIT = 15  # seconds for an answer, or longer when the radio expects so
SETTINGS = ("name", "radio", "tx", "repeat", "lat", "lon", "advert.interval", "flood.advert.interval", "flood.max", "owner.info")
NO_ANSWER = "No answer from the repeater"
SILENT = ("reboot", "clkreboot", "start ota")  # it restarts instead of answering


class Problem(Exception):
    def __init__(self, status, detail):
        super().__init__(detail)
        self.status, self.detail = status, detail


class Repeaters:
    def __init__(self):
        self.logins = {}  # public key: (until, admin)
        self.stamp = 0  # of the last thing sent: repeaters ignore anything not newer
        self.number = 0

    def forget(self):
        self.logins = {}

    def login(self, key):
        """What the page is told: {admin, seconds}, or None."""
        until, admin = self.logins.get(key, (0, False))
        left = int(until - time.monotonic())
        return {"admin": admin, "seconds": left} if left > 0 else None

    async def handle(self, mc, to, args):
        """(status, detail, {answer, login}) of repeater:<action>:<start of its key>"""
        _, action, prefix = to.split(":", 2)
        contact = mc.get_contact_by_key_prefix(prefix) if prefix else None
        if contact is None or contact.get("type") != REPEATER:
            return "failed", "The radio has no such repeater", {"login": None}
        key, status, detail, answer = contact["public_key"], "done", None, None
        try:
            if action not in ("login", "logout"):
                login = self.login(key)
                if not login:
                    raise Problem("failed", "Log in to the repeater first")
                if action in ("settings", "change", "command") and not login["admin"]:
                    raise Problem("failed", "This needs the repeater's admin password; the login only allows looking")
            answer = await getattr(self, f"_{action}")(mc, contact, args)
            if answer and "problem" in answer:
                status, detail = answer.pop("problem")
            if key in self.logins and action != "login" and status != "unconfirmed":
                self.logins[key] = (time.monotonic() + LOGIN_SECONDS, self.logins[key][1])
        except Problem as e:
            status, detail = e.status, e.detail
        return status, detail, {"login": self.login(key), **({"answer": answer} if answer else {})}

    async def _login(self, mc, contact, args):
        await self._settle(mc)
        event = await mc.commands.send_login_sync(contact, args["password"], min_timeout=WAIT)
        await self._mark(mc)
        # The library takes any login's answer, such as a late one from another repeater.
        if event is None or not contact["public_key"].startswith(event.payload.get("pubkey_prefix") or "?"):
            raise Problem("failed", "No answer: the password is wrong, or the repeater is out of reach")
        self.logins[contact["public_key"]] = (time.monotonic() + LOGIN_SECONDS, bool(event.payload.get("is_admin")))

    async def _logout(self, mc, contact, args):
        self.logins.pop(contact["public_key"], None)
        await mc.commands.send_logout(contact)

    async def _status(self, mc, contact, args):
        found = await self._ask(mc, mc.commands.req_status_sync(contact, min_timeout=WAIT))
        return {"status": {k: v for k, v in found.items() if isinstance(v, (int, float))}}

    async def _neighbours(self, mc, contact, args):
        found = await self._ask(mc, mc.commands.fetch_all_neighbours(contact, pubkey_prefix_length=6, min_timeout=WAIT))
        return {"total": found["neighbours_count"], "neighbours": [
            {"key": n["pubkey"], "name": (mc.get_contact_by_key_prefix(n["pubkey"]) or {}).get("adv_name"), "seconds": n["secs_ago"], "snr": n["snr"]}
            for n in found["neighbours"][:100]]}

    async def _telemetry(self, mc, contact, args):
        found = await self._ask(mc, mc.commands.req_telemetry_sync(contact, min_timeout=WAIT))
        return {"telemetry": [{k: r.get(k) for k in ("channel", "type", "value")} for r in found]}

    async def _settings(self, mc, contact, args):
        found, silent = {}, 0
        for name in SETTINGS:
            reply = await self._say(mc, contact, f"get {name}")
            silent = silent + 1 if reply is None else 0
            if silent == 2:
                break  # do not keep calling into the void
            if reply and reply.startswith(">"):  # else its firmware does not know this one
                found[name] = reply[1:].strip()
        if not found:
            raise Problem("unconfirmed", NO_ANSWER)
        return {"settings": found, **({"problem": ("done", "Not everything was answered")} if silent else {})}

    async def _change(self, mc, contact, args):
        replies = {}
        for name, value in args["settings"].items():
            reply = await self._say(mc, contact, f"set {name} {value}")
            if reply is None:
                return {"replies": replies, "problem": ("unconfirmed", f"{NO_ANSWER} about {name}; it may have been changed. The ones after it were not sent")}
            replies[name] = reply
        wrong = [f"{name}: {reply}" for name, reply in replies.items() if not reply.upper().startswith("OK")]
        return {"replies": replies, **({"problem": ("failed", "; ".join(wrong)[:200])} if wrong else {})}

    async def _command(self, mc, contact, args):
        command = args["command"]
        if command.startswith(SILENT):
            await self._say(mc, contact, command, wait=False)
            raise Problem("sent", "It does not answer this one")
        reply = await self._say(mc, contact, command)
        if reply is None:
            raise Problem("unconfirmed", f"{NO_ANSWER}; it may still have done it")
        if reply.startswith("password now:"):
            reply = "OK"  # without repeating the new password
        return {"reply": reply}

    async def _ask(self, mc, request):
        await self._settle(mc)
        try:
            found = await asyncio.wait_for(request, 120)
        except TimeoutError:
            found = None
        await self._mark(mc)
        if found is None:
            raise Problem("unconfirmed", NO_ANSWER)
        return found

    async def _say(self, mc, contact, command, wait=True):
        """Send a command. The repeater puts the same mark in front of its answer. None: no answer."""
        self.number = (self.number + 1) % 256
        mark = f"{self.number:02x}|"
        answer = asyncio.get_running_loop().create_future()

        def heard(event):
            if event.payload["text"].startswith(mark) and not answer.done():
                answer.set_result(event.payload["text"][len(mark):].strip())

        subscription = mc.subscribe(EventType.CONTACT_MSG_RECV, heard, attribute_filters={"pubkey_prefix": contact["public_key"][:12], "txt_type": CLI_REPLY})
        try:
            self.stamp = max(await self._now(mc), self.stamp + 1)
            sent = await mc.commands.send_cmd(contact, mark + command, timestamp=self.stamp)
            if sent.type == EventType.ERROR:
                raise Problem("failed", "The radio could not send it")
            if not wait:
                return None
            return await asyncio.wait_for(answer, max(WAIT, sent.payload.get("suggested_timeout", 0) / 800))
        except TimeoutError:
            return None
        finally:
            subscription.unsubscribe()

    # Commands carry this computer's time, requests and logins the radio's. A repeater drops what is not
    # newer than the last it saw, whichever of the two it was.
    async def _now(self, mc):
        event = await mc.commands.get_time()
        return max(int(time.time()), 0 if event.type == EventType.ERROR else event.payload.get("time", 0))

    async def _mark(self, mc):
        self.stamp = max(self.stamp, await self._now(mc))

    async def _settle(self, mc):
        for _ in range(60):  # each quick command puts its time a second ahead
            if await self._now(mc) > self.stamp:
                break
            await asyncio.sleep(0.5)
