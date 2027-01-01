#!/bin/bash
# Runs once, when the bundled MongoDB starts with an empty data folder: a login for the API that can
# only use its own database. mongosh is the shell of MongoDB 5 and later, mongo that of 4.4.
shell=$(command -v mongosh || command -v mongo)
"$shell" --quiet -u "$MONGO_INITDB_ROOT_USERNAME" -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin meshcore <<EOF
db.createUser({user: "station", pwd: "$STATION_PASSWORD", roles: [{role: "readWrite", db: "meshcore"}]})
EOF
