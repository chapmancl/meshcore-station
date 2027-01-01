"""The radio's own settings: reading them for the page, and changing them. Nothing here is transmitted."""
from meshcore import EventType

EVERYONE = {"people": 2, "repeaters": 4, "rooms": 8, "sensors": 16}  # the radio's bits for adding contacts by itself
KIND_BITS = sum(EVERYONE.values())


async def ask(mc, command):
    """The answer, or {} from a radio whose firmware does not know the question."""
    event = await getattr(mc.commands, command)()
    return {} if event.type == EventType.ERROR else event.payload


async def read(mc):
    me = mc.self_info
    board, core, air = await ask(mc, "send_device_query"), await ask(mc, "get_stats_core"), await ask(mc, "get_stats_radio")
    auto = await ask(mc, "get_autoadd_config")
    power = me.get("tx_power")
    found = {
        "tx_power": power - 256 if power is not None and power > 127 else power,  # the library reads it without its sign
        "max_tx_power": me.get("max_tx_power"),
        "frequency_mhz": me.get("radio_freq"), "bandwidth_khz": me.get("radio_bw"),
        "spreading_factor": me.get("radio_sf"), "coding_rate": me.get("radio_cr"),
        "share_position": me["adv_loc_policy"] != 0 if "adv_loc_policy" in me else None,
        "model": board.get("model"), "firmware": board.get("ver"), "repeat": board.get("repeat"),
        "battery_mv": core.get("battery_mv"), "uptime_secs": core.get("uptime_secs"),
        "noise_floor": air.get("noise_floor"), "last_rssi": air.get("last_rssi"), "last_snr": air.get("last_snr"),
    }
    if me.get("adv_lat") or me.get("adv_lon"):
        found.update(lat=me["adv_lat"], lon=me["adv_lon"])
    if "manual_add_contacts" in me:
        bits = auto.get("config", 0) if me["manual_add_contacts"] else KIND_BITS
        found["auto_add"] = [kind for kind, bit in EVERYONE.items() if bits & bit]
        found["auto_add_choice"] = "config" in auto  # older firmware: everyone or nobody
    return {key: value for key, value in found.items() if value is not None}


async def change(mc, args):
    """Change what args names, one after another. (status, detail)"""
    commands, me, done = mc.commands, mc.self_info, []

    async def step(label, command, **now):
        event = await command
        if event.type == EventType.ERROR:
            raise Refused(label)
        me.update(now)  # the library keeps what it read when it connected
        done.append(label)

    try:
        if "name" in args:
            await step("name", commands.set_name(args["name"]), name=args["name"])
        if "position" in args:
            lat, lon = args["position"] or (0, 0)
            await step("position", commands.set_coords(lat, lon), adv_lat=lat, adv_lon=lon)
        if "share_position" in args and bool(me.get("adv_loc_policy")) != args["share_position"]:
            await step("sharing the position", commands.set_advert_loc_policy(int(args["share_position"])))
        if "tx_power" in args:
            await step("transmit power", commands.set_tx_power(args["tx_power"]), tx_power=args["tx_power"])
        if "auto_add" in args:
            bits = sum(EVERYONE[kind] for kind in set(args["auto_add"]))
            if bits != KIND_BITS:
                event = await commands.get_autoadd_config()
                if event.type != EventType.ERROR:
                    await step("contacts to add", commands.set_autoadd_config(event.payload["config"] & ~KIND_BITS | bits))
                elif bits:
                    raise Refused("contacts to add: its firmware can only add everyone or nobody")
            await step("contacts to add", commands.set_manual_add_contacts(bits != KIND_BITS))
        if "params" in args:
            freq, bw, sf, cr = args["params"]
            # The radio takes whole kHz and Hz, and the library rounds down: half a step more lands on the right one.
            exact = (round(freq * 1000) + 0.5) / 1000, (round(bw * 1000) + 0.5) / 1000
            # Without this the radio would stop repeating for others, if it does.
            repeat = (await ask(mc, "send_device_query")).get("repeat")
            await step("frequency", commands.set_radio(*exact, sf, cr, repeat), radio_freq=freq, radio_bw=bw, radio_sf=sf, radio_cr=cr)
    except Refused as e:
        kept = f". Changed before that: {', '.join(dict.fromkeys(done))}" if done else ""
        return "failed", f"The radio refused the {e}{kept}"
    return "done", None


class Refused(Exception):
    pass
