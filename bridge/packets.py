"""Turn a packet decoded by the meshcore library into fields a person can read. No I/O here.

Only the sender and receiver can read what is inside most packets. What everyone can see is the
kind of packet, the route it took and, in some kinds, one byte of each end's public key.
"""
KINDS = {1: "companion", 2: "repeater", 3: "room server", 4: "sensor"}
TYPES = {
    "REQ": "request", "RESPONSE": "response", "TEXT_MSG": "direct message", "ACK": "acknowledgement",
    "ADVERT": "advert", "GRP_TXT": "channel message", "GRP_DATA": "channel data",
    "ANON_REQ": "login or anonymous request", "PATH": "returned path", "TRACE": "trace",
    "MULTIPART": "multipart", "CONTROL": "control",
}
ADDRESSED = ("REQ", "RESPONSE", "TEXT_MSG", "PATH")  # start with one byte each of receiver and sender


def who(prefix, names):
    """A key prefix with the known radio it belongs to. One byte often fits several."""
    found = sorted({name for key, name in names.items() if name and key.startswith(prefix)})
    if not found:
        return prefix
    if len(found) == 1 and len(prefix) >= 4:
        return f"{prefix} {found[0]}"
    more = f" and {len(found) - 3} more" if len(found) > 3 else ""
    return f"{prefix} (could be {', '.join(found[:3])}{more})"


def describe(data, names):
    """(sender's name or None, summary, fields). names maps public keys to radio names."""
    code = data.get("payload_typename")
    kind = TYPES.get(code, "unknown")
    size = 2 * (data.get("path_hash_size") or 1)
    path = data.get("path") or ""
    hops = [path[i:i + size] for i in range(0, len(path), size)]
    out = {
        "type": kind,
        "route": "flood" if "FLOOD" in (data.get("route_typename") or "") else "direct",
        "hops": len(hops),
        "path": [who(h, names) for h in hops],
        "snr_db": data.get("snr"),
        "rssi_dbm": data.get("rssi"),
    }
    body = data.get("pkt_payload") or b""
    sender, summary = None, kind.capitalize()
    if code == "ADVERT" and data.get("adv_key"):
        sender = data.get("adv_name")
        node_kind = KINDS.get(data.get("adv_type"), "unknown kind")
        out.update(name=sender, node_kind=node_kind, public_key=data["adv_key"], advert_time=data.get("adv_timestamp"),
                   latitude=data.get("adv_lat"), longitude=data.get("adv_lon"))
        summary += f" from {sender or data['adv_key'][:12]} ({node_kind})"
    elif code == "ANON_REQ" and len(body) >= 33:
        key = body[1:33].hex()
        sender = names.get(key)
        out.update({"to": who(body[:1].hex(), names), "public_key": key})
        summary += f" from {sender or key[:12]} to {out['to']}"
    elif code in ADDRESSED and len(body) >= 2:
        out.update({"to": who(body[:1].hex(), names), "from": who(body[1:2].hex(), names)})
        summary += f" from {out['from']} to {out['to']}"
    elif code in ("GRP_TXT", "GRP_DATA"):
        out.update(channel=data.get("chan_name") or f"unknown ({data.get('chan_hash') or body[:1].hex()})", text=data.get("message"))
        summary += f" on {out['channel']}"
        if out["text"]:
            summary += f": {out['text']}"
    summary += f", {len(hops)} hop{'' if len(hops) == 1 else 's'}" if hops else ", no repeaters"
    out["raw_hex"] = data.get("raw_hex")
    return sender, summary, {k: v for k, v in out.items() if v is not None}
