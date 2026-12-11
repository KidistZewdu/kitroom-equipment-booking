import { once } from 'node:events';
import { createApp, normalizedEmail } from './app.js';
import { hashPassword, validPassword } from './auth.js';
import { createAuthLimiter } from './rate-limit.js';
import { openStore } from './store.js';

const { DATABASE_URL, REDIS_URL, ORGANIZER_EMAIL, ORGANIZER_PASSWORD, ORGANIZER_NAME, COOKIE_SECURE, TRUST_PROXY } = process.env;
const host = process.env.HOST || '127.0.0.1';
const port = Number(process.env.PORT || 3100);
const name = ORGANIZER_NAME?.trim() || 'Kitroom organizer';
const email = normalizedEmail(ORGANIZER_EMAIL);

let store;
let authLimiter;
try {
  if (!DATABASE_URL) throw new Error('Set DATABASE_URL to your PostgreSQL connection URL.');
  if (!REDIS_URL || !/^rediss?:\/\//.test(REDIS_URL)) throw new Error('Set REDIS_URL to your Redis connection URL.');
  if (!email || !validPassword(ORGANIZER_PASSWORD)) {
    throw new Error('Set ORGANIZER_EMAIL and an ORGANIZER_PASSWORD of 12 to 128 characters.');
  }
  if (name.length > 80 || name.includes('\0')) throw new Error('Keep ORGANIZER_NAME within 80 characters.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Set PORT to an integer between 1 and 65535.');
  if (COOKIE_SECURE !== undefined && !['true', 'false'].includes(COOKIE_SECURE)) {
    throw new Error('Set COOKIE_SECURE to true or false.');
  }
  if (TRUST_PROXY !== undefined && !['true', 'false'].includes(TRUST_PROXY)) {
    throw new Error('Set TRUST_PROXY to true or false.');
  }

  store = await openStore({ connectionString: DATABASE_URL });
  await store.ensureOrganizer({ name, email, passwordHash: await hashPassword(ORGANIZER_PASSWORD) });
  authLimiter = createAuthLimiter(REDIS_URL);
  const server = createApp({ store, authLimiter, cookieSecure: COOKIE_SECURE === 'true', trustProxy: TRUST_PROXY === 'true' });
  const listening = once(server, 'listening');
  server.listen(port, host);
  await listening;
  console.log(`Kitroom is listening at http://${host.includes(':') ? `[${host}]` : host}:${port}`);

  server.once('close', () => {
    authLimiter.close();
    void store.close().catch(() => { process.exitCode = 1; });
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
} catch (error) {
  console.error(`Kitroom could not start. ${error.message}`);
  authLimiter?.close();
  await store?.close().catch(() => {});
  process.exitCode = 1;
}
