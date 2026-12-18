-- Cloudflare D1 (SQLite) schema for Paluwagan
CREATE TABLE IF NOT EXISTS groups (
  id TEXT PRIMARY KEY,
  organizer_token TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  contribution REAL NOT NULL DEFAULT 0,
  schedule TEXT NOT NULL DEFAULT '15th/30th Semi-Monthly',
  start_date TEXT NOT NULL,
  organizer_name TEXT NOT NULL DEFAULT '',
  gcash_number TEXT NOT NULL DEFAULT '',
  maya_number TEXT NOT NULL DEFAULT '',
  rules_json TEXT NOT NULL,
  draw_json TEXT NOT NULL,
  live_room_json TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS members (
  id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  name TEXT NOT NULL,
  slot_index INTEGER NOT NULL DEFAULT 0,
  invite_token TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  confirmed_at TEXT,
  payout_received INTEGER NOT NULL DEFAULT 0,
  payout_date TEXT,
  payout_held INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (group_id, id),
  FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payments (
  group_id TEXT NOT NULL,
  payment_key TEXT NOT NULL,
  round INTEGER NOT NULL,
  member_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Unpaid',
  ref_number TEXT NOT NULL DEFAULT '',
  amount REAL NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL DEFAULT '',
  late_fee REAL NOT NULL DEFAULT 0,
  waived INTEGER NOT NULL DEFAULT 0,
  waive_reason TEXT NOT NULL DEFAULT '',
  receipt_url TEXT,
  PRIMARY KEY (group_id, payment_key),
  FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT NOT NULL,
  group_id TEXT NOT NULL,
  logged_at TEXT NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (group_id, id),
  FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS organizer_recovery (
  group_id TEXT PRIMARY KEY,
  pin_salt TEXT NOT NULL,
  pin_hash TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (group_id) REFERENCES groups(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS api_rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_members_group ON members(group_id);
CREATE INDEX IF NOT EXISTS idx_payments_group ON payments(group_id);
CREATE INDEX IF NOT EXISTS idx_audit_group ON audit_logs(group_id);
