import { createHash } from 'node:crypto';
import { createClient } from 'redis';

const minute = 60_000;
const loginAddress = { limit: 24, window: 5 * minute };
const loginAccount = { limit: 8, window: 10 * minute };
const registration = { limit: 8, window: 10 * minute };

// Check and increment all applicable buckets together so concurrent workers share one limit.
const consume = `
  local retry = 0
  for i, key in ipairs(KEYS) do
    local limit = tonumber(ARGV[2 * i - 1])
    if tonumber(redis.call('GET', key) or '0') >= limit then
      retry = math.max(retry, 1, redis.call('PTTL', key))
    end
  end
  if retry > 0 then return retry end
  for i, key in ipairs(KEYS) do
    if redis.call('INCR', key) == 1 then
      redis.call('PEXPIRE', key, tonumber(ARGV[2 * i]))
    end
  end
  return 0
`;

function bucket(scope, value, policy) {
  const digest = createHash('sha256').update(value).digest('hex');
  return { key: `kitroom:auth:${scope}:${digest}`, ...policy };
}

export function createAuthLimiter(url) {
  const client = createClient({
    url,
    disableClientInfo: true,
    disableOfflineQueue: true,
    socket: { connectTimeout: 1_500, reconnectStrategy: attempt => Math.min(100 * (attempt + 1), 1_000) },
  });
  // The API reports temporary auth unavailability while the client reconnects.
  client.on('error', () => {});
  void client.connect().catch(() => {});

  return {
    async check(action, address, email) {
      const buckets = action === 'register'
        ? [bucket('register-ip', address, registration)]
        : [bucket('login-ip', address, loginAddress)];
      if (action === 'login' && email) buckets.push(bucket('login-account', email, loginAccount));
      const delay = await client.withCommandOptions({ timeout: 700, rejectInFlight: true }).eval(consume, {
        keys: buckets.map(entry => entry.key),
        arguments: buckets.flatMap(entry => [String(entry.limit), String(entry.window)]),
      });
      return Math.ceil(delay / 1000);
    },

    close() {
      if (client.isOpen) client.destroy();
    },
  };
}
