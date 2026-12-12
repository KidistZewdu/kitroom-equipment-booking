# Kitroom

Kitroom is a full-stack equipment library for clubs and small teams. Members browse gear, check availability, reserve a time, and manage their bookings. Organizers add inventory and record pickups and returns.

## One-minute walkthrough

1. **Reserve the projector.** Alex checks availability, chooses a time, and confirms the reservation. **My bookings** shows the reserved slot and the option to cancel it before pickup.

   ![My bookings shows a confirmed reservation for the portable projector](docs/walkthrough/01-reservation.jpg)

2. **Record the pickup.** When the reservation begins, Jordan opens **Organizer desk** and marks the projector picked up. The booking shows who borrowed it and the option to record a return.

   ![Organizer desk shows the portable projector picked up by Alex Morgan](docs/walkthrough/02-pickup.jpg)

3. **Record the return.** Jordan marks the projector returned. Kitroom keeps the completed loan in the booking history.

   ![Organizer desk shows the projector booking marked returned](docs/walkthrough/03-return.jpg)

Run Kitroom locally to try the same flow. Request an overlapping slot to see the conflict message and the next available time.

The first startup seeds four sample items and creates the organizer specified by the environment. Keep the organizer password private. The bootstrap password is applied when the account is created. Use a new organizer account or a dedicated credential rotation procedure for changing it later.

## Run the full stack

Requirements are Node.js 24.6+ and Docker with Compose 2.23.1+.

Generate a local credentials file from the repository directory. The command preserves any existing `.env.compose` file.

```sh
node -e "const {randomBytes}=require('node:crypto');const {writeFileSync}=require('node:fs');const keys=['KITROOM_DB_ADMIN_PASSWORD','KITROOM_DB_PASSWORD','KITROOM_DB_REPLICATION_PASSWORD','KITROOM_REDIS_PASSWORD','ORGANIZER_PASSWORD'];const values=keys.map(key=>key+'='+randomBytes(32).toString('hex'));writeFileSync('.env.compose',['ORGANIZER_EMAIL=organizer@kitroom.local',...values].join('\n')+'\n',{flag:'wx'});"
docker compose --env-file .env.compose up --build --wait
```

Open [Kitroom](http://127.0.0.1:8081/). Retrieve your organizer credentials from `.env.compose`. PostgreSQL and Redis use private container networks. `docker compose --env-file .env.compose down` stops the stack and retains its named volumes.

For native development, run `npm ci` and put `DATABASE_URL`, `REDIS_URL`, `ORGANIZER_EMAIL`, and `ORGANIZER_PASSWORD` in a private `.env`. Use PostgreSQL 17 with permission for the database owner to create `btree_gist`, and a Redis-compatible service with separate counters for each project. Run `npm start` and open [the direct app](http://127.0.0.1:3100/). `TRUST_PROXY=true` is intended for an app reachable only through a trusted proxy that overwrites `X-Kitroom-Client-IP`. Use `COOKIE_SECURE=true` behind HTTPS.

## Architecture

- **Browser and API.** A responsive browser interface talks to a same-origin Node.js JSON API. The server enforces roles and reservation ownership, hashes passwords, and keeps session tokens in HttpOnly cookies. Visitors can see reserved times without borrower identities.
- **NGINX.** The edge proxy forwards requests, limits sign-in and registration bursts per client address, caps request bodies, and keeps the application and data services on private networks.
- **PostgreSQL primary.** Transactions and an exclusion constraint prevent overlapping active bookings even across application instances. Back-to-back slots can meet at the same minute. A separate unique index permits one physical checkout per item, including when the prior checkout is overdue.
- **PostgreSQL standby.** A separate volume holds a read-only, asynchronous streaming copy. The primary serves all application queries, keeping availability and booking confirmations current. A standby may lag, and promotion is a manual recovery operation. Use a separate backup and practice a restore before storing real inventory or member data.
- **Redis.** Expiring counters share login and registration limits across application instances. Login limits apply by client address and account. During a Redis interruption, those two operations return a retryable response. Existing sessions, catalog, and booking actions continue through PostgreSQL.
- **Operations.** The application exposes database readiness at `/api/health`. Compose separately checks the Redis connection and the standby's WAL stream. NGINX access logs record request method, outcome, and timing without query strings or credentials. The **Verify Kitroom** GitHub Actions workflow tests the container stack and removes its disposable databases afterward.

## Verify and operate

Run `npm test` with `KITROOM_TEST_DATABASE_URL` pointed at a disposable PostgreSQL database ending in `_test`. Set `KITROOM_TEST_REPLICA_URL` to the same database on the read-only standby, and `KITROOM_TEST_REDIS_URL` to an isolated Redis test database. The tests exercise role policies, simultaneous booking requests, cancellations, overdue pickups, shared Redis limits, and replay of a write on the standby.

Use `docker compose --env-file .env.compose ps` to inspect service health and `docker compose --env-file .env.compose logs app db db-replica redis nginx` to investigate a failure. For a replication outage, check the primary's `pg_stat_replication` and the standby's `pg_stat_wal_receiver`. If a disconnected standby runs past retained WAL, take a new base backup. PostgreSQL role passwords are established when the database volume is initialized and are rotated inside PostgreSQL when reusing that volume.

See the [product plan and acceptance checks](PRODUCT.md) for the pilot workflow and success criteria.
