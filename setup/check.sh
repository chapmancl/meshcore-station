#!/bin/sh
# Checks a fresh installation from end to end, without a radio. It stores a made-up message, so don't
# run it where a real radio already reports. Needs Docker and curl.
set -eu
cd "$(dirname "$0")/.."
value() { sed -n "s/^$1=//p" .env | tail -1; }
page="http://$(value WEB_BIND):$(value WEB_PORT)"
until_seen() {  # until_seen <path> <text>
  for _ in $(seq 30); do
    if curl -fsS "$page$1" 2>/dev/null | grep -q "$2"; then echo "ok  $1 shows $2"; return; fi
    sleep 1
  done
  echo "FAILED: $1 does not show $2" >&2; exit 1
}
publish() { docker compose exec -T mosquitto mosquitto_pub -q 1 -u "$1" -P "$2" -t "$3" -m "$4"; }

# What a bridge reports, then a message through the queue to the broker
bridge=$(value BRIDGE_MQTT_PASSWORD)
publish bridge "$bridge" meshcore/check/radio '{"name": "CHECK", "channels": ["Public"], "contacts": []}'
publish bridge "$bridge" meshcore/check/heard "{\"ts\": \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\", \"kind\": \"channel_message\", \"summary\": \"Public: heard it\", \"data\": {\"channel\": \"Public\", \"text\": \"heard it\"}}"
until_seen /api/v1/radio CHECK
until_seen "/api/v1/radio/messages?with=channel:Public" "heard it"
until_seen "/api/v1/log?q=heard" "heard it"
docker compose exec -T mosquitto mosquitto_sub -C 1 -W 20 -u bridge -P "$bridge" -t radio/check/send > /tmp/station-sent &
sleep 2
curl -fsS -X POST -H 'Content-Type: application/json' -H "Origin: $page" -d '{"to": "channel:Public", "text": "sent it"}' "$page/api/v1/radio/messages" > /dev/null
wait $!
grep -q "sent it" /tmp/station-sent && echo "ok  a message reaches the bridge's topic"
rm /tmp/station-sent
echo "All checks passed."
