import { createHash, randomBytes, scrypt as deriveKey, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(deriveKey);
const saltSize = 16;
const keySize = 64;
const anonymousHash = `${Buffer.alloc(saltSize).toString('hex')}.${Buffer.alloc(keySize).toString('hex')}`;
const cookieName = 'kitroom_session';
const sessionSeconds = 7 * 24 * 60 * 60;

export function validPassword(value) {
  return typeof value === 'string' && value.length >= 12 && value.length <= 128 && !value.includes('\0');
}

export async function hashPassword(password) {
  const salt = randomBytes(saltSize);
  const key = await scrypt(password, salt, keySize);
  return `${salt.toString('hex')}.${key.toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  const [encodedSalt, encodedKey] = (storedHash ?? anonymousHash).split('.');
  const salt = Buffer.from(encodedSalt, 'hex');
  const expected = Buffer.from(encodedKey ?? '', 'hex');
  if (salt.length !== saltSize || expected.length !== keySize) return false;
  const actual = await scrypt(password, salt, keySize);
  return timingSafeEqual(actual, expected) && storedHash != null;
}

export function hashSessionToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function sessionToken(request) {
  for (const cookie of String(request.headers.cookie ?? '').split(';')) {
    const [name, value] = cookie.trim().split('=');
    if (name === cookieName && /^[A-Za-z0-9_-]{43}$/.test(value ?? '')) return value;
  }
  return null;
}

function sessionCookie(token, maxAge, secure) {
  const attributes = [`${cookieName}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAge}`];
  if (secure) attributes.push('Secure');
  return attributes.join('; ');
}

export async function setSession(response, store, userId, secure) {
  const token = randomBytes(32).toString('base64url');
  await store.createSession(userId, hashSessionToken(token), new Date(Date.now() + sessionSeconds * 1000));
  response.setHeader('Set-Cookie', sessionCookie(token, sessionSeconds, secure));
}

export async function clearSession(request, response, store, secure) {
  const token = sessionToken(request);
  if (token) await store.deleteSession(hashSessionToken(token));
  response.setHeader('Set-Cookie', sessionCookie('', 0, secure));
}
