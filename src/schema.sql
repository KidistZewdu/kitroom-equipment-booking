CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE IF NOT EXISTS users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (length(btrim(name)) > 0),
    email text NOT NULL UNIQUE CHECK (email = lower(btrim(email)) AND length(email) > 0),
    password_hash text NOT NULL CHECK (length(password_hash) > 0),
    role text NOT NULL CHECK (role IN ('member', 'organizer')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS sessions (
    token_hash text PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
    user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL CHECK (isfinite(expires_at))
);

CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS equipment (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (length(btrim(name)) > 0),
    category text NOT NULL CHECK (length(btrim(category)) > 0),
    description text NOT NULL,
    image_key text CHECK (image_key IN ('camera', 'projector', 'microphone', 'light')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

CREATE TABLE IF NOT EXISTS bookings (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    equipment_id uuid NOT NULL REFERENCES equipment (id),
    user_id uuid NOT NULL REFERENCES users (id),
    start_at timestamptz(3) NOT NULL,
    end_at timestamptz(3) NOT NULL,
    status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'checked_out', 'returned', 'cancelled')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT bookings_valid_window CHECK (
        isfinite(start_at) AND isfinite(end_at) AND start_at < end_at
    ),
    CONSTRAINT bookings_active_window_excl EXCLUDE USING gist (
        equipment_id WITH =,
        tstzrange(start_at, end_at, '[)') WITH &&
    ) WHERE (status IN ('reserved', 'checked_out'))
);

CREATE UNIQUE INDEX IF NOT EXISTS bookings_one_checkout_per_item
    ON bookings (equipment_id) WHERE (status = 'checked_out');

CREATE INDEX IF NOT EXISTS bookings_member_start_idx ON bookings (user_id, start_at DESC);

CREATE INDEX IF NOT EXISTS bookings_equipment_active_end_idx
    ON bookings (equipment_id, end_at) WHERE (status IN ('reserved', 'checked_out'));

INSERT INTO equipment (id, name, category, description, image_key) VALUES
    ('0232cc32-5a8a-456e-8100-c48335f24701', 'Mirrorless camera kit', 'Cameras',
     'Mirrorless camera, standard zoom lens, two batteries, and a padded bag.', 'camera'),
    ('0232cc32-5a8a-456e-8100-c48335f24702', 'Portable projector', 'Presentation',
     'Compact projector with an HDMI cable and power adapter for meetings or screenings.', 'projector'),
    ('0232cc32-5a8a-456e-8100-c48335f24703', 'Wireless microphone set', 'Audio',
     'Two clip-on transmitters and a receiver for interviews and recordings.', 'microphone'),
    ('0232cc32-5a8a-456e-8100-c48335f24704', 'LED lighting kit', 'Lighting',
     'Two dimmable LED panels with stands and power supplies.', 'light')
ON CONFLICT (id) DO NOTHING;
