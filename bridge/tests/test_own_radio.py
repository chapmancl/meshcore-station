"""Reading and changing the radio's settings, with a stand-in radio behind the library's own commands."""
import asyncio

import pytest
from meshcore import EventType
from meshcore.commands import CommandHandler
from meshcore.events import Event

import own_radio


class Commands(CommandHandler):
    """The library's commands. What goes to the radio is kept, and answered as the firmware would."""
    def __init__(self, me, refuse=(), old=False):
        super().__init__()
        self.sent, self.refuse, self.old = [], refuse, old
        self.set_self_info_getter(lambda: me)

    async def send(self, data, expected=None, timeout=None, **kwargs):
        self.sent.append(data)
        code = data[0]
        if code in self.refuse or (self.old and code in (0x38, 0x3A, 0x3B)):
            return Event(EventType.ERROR, {"error_code": 1})
        answers = {0x16: (EventType.DEVICE_INFO, {"model": "X1", "ver": "v1", "repeat": True}), 0x3B: (EventType.AUTOADD_CONFIG, {"config": 0b00101})}
        if code == 0x38:
            return Event(EventType.STATS_CORE, {"battery_mv": 4100, "uptime_secs": 60}) if data[1] == 0 else Event(EventType.STATS_RADIO, {"noise_floor": -110, "last_rssi": -60, "last_snr": 9.5})
        return Event(*answers.get(code, (EventType.OK, {})))


class Radio:
    def __init__(self, **options):
        self.self_info = {"name": "BASE", "tx_power": 20, "max_tx_power": 22, "adv_lat": 0.0, "adv_lon": 0.0, "multi_acks": 1, "adv_loc_policy": 0,
                          "telemetry_mode_env": 1, "telemetry_mode_loc": 0, "telemetry_mode_base": 2, "manual_add_contacts": False,
                          "radio_freq": 910.525, "radio_bw": 62.5, "radio_sf": 7, "radio_cr": 5}
        self.commands = Commands(self.self_info, **options)


def change(radio, **args):
    radio.commands.sent.clear()
    return asyncio.run(own_radio.change(radio, args))


def test_reading():
    radio = Radio()
    found = asyncio.run(own_radio.read(radio))
    assert (found["tx_power"], found["battery_mv"], found["noise_floor"], found["share_position"]) == (20, 4100, -110, False)
    assert found["auto_add"] == ["people", "repeaters", "rooms", "sensors"] and "lat" not in found
    radio.self_info.update(manual_add_contacts=True, tx_power=251, adv_lat=1.5)
    found = asyncio.run(own_radio.read(radio))
    assert (found["auto_add"], found["tx_power"], found["lat"], found["lon"]) == (["repeaters"], -5, 1.5, 0.0)
    old = asyncio.run(own_radio.read(Radio(old=True)))
    assert "battery_mv" not in old and old["auto_add_choice"] is False


def test_what_the_radio_is_told():
    radio = Radio()
    assert change(radio, name="Hilltop", position=[45.5, -120.25], share_position=True, tx_power=10) == ("done", None)
    sent = radio.commands.sent
    assert sent[0] == b"\x08Hilltop" and sent[1][:9] == b"\x0e" + (45500000).to_bytes(4, "little") + (-120250000).to_bytes(4, "little", signed=True)
    assert sent[2] == bytes([0x26, 0, 0b010010, 1, 1])  # the other settings in that command stay as they were
    assert sent[3][:2] == b"\x0c\x0a"
    assert radio.self_info["name"] == "Hilltop" and asyncio.run(own_radio.read(radio))["lat"] == 45.5
    assert change(radio, position=None) == ("done", None) and "lat" not in asyncio.run(own_radio.read(radio))


@pytest.mark.parametrize("freq", [910.525, 869.618, 916.575, 433.65, 915.001, 902.127])
def test_the_frequency_is_exact_and_repeating_stays_on(freq):
    radio = Radio()
    assert change(radio, params=[freq, 62.5, 8, 6]) == ("done", None)
    sent = radio.commands.sent[-1]
    assert int.from_bytes(sent[1:5], "little") == round(freq * 1000) and int.from_bytes(sent[5:9], "little") == 62500
    assert sent[9:] == bytes([8, 6, 1]) and radio.self_info["radio_freq"] == freq


def test_adding_contacts():
    radio = Radio()
    assert change(radio, auto_add=["people", "sensors"]) == ("done", None)
    assert radio.commands.sent[1] == bytes([0x3A, 0b10011])  # the lowest bit, replacing old contacts, is kept
    assert radio.commands.sent[2][1] == 1
    assert change(radio, auto_add=list(own_radio.EVERYONE)) == ("done", None) and radio.commands.sent[-1][1] == 0
    old = Radio(old=True)
    assert "everyone or nobody" in change(old, auto_add=["people"])[1]
    assert change(old, auto_add=[]) == ("done", None) and old.self_info["manual_add_contacts"] is True


def test_a_refusal_says_what_was_changed_before_it():
    radio = Radio(refuse=(0x0C,))
    assert change(radio, name="Hilltop", tx_power=30) == ("failed", "The radio refused the transmit power. Changed before that: name")
    assert radio.self_info["tx_power"] == 20
