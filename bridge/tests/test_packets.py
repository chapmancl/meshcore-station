"""Made-up packets, decoded by the library and then described."""
import asyncio

from meshcore.meshcore_parser import MeshcorePacketParser

from packets import describe, who

NAMES = {"aa01": "BASE-1", "bb01": "Field mobile", "bb02": "Tracker", "c303": "Hilltop", "c505": None}


def decode(raw_hex):
    raw = bytes.fromhex(raw_hex)  # signal bytes, then the packet
    data = asyncio.run(MeshcorePacketParser().parsePacketPayload(raw[2:], {"raw_hex": raw_hex, "snr": 12, "rssi": -60}))
    return describe(data, NAMES)


def test_a_response_names_both_ends_as_far_as_one_byte_allows():
    sender, summary, fields = decode("31e70600aabb0123456789abcdef0123456789abcdef")
    assert sender is None
    assert fields["to"] == "aa (could be BASE-1)" and fields["from"] == "bb (could be Field mobile, Tracker)"
    assert summary.startswith("Response from bb") and summary.endswith("no repeaters")


def test_the_path_names_repeaters():
    _, summary, fields = decode("30c40145c101c202c303c404c505aabb0123456789abcdef0123456789abcdef")
    assert fields["type"] == "request" and fields["route"] == "flood"
    assert fields["path"] == ["c101", "c202", "c303 Hilltop", "c404", "c505"]
    assert summary.endswith("5 hops")


def test_an_advert_and_a_packet_cut_short():
    body = bytes(32) + bytes(4) + bytes(64) + bytes([0x82]) + "Hill \U0001f354".encode()
    sender, summary, fields = decode("0000" + "1100" + body.hex())
    assert sender == "Hill \U0001f354" and fields["node_kind"] == "repeater" and "latitude" not in fields
    assert summary == "Advert from Hill \U0001f354 (repeater), no repeaters"
    assert describe({"raw_hex": "00"}, {})[2]["type"] == "unknown"
    assert who("bb", {}) == "bb"
