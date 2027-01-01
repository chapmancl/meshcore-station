# Troubleshooting

`docker compose ps` shows what runs, `docker compose logs <name> --tail 30` why something does not.

| What you see | What to do |
| --- | --- |
| `run the setup command in README.md first` | `.env` is missing: do step 2 of the setup. |
| `port is already allocated` | Another program uses it. Change `WEB_PORT`, `API_PORT` or `MQTT_PORT` in `.env`; for the last also `MQTT_PORT` in `bridge/.env`. |
| `mongo` keeps restarting | Often a processor without AVX or ARMv8.2, or a changed `MONGO_IMAGE`: see [Database](database.md). |
| The page says the API can't be reached | Look at the logs of `api` and `mongo`. |
| The bridge says `not authorised` | `MQTT_PASSWORD` in `bridge/.env` differs from `BRIDGE_MQTT_PASSWORD` in `.env`. After changing a broker password, run the setup command again and `docker compose restart mosquitto`. |
| The bridge can't open the port | Close other programs that use the radio, and check `serial_port`. On Linux see `SERIAL_GID`. |
| Messages can't be sent | The bridge must run, with `send = true` in its `config.toml`. |
| `refused the connection` from an analyzer | Its login is wrong or not accepted: check `[[observer]]` in `bridge/config.toml` with its owner. |
| Another device can't open the page | Set `WEB_BIND` to this computer's LAN address, run `docker compose up -d`, and check its firewall. |

## Update

Get the new files, then `docker compose up -d --build`. Your settings, keys and data stay. Restart bridges that run
outside Docker, and copy the `bridge` folder again to other computers, keeping their `.env` and `config.toml`.

## Remove everything

`docker compose down` stops it and keeps the data. Adding `-v` **deletes all messages and the log**.
