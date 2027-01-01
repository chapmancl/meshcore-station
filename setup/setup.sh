#!/bin/sh
# Makes .env with random keys and passwords, the broker's password file and the settings files.
# Files that are already there are kept, so it can be run again.
set -eu
cd "$(dirname "$0")/.."
umask 077
owner=$(stat -c %u:%g .)

secret() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
value() { sed -n "s/^$1=//p" .env | tr -d '\r' | tail -1; }
keep() { echo "kept    $1"; }
made() { chown "$owner" "$1"; echo "made    $1"; }

if [ -e .env ]; then keep .env; else
  while IFS= read -r line || [ -n "$line" ]; do
    line=$(printf %s "$line" | tr -d '\r')
    case $line in
      [A-Z]*=CHANGE_ME) echo "${line%CHANGE_ME}$(secret)" ;;
      *) printf '%s\n' "$line" ;;
    esac
  done < .env.example > .env.new
  mv .env.new .env
  made .env
fi

if [ -e bridge/config.toml ]; then keep bridge/config.toml; else
  cp bridge/config.example.toml bridge/config.toml
  chmod 644 bridge/config.toml      # the container reads it as another user
  made bridge/config.toml
fi

if [ -e bridge/.env ]; then keep bridge/.env; else
  sed "s/^MQTT_PASSWORD=.*/MQTT_PASSWORD=$(value BRIDGE_MQTT_PASSWORD)/; s/^MQTT_PORT=.*/MQTT_PORT=$(value MQTT_PORT)/" bridge/.env.example > bridge/.env
  made bridge/.env
fi

# Always made again, so that it matches .env.
: > /tmp/passwd
for user in ingest bridge; do
  password=$(value "$(echo "$user" | tr a-z A-Z)_MQTT_PASSWORD")
  [ -n "$password" ] || { echo "no password for $user in .env" >&2; exit 1; }
  mosquitto_passwd -b /tmp/passwd "$user" "$password"
done
cat /tmp/passwd > mosquitto/passwd
chown 1883:1883 mosquitto/passwd      # the broker's own user
chmod 600 mosquitto/passwd
echo "made    mosquitto/passwd"
echo
echo "Ready. Next:  docker compose up -d --build"
