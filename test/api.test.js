import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import pg from 'pg';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { openStore } from '../src/store.js';

const { Pool } = pg;
const minute = 60_000;
const iso = (time) => new Date(time).toISOString();

async function request(origin, path, { body, cookie, headers } = {}) {
  const isPost = body !== undefined;
  const response = await fetch(new URL(path, origin), {
    method: isPost ? 'POST' : 'GET',
    headers: {
      ...(isPost ? { 'Content-Type': 'application/json', Origin: origin } : {}),
      ...(cookie ? { Cookie: cookie } : {}),
      ...headers,
    },
    body: isPost ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const setCookie = response.headers.get('set-cookie');
  return {
    status: response.status,
    body: await response.json(),
    cookie: setCookie?.split(';', 1)[0],
    setCookie,
  };
}

function expectError(response, status, code) {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code);
}

async function startApp(connectionString, instances) {
  const store = await openStore({ connectionString });
  const server = createApp({ store });
  instances.push({ store, server });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  return { store, origin: `http://127.0.0.1:${server.address().port}` };
}

function stopApp(server) {
  if (!server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

test('Kitroom HTTP API with PostgreSQL', { timeout: 40_000 }, async (t) => {
  const connectionString = process.env.KITROOM_TEST_DATABASE_URL;
  assert.ok(connectionString, 'Set KITROOM_TEST_DATABASE_URL to a dedicated PostgreSQL database ending in _test.');
  const database = new Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  const run = randomUUID();
  const emails = ['organizer', 'member-a', 'member-b'].map((role) => `${role}-${run}@example.test`);
  const itemNames = ['Camera', 'Projector', 'Unauthorized item'].map((item) => `${item} ${run}`);
  const instances = [];
  let schemaReady = false;
  t.after(async () => {
    try {
      await Promise.all(instances.map(({ server }) => stopApp(server)));
      if (schemaReady) {
        await database.query('DELETE FROM bookings WHERE equipment_id IN (SELECT id FROM equipment WHERE name = ANY($1))', [itemNames]);
        await database.query('DELETE FROM equipment WHERE name = ANY($1)', [itemNames]);
        await database.query('DELETE FROM users WHERE email = ANY($1)', [emails]);
      }
    } finally {
      await Promise.all([...instances.map(({ store }) => store.close()), database.end()]);
    }
  });

  const { rows: [{ name: databaseName }] } = await database.query('SELECT current_database() AS name');
  assert.match(databaseName, /_test$/, 'Use a dedicated PostgreSQL test database with a name ending in _test.');
  if (process.env.DATABASE_URL) {
    const applicationDatabase = decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1));
    assert.notEqual(databaseName, applicationDatabase, 'Give the application and test databases different names.');
  }

  const started = await Promise.allSettled([startApp(connectionString, instances), startApp(connectionString, instances)]);
  for (const result of started) {
    if (result.status === 'rejected') throw result.reason;
  }
  schemaReady = true;
  const [{ value: first }, { value: second }] = started;
  const password = `Fixture password ${run}`;
  await first.store.ensureOrganizer({ name: 'Organizer', email: emails[0], passwordHash: await hashPassword(password) });
  const organizer = await request(first.origin, '/api/auth/login', { body: { email: emails[0], password } });
  assert.equal(organizer.status, 200, JSON.stringify(organizer.body));
  assert.equal(organizer.body.user.role, 'organizer');

  const members = await Promise.all(emails.slice(1).map((email, index) => request(first.origin, '/api/auth/register', {
    body: { email, password, name: `Member ${index + 1}`, role: 'organizer' },
  })));
  for (const member of members) {
    assert.equal(member.status, 201, JSON.stringify(member.body));
    assert.deepEqual(Object.keys(member.body.user).sort(), ['email', 'id', 'name', 'role']);
    assert.equal(member.body.user.role, 'member');
  }

  const itemResults = await Promise.all(itemNames.slice(0, 2).map((name) => request(first.origin, '/api/equipment', {
    cookie: organizer.cookie,
    body: { name, category: 'Test equipment', description: 'Integration fixture' },
  })));
  for (const result of itemResults) assert.equal(result.status, 201, JSON.stringify(result.body));
  const [camera, projector] = itemResults.map(({ body }) => body.equipment);

  await t.test('authenticates across instances and protects roles and request origin', async () => {
    const health = await request(first.origin, '/api/health');
    assert.deepEqual(health.body, { status: 'ok' });
    assert.match(members[0].setCookie, /; HttpOnly(?:;|$)/);
    assert.match(members[0].setCookie, /; SameSite=Strict(?:;|$)/);
    const session = await request(second.origin, '/api/session', { cookie: members[0].cookie });
    assert.deepEqual(session.body.user, members[0].body.user);
    expectError(await request(second.origin, '/api/bookings'), 401, 'SIGN_IN_REQUIRED');
    expectError(await request(second.origin, '/api/equipment', {
      cookie: members[0].cookie,
      body: { name: itemNames[2], category: 'Test equipment' },
    }), 403, 'FORBIDDEN');
    expectError(await request(second.origin, '/api/bookings', {
      cookie: organizer.cookie, body: {},
    }), 403, 'FORBIDDEN');
    expectError(await request(second.origin, '/api/auth/register', {
      body: { email: emails[1].toUpperCase(), name: 'Duplicate', password },
    }), 409, 'EMAIL_IN_USE');

    const wrongPassword = await request(first.origin, '/api/auth/login', {
      body: { email: emails[1], password: 'An incorrect password' },
    });
    const unknownUser = await request(first.origin, '/api/auth/login', {
      body: { email: `unknown-${run}@example.test`, password },
    });
    expectError(wrongPassword, 401, 'INVALID_CREDENTIALS');
    assert.equal(unknownUser.status, wrongPassword.status);
    assert.deepEqual(unknownUser.body, wrongPassword.body);

    const freshLogin = await request(first.origin, '/api/auth/login', { body: { email: emails[1], password } });
    assert.equal(freshLogin.status, 200, JSON.stringify(freshLogin.body));
    expectError(await request(second.origin, '/api/auth/logout', {
      cookie: freshLogin.cookie, body: {}, headers: { Origin: 'https://other.example.test' },
    }), 403, 'FORBIDDEN_ORIGIN');
    assert.deepEqual((await request(second.origin, '/api/session', { cookie: freshLogin.cookie })).body.user, members[0].body.user);
    const signedOut = await request(second.origin, '/api/auth/logout', { cookie: freshLogin.cookie, body: {} });
    assert.equal(signedOut.status, 200);
    assert.match(signedOut.setCookie, /; Max-Age=0(?:;|$)/);
    assert.deepEqual((await request(first.origin, '/api/session', { cookie: freshLogin.cookie })).body, { user: null });
  });

  await t.test('allows only one concurrent reservation and keeps adjacent bookings and member privacy', async () => {
    const { rows: [{ now }] } = await database.query('SELECT clock_timestamp() AS now');
    const startAt = iso(now.getTime() + 60 * minute);
    const endAt = iso(Date.parse(startAt) + 60 * minute);
    const nextAvailableEndAt = iso(Date.parse(endAt) + 60 * minute);
    const selection = { equipmentId: camera.id, startAt, endAt };
    expectError(await request(first.origin, '/api/bookings', {
      cookie: members[0].cookie,
      body: { ...selection, startAt: iso(now.getTime() - minute) },
    }), 400, 'START_IN_PAST');

    const attempts = await Promise.all(Array.from({ length: 12 }, async (_, index) => {
      const app = index % 2 ? first : second;
      const member = members[index % 2];
      const result = await request(app.origin, '/api/bookings', { cookie: member.cookie, body: selection });
      return { member, result };
    }));
    const accepted = attempts.filter(({ result }) => result.status === 201);
    assert.equal(accepted.length, 1, JSON.stringify(attempts.map(({ result }) => result.body)));
    const { member: owner, result: { body: { booking } } } = accepted[0];
    const other = members.find((member) => member !== owner);
    assert.equal(booking.status, 'reserved');
    for (const { result } of attempts.filter(({ result }) => result.status !== 201)) {
      expectError(result, 409, 'BOOKING_CONFLICT');
      assert.deepEqual(result.body.error.details, { nextAvailableAt: endAt, nextAvailableEndAt });
    }

    const adjacent = await request(second.origin, '/api/bookings', {
      cookie: other.cookie,
      body: { equipmentId: camera.id, startAt: endAt, endAt: nextAvailableEndAt },
    });
    assert.equal(adjacent.status, 201, JSON.stringify(adjacent.body));
    const nextGap = await request(first.origin, '/api/bookings', { cookie: owner.cookie, body: selection });
    expectError(nextGap, 409, 'BOOKING_CONFLICT');
    assert.deepEqual(nextGap.body.error.details, {
      nextAvailableAt: nextAvailableEndAt,
      nextAvailableEndAt: iso(Date.parse(nextAvailableEndAt) + 60 * minute),
    });
    const available = await request(first.origin, `/api/equipment/${camera.id}/availability?from=${startAt}&to=${nextAvailableEndAt}`);
    assert.equal(available.status, 200);
    assert.deepEqual(available.body.bookings, [{ startAt, endAt }, { startAt: endAt, endAt: nextAvailableEndAt }]);

    const personal = await request(first.origin, '/api/bookings', { cookie: other.cookie });
    assert.deepEqual(personal.body.bookings.map(({ id }) => id), [adjacent.body.booking.id]);
    const all = await request(second.origin, '/api/bookings', { cookie: organizer.cookie });
    const cameraBookings = all.body.bookings.filter(({ equipmentId }) => equipmentId === camera.id);
    assert.deepEqual(cameraBookings.map(({ id }) => id), [adjacent.body.booking.id, booking.id]);
    expectError(await request(first.origin, `/api/bookings/${booking.id}/cancel`, { cookie: other.cookie, body: {} }),
      404, 'BOOKING_NOT_FOUND');
    expectError(await request(first.origin, `/api/bookings/${booking.id}/pickup`, { cookie: owner.cookie, body: {} }),
      403, 'FORBIDDEN');
    expectError(await request(second.origin, `/api/bookings/${booking.id}/pickup`, { cookie: organizer.cookie, body: {} }),
      409, 'PICKUP_OUTSIDE_WINDOW');

    const cancelled = await request(second.origin, `/api/bookings/${booking.id}/cancel`, { cookie: owner.cookie, body: {} });
    assert.equal(cancelled.body.booking.status, 'cancelled');
    const rebooked = await request(first.origin, '/api/bookings', { cookie: other.cookie, body: selection });
    assert.equal(rebooked.status, 201, JSON.stringify(rebooked.body));
  });

  await t.test('an overdue checkout blocks the next pickup until return', async () => {
    const expiredId = randomUUID();
    const lateId = randomUUID();
    const currentId = randomUUID();
    // Backdate fixture reservations with the database clock so this test never waits for a window to open.
    await database.query(`
      INSERT INTO bookings (id, equipment_id, user_id, start_at, end_at, status)
      VALUES
        ($1, $4, $5, statement_timestamp() - interval '30 minutes', statement_timestamp() - interval '20 minutes', 'reserved'),
        ($2, $4, $5, statement_timestamp() - interval '15 minutes', statement_timestamp() - interval '10 minutes', 'checked_out'),
        ($3, $4, $6, statement_timestamp() - interval '1 minute', statement_timestamp() + interval '10 minutes', 'reserved')
    `, [expiredId, lateId, currentId, projector.id, members[0].body.user.id, members[1].body.user.id]);

    const organizerAction = (app, id, action) => request(app.origin, `/api/bookings/${id}/${action}`, {
      cookie: organizer.cookie, body: {},
    });
    expectError(await organizerAction(first, expiredId, 'pickup'), 409, 'PICKUP_OUTSIDE_WINDOW');
    expectError(await organizerAction(first, currentId, 'pickup'), 409, 'ITEM_ALREADY_OUT');
    expectError(await organizerAction(second, currentId, 'return'), 409, 'INVALID_BOOKING_STATE');
    assert.equal((await organizerAction(second, lateId, 'return')).body.booking.status, 'returned');
    assert.equal((await organizerAction(first, currentId, 'pickup')).body.booking.status, 'checked_out');
    assert.equal((await organizerAction(second, currentId, 'return')).body.booking.status, 'returned');
    expectError(await organizerAction(first, currentId, 'return'), 409, 'INVALID_BOOKING_STATE');
  });
});
