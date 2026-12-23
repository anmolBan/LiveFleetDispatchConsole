CREATE EXTENSION IF NOT EXISTS postgis;

-- ---------- Login ----------

CREATE TABLE dispatchers (
  id            int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username      text NOT NULL UNIQUE CHECK (username = lower(username)),
  name          text NOT NULL,
  password_hash text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Only a hash of the cookie is kept, so a leaked table cannot be used to log in.
CREATE TABLE dispatcher_sessions (
  token_hash    bytea PRIMARY KEY,
  dispatcher_id int NOT NULL REFERENCES dispatchers ON DELETE CASCADE,
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);

-- ---------- Setup ----------

-- One row per simulation. sim_now is the simulated clock used for all business times.
CREATE TABLE runs (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scenario   text NOT NULL,
  policy     text NOT NULL CHECK (policy IN ('manual', 'nearest', 'score', 'ai')),
  seed       int NOT NULL,
  speed      real NOT NULL DEFAULT 1 CHECK (speed > 0),
  sim_now    timestamptz NOT NULL,
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX only_one_active_run ON runs (status) WHERE status = 'active';

CREATE TABLE zones (
  id   int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  area geography(Polygon, 4326) NOT NULL
);
CREATE INDEX zones_area ON zones USING gist (area);

-- ---------- Drivers ----------

CREATE TABLE drivers (
  id      int PRIMARY KEY,
  name    text NOT NULL,
  vehicle text NOT NULL CHECK (vehicle IN ('bike', 'scooter', 'van'))
);

-- Where each driver is now. control_epoch goes up on every takeover, so updates
-- from whoever controlled the driver before can be recognised and refused.
CREATE TABLE driver_state (
  driver_id     int PRIMARY KEY REFERENCES drivers,
  run_id        int NOT NULL REFERENCES runs,
  position      geography(Point, 4326) NOT NULL,
  heading       real,
  speed_mps     real,
  odometer_m    double precision NOT NULL DEFAULT 0,
  route         geography(LineString, 4326),
  controlled_by text NOT NULL DEFAULT 'simulator' CHECK (controlled_by IN ('simulator', 'human')),
  control_epoch int NOT NULL DEFAULT 0,
  recorded_at   timestamptz NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now()
);

-- The primary key makes a location that is sent twice harmless, and also serves
-- the "last 30 minutes of one driver" query.
CREATE TABLE location_history (
  run_id      int NOT NULL REFERENCES runs,
  driver_id   int NOT NULL REFERENCES drivers,
  recorded_at timestamptz NOT NULL,
  position    geography(Point, 4326) NOT NULL,
  accuracy_m  real,
  odometer_m  double precision NOT NULL,
  is_valid    boolean NOT NULL DEFAULT true,
  PRIMARY KEY (run_id, driver_id, recorded_at)
);

-- ---------- Orders ----------

CREATE TABLE orders (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       int NOT NULL REFERENCES runs,
  code         text NOT NULL,
  pickup       geography(Point, 4326) NOT NULL,
  pickup_name  text NOT NULL,
  dropoff      geography(Point, 4326) NOT NULL,
  dropoff_name text NOT NULL,
  zone_id      int REFERENCES zones, -- zone of the drop-off; null when outside every zone
  deadline     timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'created'
               CHECK (status IN ('created', 'assigned', 'picked_up', 'delivered', 'cancelled')),
  eta          timestamptz,
  created_at   timestamptz NOT NULL,
  picked_up_at timestamptz,
  delivered_at timestamptz,
  UNIQUE (run_id, code)
);
CREATE INDEX orders_by_status ON orders (run_id, status);

CREATE TABLE assignments (
  id           int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id       int NOT NULL REFERENCES runs,
  order_id     int NOT NULL REFERENCES orders,
  driver_id    int NOT NULL REFERENCES drivers,
  status       text NOT NULL DEFAULT 'offered'
               CHECK (status IN ('offered', 'accepted', 'completed', 'rejected', 'expired', 'cancelled')),
  source       text NOT NULL CHECK (source IN ('manual', 'nearest', 'score', 'ai')),
  offered_by   int REFERENCES dispatchers, -- null when a comparison run assigned it
  offered_at   timestamptz NOT NULL,
  expires_at   timestamptz NOT NULL,
  responded_at timestamptz,
  closed_at    timestamptz
);

-- The two rules that make double booking impossible, whatever the code does.
CREATE UNIQUE INDEX one_active_per_driver ON assignments (run_id, driver_id)
  WHERE status IN ('offered', 'accepted');
CREATE UNIQUE INDEX one_active_per_order ON assignments (order_id)
  WHERE status IN ('offered', 'accepted');

-- ---------- Events ----------

-- Updating this single row locks it until commit, so event numbers have no gaps
-- and always become visible in order. A sequence guarantees neither.
CREATE TABLE event_counter (
  only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  last_seq bigint NOT NULL
);
INSERT INTO event_counter (last_seq) VALUES (0);

CREATE TABLE events (
  seq         bigint PRIMARY KEY,
  run_id      int NOT NULL REFERENCES runs,
  type        text NOT NULL,
  order_id    int REFERENCES orders,
  driver_id   int REFERENCES drivers,
  payload     jsonb NOT NULL DEFAULT '{}',
  action_id   uuid UNIQUE, -- set by the driver's device; a repeated action is ignored
  occurred_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now()
);

-- ---------- Incidents and AI ----------

CREATE TABLE incidents (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id     int NOT NULL REFERENCES runs,
  driver_id  int NOT NULL REFERENCES drivers,
  source     text NOT NULL CHECK (source IN ('voice', 'text')),
  transcript text NOT NULL,
  type       text NOT NULL CHECK (type IN
             ('traffic', 'accident', 'road_closed', 'breakdown', 'weather', 'customer', 'other')),
  position   geography(Point, 4326) NOT NULL,
  radius_m   int NOT NULL DEFAULT 0 CHECK (radius_m >= 0), -- 0 affects only this driver
  delay_s    int NOT NULL CHECK (delay_s >= 0),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'resolved')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  action_id  uuid UNIQUE
);

CREATE TABLE incident_orders (
  incident_id int NOT NULL REFERENCES incidents ON DELETE CASCADE,
  order_id    int NOT NULL REFERENCES orders,
  delay_s     int NOT NULL,
  PRIMARY KEY (incident_id, order_id)
);

CREATE TABLE suggestions (
  id         int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id   int NOT NULL REFERENCES orders,
  source     text NOT NULL CHECK (source IN ('score', 'ai')),
  candidates jsonb NOT NULL, -- top 3: driver, ETA, score and reasons
  created_at timestamptz NOT NULL
);
CREATE INDEX suggestions_by_order ON suggestions (order_id);

CREATE TABLE ai_calls (
  request_hash text PRIMARY KEY,
  purpose      text NOT NULL,
  provider     text NOT NULL,
  model        text NOT NULL,
  response     jsonb NOT NULL,
  latency_ms   int NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
