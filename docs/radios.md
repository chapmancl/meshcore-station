# Radios

The bridge is the program that talks to a radio. It reads messages and sends yours.
While it runs, no other program (such as the MeshCore web app) can use that radio's USB port.

Your radio needs MeshCore **companion** firmware for USB, set to the same region preset as your other radios.

## Connect a radio

`bridge/config.toml` and `bridge/.env` were made by the setup command.

### Windows

1. Install [Python](https://www.python.org/downloads/) 3.11 or later, with "Add python.exe to PATH" ticked.
2. Find the port in Device Manager under "Ports (COM & LPT)", and set it in `bridge/config.toml`:
   `serial_port = "COM5"`.
3. Double-click `bridge/start-bridge.cmd`. Keep its window open; close it to stop the bridge.

### Mac, or Linux without Docker

1. Install Python 3.11 or later (on Debian and Ubuntu also `python3-venv`), and set `serial_port` in `bridge/config.toml`. It is often `/dev/cu.usbmodem...`
   on a Mac and `/dev/ttyACM0` on Linux.
2. Run `sh bridge/start-bridge.sh`. On Linux your user may first need `sudo usermod -aG dialout $USER`
   and a new login.

### Linux with Docker

This keeps running and starts again with the computer. In `.env`, set `COMPOSE_PROFILES=mongodb,radio`, `SERIAL_DEVICE` to the radio (its
`/dev/serial/by-id/...` path stays the same after a restart) and `SERIAL_GID` to what
`stat -c %g /dev/ttyACM0` prints. Then:

```
docker compose up -d --build
docker compose logs -f bridge
```

Docker on Windows and Mac can't reach USB ports, so use the scripts above there.

The radio's conversations appear on the Messages page within a minute.

## The radio is on another computer

1. On the server, set `MQTT_BIND` in `.env` to its LAN address, run `docker compose up -d`, and let port 1883
   through its firewall.
2. Copy the `bridge` folder to the other computer.
3. There, set `MQTT_HOST` in `bridge/.env` to the server's address, and `serial_port` in `config.toml`.
   `MQTT_PASSWORD` is already right; it is `BRIDGE_MQTT_PASSWORD` from the server's `.env`.
4. Start the bridge as above.

## Several radios

Each radio needs its own bridge and its own **name**: the `name` above `companion = true` in its `config.toml`.
Each has its own conversations, history and limits, and the page shows a button for each.

For a second radio on the same computer, copy `config.toml` to, say, `van.toml`, change the port and the name,
and run `start-bridge.cmd --config van.toml` (or `sh start-bridge.sh --config van.toml`).

- If two radios use the same name, the one already running keeps it, and the page says so. A replacement
  radio with the old name is accepted 25 minutes after the old one was last heard from.
- A radio that is gone stays listed as offline.

## Messages

- **Delivered** means the other radio confirmed it. Nobody confirms a channel message, so that ends at **Sent**.
  **Not confirmed** may still have arrived.
- A message the bridge has not taken within 90 seconds fails. It is never sent late.
- Each radio may send 6 messages a minute and 60 an hour (`RADIO_PER_MINUTE` and `RADIO_PER_HOUR` in `.env`),
  because everyone shares the airtime. A message holds 150 bytes, a little less on a channel.
- **Reply** under a message puts `@[Name] ` in front of yours, as the MeshCore apps do, and the page shows such messages as
  `↩ Name`. MeshCore passes on only the name, not which of that person's messages is meant. The name takes room in the message.
- Rooms with a password need a `[[bridge.rooms]]` block in `config.toml`.

## Announce your radio

Others can write to you once they have your radio's advert. On the **Radio** page, **Advert, 1 hop** reaches radios in
direct range, and **Advert, flood** the whole mesh, through every repeater. A flood is accepted once in 5 minutes, and
adverts count towards the limits above.

## Add a contact

On the **Radio** page, under **Add a contact**, either:

- **Pick** someone whose advert your radio heard in the last 7 days. This needs `log_topic` in `config.toml`.
- **Paste** a contact link from the MeshCore app, which starts with `meshcore://`. Name and kind come with it.
- **Paste** the 64 characters of a public key, and type a name and choose the kind.

Adding transmits nothing. The other radio usually needs yours in its contacts too before it can read your messages, so send
an advert. Names in adverts are chosen by their senders: when it matters who it is, compare the public key. A bridge older
than this feature has to be updated and restarted first. Removing a contact is only possible in the MeshCore app.

## Join and leave channels

The **Radio** page lists the radio's channels, with **Leave** beside each, and joins new ones:

- A name that starts with `#`, such as `#hiking`, needs nothing else. Anyone who knows the name can read and write there.
  Capitals count: `#Hiking` is another channel.
- `Public` needs no key either.
- Any other name needs the channel's key, 32 characters from 0-9 and a-f. For a new private channel press **Make a new
  key** and give the others the name and the key. Copy the key before you join: the page never shows it again.

Leaving removes the channel, and its key, from the radio. Old messages stay in the database. The key passes through the
database only until the bridge takes it, at most about a minute and a half while everything runs, and is never logged. On its
way there it is as readable on your network as the page itself, which has no encryption.

## Change the radio's settings

The **Radio** page also changes the radio's name, transmit power, position, which kinds of radio it adds to its contacts by
itself, and its frequency. It shows the battery, signal and firmware, and can restart the radio. An advert is what tells
others about a new name or position.

- **Frequency:** radios hear each other only when frequency, bandwidth, spreading factor and coding rate are all the same.
  The regions listed are the MeshCore community's suggestions; choose what is used, and allowed, where you are. A wrong
  choice can be changed back on the page, because the bridge does not reach the radio by radio.
- **Position:** whoever can open the page sees it. Others get it only with **Share the position in adverts** on.
  Empty both fields to forget it.
- **Restart:** the bridge connects again after about half a minute. What is sent to the radio meanwhile is missed.

## Manage repeaters

The **Repeaters** page logs in to a repeater over the air. It shows its status, neighbours and telemetry; with the admin
password it also changes settings, sends adverts, sets the clock, restarts it, changes its admin password and sends
commands as typed.

1. Optional: set `REPEATER_PASSWORD` in `.env`, 8 characters or more, and run `docker compose up -d`. The page then asks
   for it. Without it, whoever can open the page can use a repeater while anyone is logged in to it.
2. Restart the bridge if it is older than this feature.
3. Choose a repeater. The list holds the repeaters among the radio's contacts: one that is missing has to send an advert first.
4. Log in with the repeater's own password. The guest password only allows looking.

- **No answer to a login** means a wrong password or a repeater out of reach: repeaters do not answer wrong passwords.
- **A login ends** after 10 minutes without use, and with a page password the page locks after an hour. The repeater itself remembers your radio
  as an admin until you remove it with `setperm <your radio's public key> 0`.
- **Passwords** are never stored or logged here. They do travel unencrypted from your browser to this computer and on to
  the bridge, so use the page on a network you trust. Over the air they are encrypted.
- **Limits:** 12 requests a minute and 120 an hour for each radio, apart from messages. Reading the settings is about ten
  exchanges over the air but counts as one.
- **Left out**, because nobody could undo them over the air: erasing, switching off, and private keys.
- **Be careful** with frequency, transmit power and repeating. A wrong value can put the repeater out of your reach until
  someone connects to it by USB. To try a frequency, send `tempradio 910.525,62.5,7,5,10`: it goes back after 10 minutes.

## Be an observer

An observer passes on every packet its radio hears to an analyzer, such as a
[CoreScope](https://github.com/Kpa-clawbot/CoreScope) site for your region. There the packets of all observers
together show which way messages travel. The bridge can do this beside everything else; the rest of
meshcore-station isn't needed for it.

**What becomes public:** your radio's name, public key, model and region; when it is online; and every packet it
hears, with signal strength. Packets stay encrypted, but the analyzer can read those on channels whose key it knows,
such as Public, and adverts, which may hold the position of the radio that sent them. Your own messages show up when a
repeater's copy of them is heard. Nothing is shared from your database.

1. Ask whoever runs the analyzer for its **MQTT broker** (not the web page's address), port, region code and login.
2. In `bridge/config.toml`, fill in the `[[observer]]` block and set `enabled = true`.
3. For login by password, put `OBSERVER_PASSWORD=...` in `bridge/.env`.
4. Start the bridge again. It says `sharing packets with ...`, and your radio appears in the analyzer's list of
   observers.

| `login` | When |
| --- | --- |
| `password` | The owner gave you a user name and password |
| `token` | The analyzer knows you by your radio's key, as LetsMesh and MeshMapper do. The radio signs the login; its private key never leaves it. |
| `none` | The broker is open |

An example for a broker with tokens:

```
[[observer]]
enabled = true
server = "mqtt.example.org"
port = 443
transport = "websockets"
region = "XXX"
login = "token"
```

Keep `tls = true` unless the owner says otherwise, or your password travels unencrypted. A packet heard while the
analyzer can't be reached is not sent later. Packets your radio sends itself are not reported.
