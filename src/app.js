import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { clearSession, hashPassword, hashSessionToken, sessionToken, setSession, validPassword, verifyPassword } from './auth.js';
import { StoreError } from './store.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
]);
const idPattern = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const validId = new RegExp(`^${idPattern}$`, 'i');
const availabilityPath = new RegExp(`^/api/equipment/(${idPattern})/availability$`, 'i');
const actionPath = new RegExp(`^/api/bookings/(${idPattern})/(cancel|pickup|return)$`, 'i');
const maxBodyBytes = 16 * 1024;

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

function requireSameOrigin(request) {
  const origin = request.headers.origin;
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    throw new StoreError(403, 'FORBIDDEN_ORIGIN', 'Open Kitroom directly to make this request.');
  }
  if (!origin) return;
  let source;
  try {
    source = new URL(origin);
  } catch {
    throw new StoreError(403, 'FORBIDDEN_ORIGIN', 'Open Kitroom directly to make this request.');
  }
  if (!['http:', 'https:'].includes(source.protocol) || source.host !== request.headers.host) {
    throw new StoreError(403, 'FORBIDDEN_ORIGIN', 'Open Kitroom directly to make this request.');
  }
}

async function readJson(request) {
  if (request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new StoreError(415, 'JSON_REQUIRED', 'Send an application/json request.');
  }
  const tooLarge = () => new StoreError(413, 'BODY_TOO_LARGE', 'This request is too large.');
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    request.resume();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      request.resume();
      throw tooLarge();
    }
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new StoreError(400, 'INVALID_JSON', 'Send a valid JSON object.');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new StoreError(400, 'INVALID_JSON', 'Send a valid JSON object.');
  }
  return value;
}

function text(value, field, maxLength, optional = false) {
  if (value === undefined && optional) return '';
  const clean = typeof value === 'string' ? value.trim() : '';
  if (typeof value !== 'string' || (!optional && !clean) || clean.length > maxLength || clean.includes('\0')) {
    throw new StoreError(400, 'INVALID_FIELD', `Enter a valid ${field} of up to ${maxLength} characters.`);
  }
  return clean;
}

export function normalizedEmail(value) {
  const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return email.length <= 254 && /^[^\s@\0]+@[^\s@\0]+\.[^\s@\0]+$/.test(email) ? email : null;
}

function date(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value)) return null;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return null;
  const canonical = value.includes('.') ? value : value.replace(/Z$/, '.000Z');
  return parsed.toISOString() === canonical ? parsed : null;
}

function period(start, end) {
  const startAt = date(start);
  const endAt = date(end);
  if (!startAt || !endAt || startAt >= endAt) {
    throw new StoreError(400, 'INVALID_WINDOW', 'Choose an end time after the start time.');
  }
  return { startAt, endAt };
}

function availabilityPeriod(searchParams) {
  const from = searchParams.get('from');
  const to = searchParams.get('to');
  if (from === null && to === null) {
    const now = new Date();
    return { from: now, to: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000) };
  }
  const { startAt, endAt } = period(from, to);
  return { from: startAt, to: endAt };
}

function publicUser({ id, name, email, role }) {
  return { id, name, email, role };
}

async function signedInUser(request, store) {
  const token = sessionToken(request);
  return token ? store.findSession(hashSessionToken(token)) : null;
}

async function requireUser(request, store, role) {
  const user = await signedInUser(request, store);
  if (!user) throw new StoreError(401, 'SIGN_IN_REQUIRED', 'Sign in to continue.');
  if (role && user.role !== role) throw new StoreError(403, 'FORBIDDEN', 'Your account cannot perform this action.');
  return user;
}

function headers(response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Referrer-Policy', 'no-referrer');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', [
    "default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "connect-src 'self'",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; '));
}

export function createApp({ store, authLimiter, cookieSecure = false, trustProxy = false }) {
  async function limitAuthentication(action, request, response, email) {
    if (!authLimiter) return;
    const forwarded = request.headers['x-kitroom-client-ip'];
    const address = trustProxy && typeof forwarded === 'string' && isIP(forwarded)
      ? forwarded : request.socket.remoteAddress;
    let retryAfter;
    try {
      retryAfter = await authLimiter.check(action, address, email);
    } catch {
      response.setHeader('Retry-After', '5');
      throw new StoreError(503, 'AUTH_TEMPORARILY_UNAVAILABLE', 'Sign-in and registration are temporarily unavailable. Try again shortly.');
    }
    if (retryAfter > 0) {
      response.setHeader('Retry-After', String(retryAfter));
      throw new StoreError(429, 'RATE_LIMITED', 'Too many attempts. Wait a moment and try again.');
    }
  }

  async function route(request, response) {
    const { method } = request;
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    if (method === 'POST') requireSameOrigin(request);

    if ((method === 'GET' || method === 'HEAD') && staticFiles.has(path)) {
      const [file, mime] = staticFiles.get(path);
      let contents;
      try {
        contents = await readFile(new URL(`../public/${file}`, import.meta.url));
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        throw new StoreError(404, 'NOT_FOUND', 'Page not found.');
      }
      response.writeHead(200, { 'Content-Type': mime, 'Content-Length': contents.length });
      response.end(method === 'HEAD' ? undefined : contents);
      return;
    }

    if (method === 'GET' && path === '/api/health') {
      try {
        await store.health();
      } catch {
        throw new StoreError(503, 'DATABASE_UNAVAILABLE', 'Kitroom is temporarily unavailable.');
      }
      return send(response, 200, { status: 'ok' });
    }

    if (method === 'GET' && path === '/api/session') {
      const user = await signedInUser(request, store);
      return send(response, 200, { user: user ? publicUser(user) : null });
    }

    if (method === 'POST' && path === '/api/auth/register') {
      const body = await readJson(request);
      await limitAuthentication('register', request, response);
      const name = text(body.name, 'name', 80);
      const email = normalizedEmail(body.email);
      if (!email || !validPassword(body.password)) {
        throw new StoreError(400, 'INVALID_ACCOUNT', 'Enter a valid email and a password of 12 to 128 characters.');
      }
      const user = await store.createMember({ name, email, passwordHash: await hashPassword(body.password) });
      await setSession(response, store, user.id, cookieSecure);
      return send(response, 201, { user: publicUser(user) });
    }

    if (method === 'POST' && path === '/api/auth/login') {
      const { email: address, password } = await readJson(request);
      const email = normalizedEmail(address);
      await limitAuthentication('login', request, response, email);
      const invalid = () => new StoreError(401, 'INVALID_CREDENTIALS', 'That email or password is incorrect.');
      if (!email || !validPassword(password)) throw invalid();
      const user = await store.findUser(email);
      if (!(await verifyPassword(password, user?.passwordHash))) throw invalid();
      await setSession(response, store, user.id, cookieSecure);
      return send(response, 200, { user: publicUser(user) });
    }

    if (method === 'POST' && path === '/api/auth/logout') {
      await readJson(request);
      await clearSession(request, response, store, cookieSecure);
      return send(response, 200, { ok: true });
    }

    if (path === '/api/equipment') {
      if (method === 'GET') return send(response, 200, { equipment: await store.listEquipment() });
      if (method === 'POST') {
        await requireUser(request, store, 'organizer');
        const body = await readJson(request);
        const equipment = await store.addEquipment({
          name: text(body.name, 'equipment name', 100),
          category: text(body.category, 'category', 50),
          description: text(body.description, 'description', 400, true),
        });
        return send(response, 201, { equipment });
      }
    }

    const availability = method === 'GET' && availabilityPath.exec(path);
    if (availability) {
      const bookings = await store.listAvailability(availability[1], availabilityPeriod(url.searchParams));
      return send(response, 200, { bookings });
    }

    if (path === '/api/bookings') {
      if (method === 'GET') {
        const user = await requireUser(request, store);
        return send(response, 200, { bookings: await store.listBookings(user) });
      }
      if (method === 'POST') {
        const user = await requireUser(request, store, 'member');
        const { equipmentId, startAt, endAt } = await readJson(request);
        if (typeof equipmentId !== 'string' || !validId.test(equipmentId)) {
          throw new StoreError(400, 'INVALID_EQUIPMENT', 'Choose an item from the catalog.');
        }
        const window = period(startAt, endAt);
        const booking = await store.reserve(user, { equipmentId, ...window });
        return send(response, 201, { booking });
      }
    }

    const action = method === 'POST' && actionPath.exec(path);
    if (action) {
      const [, id, verb] = action;
      const user = await requireUser(request, store, verb === 'cancel' ? 'member' : 'organizer');
      await readJson(request);
      return send(response, 200, { booking: await store.changeBooking(user, id, verb) });
    }

    throw new StoreError(404, 'NOT_FOUND', 'Page not found.');
  }

  return createServer({ headersTimeout: 15_000, requestTimeout: 30_000 }, (request, response) => {
    headers(response);
    void route(request, response).catch(error => {
      if (response.destroyed) return;
      if (error instanceof StoreError) {
        const { code, message, details } = error;
        send(response, error.status, { error: { code, message, ...(details ? { details } : {}) } });
      } else {
        console.error('Unable to complete request:', error.code ?? error.name);
        send(response, 500, { error: { code: 'INTERNAL_ERROR', message: 'Something went wrong. Please try again.' } });
      }
    });
  });
}
