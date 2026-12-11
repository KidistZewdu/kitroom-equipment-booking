import { readFile } from 'node:fs/promises';
import pg from 'pg';

const { Pool } = pg;
const userFields = 'id, name, email, role';
const equipmentFields = 'id, name, category, description, image_key AS "imageKey"';
const bookingFields = `
    b.id, b.equipment_id, e.name AS equipment_name, u.name AS member_name,
    b.start_at, b.end_at, b.status
`;
const bookingJoins = 'JOIN equipment e ON e.id = b.equipment_id JOIN users u ON u.id = b.user_id';
const transitions = new Map([
  ['cancel', { role: 'member', from: 'reserved', to: 'cancelled' }],
  ['pickup', { role: 'organizer', from: 'reserved', to: 'checked_out' }],
  ['return', { role: 'organizer', from: 'checked_out', to: 'returned' }],
]);

export class StoreError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = 'StoreError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function requireRole(user, role) {
  if (user?.role !== role) {
    throw new StoreError(403, 'FORBIDDEN', 'Your account cannot perform this action.');
  }
}

function parseWindow(startAt, endAt) {
  const start = new Date(startAt ?? NaN);
  const end = new Date(endAt ?? NaN);
  if (!(start < end)) {
    throw new StoreError(400, 'INVALID_WINDOW', 'Choose a valid start and an end time after it.');
  }
  return { start, end };
}

function bookingView(row) {
  return {
    id: row.id,
    equipmentId: row.equipment_id,
    equipmentName: row.equipment_name,
    memberName: row.member_name,
    startAt: row.start_at.toISOString(),
    endAt: row.end_at.toISOString(),
    status: row.status,
  };
}

async function inTransaction(pool, operation) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    const result = await operation(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function suggestWindow(pool, equipmentId, start, end) {
  const { rows } = await pool.query(`
    WITH observed AS (SELECT statement_timestamp() AS observed_at)
    SELECT observed.observed_at, b.start_at, b.end_at
    FROM observed
    LEFT JOIN bookings b ON b.equipment_id = $1
      AND b.status IN ('reserved', 'checked_out')
      AND b.end_at > GREATEST($2::timestamptz, observed.observed_at)
    ORDER BY b.start_at
  `, [equipmentId, start]);

  const duration = end.getTime() - start.getTime();
  let next = Math.max(start.getTime(), rows[0].observed_at.getTime() + 1000);
  for (const { start_at: reservedStart, end_at: reservedEnd } of rows) {
    if (!reservedStart || reservedStart.getTime() >= next + duration) break;
    next = Math.max(next, reservedEnd.getTime());
  }
  const nextStart = new Date(next);
  const nextEnd = new Date(next + duration);
  if (!Number.isFinite(nextStart.getTime()) || !Number.isFinite(nextEnd.getTime())) return undefined;
  return { nextAvailableAt: nextStart.toISOString(), nextAvailableEndAt: nextEnd.toISOString() };
}

export async function openStore({ connectionString }) {
  const schema = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  const pool = new Pool({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 15000 });
  pool.on('error', (error) => console.warn('An idle PostgreSQL connection was lost.', error.code ?? error.name));

  try {
    await inTransaction(pool, async (client) => {
      // Serialize schema updates and catalog seeding across app instances.
      await client.query('SELECT pg_advisory_xact_lock(5698160001::bigint)');
      await client.query(schema);
    });
  } catch (error) {
    await pool.end();
    throw error;
  }

  return {
    close: () => pool.end(),

    async health() {
      await pool.query('SELECT 1');
    },

    async ensureOrganizer({ name, email, passwordHash }) {
      const normalizedEmail = email.trim().toLowerCase();
      const { rows: [created] } = await pool.query(`
        INSERT INTO users (name, email, password_hash, role)
        VALUES ($1, $2, $3, 'organizer')
        ON CONFLICT (email) DO NOTHING
        RETURNING ${userFields}
      `, [name, normalizedEmail, passwordHash]);
      if (created) return created;

      const { rows: [existing] } = await pool.query(`SELECT ${userFields} FROM users WHERE email = $1`, [normalizedEmail]);
      if (existing?.role !== 'organizer') {
        throw new StoreError(409, 'ORGANIZER_EMAIL_IN_USE', 'The organizer email belongs to an existing member.');
      }
      return existing;
    },

    async createMember({ name, email, passwordHash }) {
      const { rows: [member] } = await pool.query(`
        INSERT INTO users (name, email, password_hash, role)
        VALUES ($1, $2, $3, 'member')
        ON CONFLICT (email) DO NOTHING
        RETURNING ${userFields}
      `, [name, email.trim().toLowerCase(), passwordHash]);
      if (!member) throw new StoreError(409, 'EMAIL_IN_USE', 'An account already uses this email.');
      return member;
    },

    async findUser(email) {
      const { rows: [user] } = await pool.query(`
        SELECT ${userFields}, password_hash AS "passwordHash" FROM users WHERE email = $1
      `, [email.trim().toLowerCase()]);
      return user ?? null;
    },

    async createSession(userId, tokenHash, expiresAt) {
      await pool.query(`
        INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)
      `, [userId, tokenHash, expiresAt]);
    },

    async findSession(tokenHash) {
      const { rows: [user] } = await pool.query(`
        SELECT u.id, u.name, u.email, u.role
        FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1 AND s.expires_at > statement_timestamp()
      `, [tokenHash]);
      return user ?? null;
    },

    async deleteSession(tokenHash) {
      await pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
    },

    async listEquipment() {
      const { rows } = await pool.query(`SELECT ${equipmentFields} FROM equipment ORDER BY created_at, id`);
      return rows;
    },

    async addEquipment({ name, category, description }) {
      const { rows: [item] } = await pool.query(`
        INSERT INTO equipment (name, category, description) VALUES ($1, $2, $3) RETURNING ${equipmentFields}
      `, [name, category, description]);
      return item;
    },

    async listAvailability(id, { from, to }) {
      const { start, end } = parseWindow(from, to);
      const { rows } = await pool.query(`
        SELECT b.start_at, b.end_at
        FROM equipment e
        LEFT JOIN bookings b ON b.equipment_id = e.id
          AND b.status IN ('reserved', 'checked_out')
          AND tstzrange(b.start_at, b.end_at, '[)') && tstzrange($2, $3, '[)')
        WHERE e.id = $1
        ORDER BY b.start_at
      `, [id, start, end]);
      if (!rows.length) throw new StoreError(404, 'EQUIPMENT_NOT_FOUND', 'Equipment not found.');
      return rows.filter((row) => row.start_at).map((row) => ({
        startAt: row.start_at.toISOString(),
        endAt: row.end_at.toISOString(),
      }));
    },

    async listBookings(user) {
      const organizer = user?.role === 'organizer';
      if (!organizer) requireRole(user, 'member');
      const { rows } = await pool.query(`
        SELECT ${bookingFields}
        FROM bookings b ${bookingJoins}
        WHERE ($1::boolean OR b.user_id = $2)
        ORDER BY b.start_at DESC, b.id
      `, [organizer, user.id]);
      return rows.map(bookingView);
    },

    async reserve(user, { equipmentId, startAt, endAt }) {
      requireRole(user, 'member');
      const { start, end } = parseWindow(startAt, endAt);
      try {
        return await inTransaction(pool, async (client) => {
          // Competing requests queue on the item before inserting into the exclusion index.
          const item = await client.query('SELECT id FROM equipment WHERE id = $1 FOR NO KEY UPDATE', [equipmentId]);
          if (!item.rowCount) throw new StoreError(404, 'EQUIPMENT_NOT_FOUND', 'Equipment not found.');

          const { rows: [row] } = await client.query(`
            WITH booked AS (
              INSERT INTO bookings (equipment_id, user_id, start_at, end_at)
              SELECT $1, $2, $3::timestamptz, $4::timestamptz
              WHERE $3::timestamptz > statement_timestamp()
              RETURNING *
            )
            SELECT ${bookingFields} FROM booked b ${bookingJoins}
          `, [equipmentId, user.id, start, end]);
          if (!row) throw new StoreError(400, 'START_IN_PAST', 'Choose a start time in the future.');
          return bookingView(row);
        });
      } catch (error) {
        if (error.code !== '23P01' || error.constraint !== 'bookings_active_window_excl') throw error;
        const details = await suggestWindow(pool, equipmentId, start, end);
        throw new StoreError(409, 'BOOKING_CONFLICT', 'This item is already booked for part of that time.', details);
      }
    },

    async changeBooking(user, id, action) {
      const transition = transitions.get(action);
      if (!transition) throw new StoreError(400, 'INVALID_ACTION', 'Unknown booking action.');
      requireRole(user, transition.role);

      try {
        return await inTransaction(pool, async (client) => {
          const { rows: [booking] } = await client.query(`
            SELECT user_id, status FROM bookings WHERE id = $1 FOR UPDATE
          `, [id]);
          if (!booking || (user.role === 'member' && booking.user_id !== user.id)) {
            throw new StoreError(404, 'BOOKING_NOT_FOUND', 'Reservation not found.');
          }
          if (booking.status !== transition.from) {
            throw new StoreError(409, 'INVALID_BOOKING_STATE', 'This reservation is no longer in a state that allows this action.');
          }

          const { rows: [updated] } = await client.query(`
            WITH changed AS (
              UPDATE bookings SET status = $2
              WHERE id = $1 AND ($2 <> 'checked_out' OR tstzrange(start_at, end_at, '[)') @> statement_timestamp())
              RETURNING *
            )
            SELECT ${bookingFields} FROM changed b ${bookingJoins}
          `, [id, transition.to]);
          if (!updated) {
            throw new StoreError(409, 'PICKUP_OUTSIDE_WINDOW', 'Pickup is available during the reserved time.');
          }
          return bookingView(updated);
        });
      } catch (error) {
        if (error.code === '23505' && error.constraint === 'bookings_one_checkout_per_item') {
          throw new StoreError(409, 'ITEM_ALREADY_OUT', 'Record the current return before checking this item out again.');
        }
        throw error;
      }
    },
  };
}
