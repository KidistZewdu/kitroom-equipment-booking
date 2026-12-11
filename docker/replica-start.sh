#!/bin/sh
set -eu
umask 077

volume=/var/lib/postgresql/data
backup_dir="$volume/.bootstrap"
passfile=/var/lib/postgresql/.kitroom-replication.pgpass

install -d -m 700 -o postgres -g postgres "$volume"
printf 'db:5432:replication:kitroom_replicator:%s\n' "$KITROOM_DB_REPLICATION_PASSWORD" > "$passfile"
chown postgres:postgres "$passfile"
chmod 600 "$passfile"

if [ ! -f "$PGDATA/PG_VERSION" ]; then
    # A failed copy can be retried without discarding initialized standby data.
    if [ -e "$PGDATA" ]; then
        echo 'The replica data directory exists but does not contain a PostgreSQL cluster.' >&2
        exit 1
    fi
    rm -rf -- "$backup_dir"
    gosu postgres pg_basebackup \
        --dbname="host=db port=5432 user=kitroom_replicator application_name=kitroom_replica passfile=$passfile connect_timeout=5" \
        --pgdata="$backup_dir" --no-password --write-recovery-conf --checkpoint=fast --wal-method=stream
    mv -- "$backup_dir" "$PGDATA"
fi

if [ ! -f "$PGDATA/standby.signal" ]; then
    echo 'Refusing to start the replica data directory without standby mode.' >&2
    exit 1
fi

exec gosu postgres postgres -D "$PGDATA" -c hba_file=/etc/kitroom-pg_hba.conf -c hot_standby=on
