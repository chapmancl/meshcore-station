# meshcore-station

A home for your [MeshCore](https://meshcore.co.uk) radios, on your own computer:

- **Messages:** read and send on channels, to people and to rooms, through one or more radios.
- **Radio:** announce your radio, to those nearby or the whole mesh, join or leave channels, and change its settings.
- **Repeaters:** log in to a repeater over the air, look at its status and neighbours, and change its settings.
- **Log:** everything your radio hears, decoded as far as possible and searchable.
- **Observer** (optional): share what your radio hears with a CoreScope or other MeshCore analyzer.

It is not part of the MeshCore project; it uses their
[Python library](https://github.com/meshcore-dev/meshcore_py).

| Chat | Repeater control |
| --- | --- |
| ![Chat](docs/images/chat-channel.png) | ![Repeater](docs/images/repeater-status.png) |

*Made-up names and messages.*

```
MeshCore nodes ~~radio~~ companion --USB--> bridge <--> Mosquitto <--> ingest <--> API <--> MongoDB
                                                                                    ^
                                                                                    +---- web page
```

## What you need

- A computer with [Docker](https://docs.docker.com/get-docker/) (Compose 2.20 or later): Windows, Mac or Linux.
- For radio: a MeshCore device with **companion** firmware for USB. You can start without one.

**Raspberry Pi 4, or an old PC without AVX:** current MongoDB does not run there. See
[Database](docs/database.md) *before* the first start.

## Set up

1. Get the files and open a terminal in the folder.

2. Make the keys, passwords and settings files:

   ```
   docker compose -f setup/compose.yml run --rm setup
   ```

3. Start it. The first time takes a few minutes:

   ```
   docker compose up -d --build
   ```

4. Open <http://localhost:8083>. It stays empty until a radio reports.

5. Connect a radio: [Radios](docs/radios.md).

### Use the published images

Instead of building, step 3 can fetch the ready-made images of a [release](https://github.com/chapmancl/meshcore-station/releases)
(Intel/AMD and 64-bit ARM). You still need the files from the repository.

```
docker compose -f docker-compose.yml -f compose.release.yml pull
docker compose -f docker-compose.yml -f compose.release.yml up -d --no-build
```

Use both `-f` options in later `docker compose` commands too.

## Before you open it to other devices

Everything listens on this computer only until you change `WEB_BIND`, `API_BIND` or `MQTT_BIND` in `.env`.

- **There is no login.** Whoever can open the page can read all messages and **send on your radio**, under
  your radio's name. Use it on a network you trust, and never put it on the internet as it is.
- Nothing is encrypted between your devices and this computer: no HTTPS, and no TLS for MQTT.
- The log keeps **other people's** messages, names and positions as your radio hears them, and is never
  cleared by itself. To log nothing, remove `log_topic` in `bridge/config.toml`; answers to your messages
  then don't show either.
- **Repeaters** can be managed by whoever opens the page once someone is logged in to them. `REPEATER_PASSWORD` in
  `.env` puts a password in front of that page.

## More

| | |
| --- | --- |
| [Guide](docs/guide.md) | How to chat and control repeaters, with pictures |
| [For agents](AGENTS.md) | Using it from a script or AI agent, and working on the code |
| [Radios](docs/radios.md) | Connect one or more radios, rooms, manage repeaters, be an observer |
| [API](docs/api.md) | Read and send from your own programs |
| [Database](docs/database.md) | Raspberry Pi 4, your own MongoDB, backup |
| [Troubleshooting](docs/troubleshooting.md) | When something does not work, updates |

## The folders

| Folder | What it is |
| --- | --- |
| `setup/` | The command that makes keys, passwords and settings files |
| `web/` | The page |
| `api/` | The only part that talks to the database |
| `ingest/` | Carries messages between the broker and the API |
| `bridge/` | Talks to a radio. The only folder another computer with a radio needs. |
| `mosquitto/`, `mongo/` | Settings of the broker and the bundled database |

## Features and bugs

Use [GitHub issues](https://github.com/chapmancl/meshcore-station/issues) for both: what you would like it to do,
and what does not work. For a bug, say what you did, what you expected and what happened, on which system, with
which radio and firmware, and add the lines `docker compose logs <name> --tail 30` shows. Issues are public: take out
passwords, keys, positions, and other people's names and messages first.

## Tests

```
cd api && npm ci && node --test          # MONGO_TEST_URI=mongodb://... adds the database tests
cd web && node --test
pip install -r requirements-dev.txt && python -m pytest
```

GitHub runs these, and a clean install on both supported database versions, on every change.

## Built with

| | License |
| --- | --- |
| [Eclipse Mosquitto](https://mosquitto.org), the MQTT broker | EPL 2.0 or EDL 1.0 |
| [MongoDB](https://www.mongodb.com), the database | SSPL |
| [MongoDB Node.js driver](https://github.com/mongodb/node-mongodb-native) | Apache 2.0 |
| [meshcore_py](https://github.com/meshcore-dev/meshcore_py), talks to the radio | MIT |
| [Eclipse Paho](https://github.com/eclipse-paho/paho.mqtt.python), the MQTT library | EPL 2.0 or EDL 1.0 |
| [Node.js](https://nodejs.org) and [Python](https://www.python.org) | MIT, PSF |

## License

[MIT](LICENSE), for what is in this folder. MongoDB, Mosquitto, Node.js, Python and the npm and Python packages are not part of it. They are downloaded
during the setup, or contained in the published images, each under its own license.

## Clearing a saved path

A conversation with a person or room shows the saved route and has a **Clear path** button (API `POST /api/v1/radio/path {radio, to}`). The next message then floods. Nothing is transmitted and nothing is sent again. Needs a bridge restarted with this code.
