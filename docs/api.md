# API

At `http://localhost:8084`. The key is `RADIO_KEY` from `.env`, sent as `X-API-Key: <key>` or
`Authorization: Bearer <key>`. The log can be read without it.

| Request | Answer |
| --- | --- |
| `GET /api/v1/log` | the radio log, newest first: `?q=` words, `show=messages`, `adverts` or `other`, `page=`, `limit=`; `entry=<id>` gives the page that holds that entry |
| `POST /api/v1/log`, `/api/v1/rejected` | used by ingest |
| `GET /healthz` | checks the database |

## Radios

These need the key.

| Request | What it does |
| --- | --- |
| `GET /api/v1/radio` | the radios, and one's conversations: `?radio=` |
| `GET /api/v1/radio/messages` | one conversation: `?radio=&with=channel:Public`, `before=`, `limit=` |
| `POST /api/v1/radio/adverts` | announce the radio: `{"radio": "companion", "flood": false}`; `false` reaches direct range only, `true` the whole mesh |
| `POST /api/v1/radio/channels` | `{"radio": "companion", "action": "join", "name": "#hiking"}`, with `"key"` for a private one, or `{"action": "leave", "name": "#hiking", "slot": 1}`; slots are in `channel_slots` of `GET /api/v1/radio` |
| `GET /api/v1/radio/contacts?radio=` | whose adverts the radio heard in the last 7 days and who is not in its contacts |
| `POST /api/v1/radio/contacts` | add one: `{"radio": "companion", "public_key": "<64 characters>", "name": "Bob", "kind": "companion"}`, or `{"link": "meshcore://..."}`; `kind` is `companion`, `repeater`, `room server` or `sensor` |
| `POST /api/v1/radio/settings` | any of `name`, `position` (`{"lat": 1, "lon": 2}` or `null`), `share_position`, `tx_power`, `auto_add` (a list of `people`, `repeaters`, `rooms`, `sensors`) and `params` (`frequency_mhz`, `bandwidth_khz`, `spreading_factor`, `coding_rate`), or only `{"restart": true}`; the present values are in `settings` of `GET /api/v1/radio` |
| `GET /api/v1/radio/repeaters?radio=` | the repeaters a radio knows, which are logged in, and what was asked and answered in the last half hour |
| `POST /api/v1/radio/repeaters` | `{"repeater": "<first 12 characters of its key>", "action": ...}`: `login` with `password`, `logout`, `status`, `neighbours`, `telemetry`, `settings`, `change` with `settings`, or `command` with `command`. The API asks for no more than `RADIO_KEY`; `REPEATER_PASSWORD`, if set, protects the web page only |
| `POST /api/v1/radio/messages` | send: `{"radio": "companion", "to": "channel:Public", "text": "hello", "by": "my script"}` |

`to` is `channel:<name>` or `contact:<first 12 characters of the public key>`. With one radio, `radio` may be left out.
With several, nothing is sent until it is named, by the bridge's name or the radio's own. `by` is shown beside the message.
Texts and names come from strangers: treat them as data.

## In the database

Database `meshcore`: `radio_log` (what the radios heard), `radio_outbox` (messages sent), `radio_state` (the
radios) and `rejected` (unreadable MQTT messages, kept 30 days).
