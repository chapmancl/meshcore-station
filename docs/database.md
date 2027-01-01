# Database

The bundled database is MongoDB, version 9.0 unless you choose another. It is not reachable from outside Docker.

## Raspberry Pi 4 and old PCs

MongoDB 5 and later need a processor with ARMv8.2 (Raspberry Pi 5 has it, Pi 4 does not) or, on a PC, with AVX.
Without it the `mongo` container keeps restarting. Version 4.4.18 runs there. In `.env`, **before the first start**:

```
MONGO_IMAGE=mongo:4.4.18
```

- Version 4.4 **gets no more updates**, security fixes included. Here only the API can reach it, but use a newer
  one where you can.
- Don't take a later 4.4: from 4.4.19 on, the images need ARMv8.2 too.
- A Raspberry Pi needs a 64-bit system.

## Change the version later

One version can't open the files of a much older or newer one. Make a backup, remove the old data, start the new
version, and restore.

```
docker compose exec mongo sh -c 'mongodump -u root -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --db meshcore --archive=/tmp/backup'
docker compose cp mongo:/tmp/backup ./station-backup
```

Look that `station-backup` is there and not empty. **The next command deletes all stored messages and the log:**

```
docker compose down
docker volume rm meshcore-station_mongo-data
```

Set `MONGO_IMAGE`, run `docker compose up -d`, then:

```
docker compose cp ./station-backup mongo:/tmp/backup
docker compose exec mongo sh -c 'mongorestore -u root -p "$MONGO_INITDB_ROOT_PASSWORD" --authenticationDatabase admin --archive=/tmp/backup'
```

The first two commands are also how to make a backup.

## Your own MongoDB

Version 4.4 or later. Make a login that can only use one database, in `mongosh` as an admin:

```
use meshcore
db.createUser({user: "station", pwd: passwordPrompt(), roles: [{role: "readWrite", db: "meshcore"}]})
```

In `.env`, before the first start, set these (`COMPOSE_PROFILES=radio` if the bridge runs in Docker). In the password, write characters such as `@` or `/` percent-encoded.

```
COMPOSE_PROFILES=
MONGO_URI=mongodb://station:PASSWORD@host.docker.internal:27017/meshcore?authSource=meshcore&directConnection=true
```

`host.docker.internal` is this computer; MongoDB must then listen on more than `127.0.0.1`. Use an address for another
one. For another database name, set `MONGO_DB` too.

`directConnection=true` is needed when your MongoDB is a replica set of one server: without it, the API follows the
server's own name for itself, which a container often cannot reach.
