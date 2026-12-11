import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.js';
import { createAuthLimiter } from '../src/rate-limit.js';

const redisUrl = process.env.KITROOM_TEST_REDIS_URL;

async function listen(t, options) {
  const server = createApp(options).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function login(base, email, address) {
  return fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Kitroom-Client-IP': address },
    body: JSON.stringify({ email, password: 'long test password' }),
  });
}

async function waitForLimiter(limiter) {
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      await limiter.check('register', randomUUID());
      return;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await delay(30);
    }
  }
}

test('Redis shares login limits across two HTTP workers and sets a finite retry window', { skip: !redisUrl, timeout: 12_000 }, async t => {
  const firstLimiter = createAuthLimiter(redisUrl);
  const secondLimiter = createAuthLimiter(redisUrl);
  t.after(() => {
    firstLimiter.close();
    secondLimiter.close();
  });
  await Promise.all([waitForLimiter(firstLimiter), waitForLimiter(secondLimiter)]);

  const store = { findUser: async () => null };
  const first = await listen(t, { store, authLimiter: firstLimiter, trustProxy: true });
  const second = await listen(t, { store, authLimiter: secondLimiter, trustProxy: true });
  const email = `limiter-${randomUUID()}@kitroom.test`;
  const attempts = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    login(index % 2 ? first : second, email, `2001:db8:${index}::${randomUUID().slice(0, 4)}`)));
  assert.equal(attempts.filter(response => response.status === 401).length, 8);
  assert.equal(attempts.filter(response => response.status === 429).length, 4);
  for (const response of attempts) {
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after'));
      assert.ok(seconds > 0 && seconds <= 600, `Expected a finite bucket lifetime, received ${seconds}`);
      assert.equal((await response.json()).error.code, 'RATE_LIMITED');
    } else {
      await response.body.cancel();
    }
  }
  const registrationAddress = randomUUID();
  for (let index = 0; index < 8; index++) assert.equal(await firstLimiter.check('register', registrationAddress), 0);
  assert.ok(await secondLimiter.check('register', registrationAddress) > 0);
  assert.equal(await secondLimiter.check('login', registrationAddress, email.replace('limiter-', 'other-')), 0);

  firstLimiter.close();
  const disconnected = await login(first, email, '203.0.113.51');
  assert.equal(disconnected.status, 503);
  assert.equal((await disconnected.json()).error.code, 'AUTH_TEMPORARILY_UNAVAILABLE');
});

test('auth limit errors leave catalog and database health available', async t => {
  const seen = [];
  const store = { health: async () => {}, listEquipment: async () => [] };
  const authLimiter = { check: async (...args) => { seen.push(args); throw new Error('Redis connection unavailable'); } };
  const base = await listen(t, { store, authLimiter });
  const response = await login(base, 'MEMBER@kitroom.test', '203.0.113.50');
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.equal((await response.json()).error.code, 'AUTH_TEMPORARILY_UNAVAILABLE');
  assert.deepEqual(seen, [['login', '127.0.0.1', 'member@kitroom.test']]);
  assert.deepEqual(await (await fetch(`${base}/api/equipment`)).json(), { equipment: [] });
  assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { status: 'ok' });
});
