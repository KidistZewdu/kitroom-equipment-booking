import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import pg from 'pg';
import { openStore } from '../src/store.js';

const { Pool } = pg;
const replicaUrl = process.env.KITROOM_TEST_REPLICA_URL;
const retryableReplayErrors = new Set(['3D000', '42P01', '57P03']);

async function databaseStatus(pool) {
  const { rows: [status] } = await pool.query(`
    SELECT current_database() AS name, pg_is_in_recovery() AS standby,
           current_setting('transaction_read_only') AS read_only
  `);
  return status;
}

async function waitForReplay(operation, ready, message, signal) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    try {
      const result = await operation();
      if (ready(result)) return result;
    } catch (error) {
      // A new test database or table may still be replaying on the standby.
      if (!retryableReplayErrors.has(error.code)) throw error;
    }
    await wait(100, undefined, { signal });
  }
  assert.fail(message);
}

test('a read-only PostgreSQL standby replays Kitroom writes', {
  skip: !replicaUrl && 'Set KITROOM_TEST_REPLICA_URL to run the standby integration test.',
  timeout: 30_000,
}, async (t) => {
  const primaryUrl = process.env.KITROOM_TEST_DATABASE_URL;
  assert.ok(primaryUrl, 'Set KITROOM_TEST_DATABASE_URL to the primary test database.');
  const options = { connectionTimeoutMillis: 3000, statement_timeout: 3000 };
  const primary = new Pool({ ...options, connectionString: primaryUrl });
  const replica = new Pool({ ...options, connectionString: replicaUrl });
  let store;
  let equipment;
  t.after(async () => {
    try {
      if (equipment) await primary.query('DELETE FROM equipment WHERE id = $1', [equipment.id]);
    } finally {
      await Promise.all([store?.close(), primary.end(), replica.end()]);
    }
  });

  const writable = await databaseStatus(primary);
  assert.match(writable.name, /_test$/, 'Use a dedicated PostgreSQL test database with a name ending in _test.');
  if (process.env.DATABASE_URL) {
    const applicationDatabase = decodeURIComponent(new URL(process.env.DATABASE_URL).pathname.slice(1));
    assert.notEqual(writable.name, applicationDatabase, 'Give the application and test databases different names.');
  }
  assert.equal(writable.standby, false);
  assert.equal(writable.read_only, 'off');

  const standby = await waitForReplay(() => databaseStatus(replica), Boolean, 'The standby test database did not become available.', t.signal);
  assert.equal(standby.name, writable.name);
  assert.equal(standby.standby, true);
  assert.equal(standby.read_only, 'on');

  store = await openStore({ connectionString: primaryUrl });
  equipment = await store.addEquipment({
    name: `Replica fixture ${randomUUID()}`,
    category: 'Test equipment',
    description: 'Written through the Kitroom store on the primary.',
  });
  const findEquipment = async () => {
    const { rows: [row] } = await replica.query(`
      SELECT id, name, category, description, image_key AS "imageKey"
      FROM equipment WHERE id = $1
    `, [equipment.id]);
    return row;
  };
  const replicated = await waitForReplay(findEquipment, Boolean, 'The standby did not replay the equipment insert.', t.signal);
  assert.deepEqual(replicated, equipment);
  await assert.rejects(replica.query('UPDATE equipment SET name = name WHERE false'), { code: '25006' });

  await primary.query('DELETE FROM equipment WHERE id = $1', [equipment.id]);
  await waitForReplay(findEquipment, (item) => item === undefined, 'The standby did not replay the equipment deletion.', t.signal);
  equipment = undefined;
});
