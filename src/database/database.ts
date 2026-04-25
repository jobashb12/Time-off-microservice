import Database from 'better-sqlite3';
import * as path from 'path';
import * as fs from 'fs';

export function createDatabase(dbPath?: string): Database.Database {
  const resolvedPath =
    dbPath || process.env.DB_PATH || path.join(process.cwd(), 'readyon.db');
  const db = new Database(resolvedPath);

  // WAL mode for better concurrent read performance
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  initializeSchema(db);
  return db;
}

function initializeSchema(db: Database.Database): void {
  db.exec(`
    -- Employees table
    CREATE TABLE IF NOT EXISTS employees (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      email       TEXT NOT NULL UNIQUE,
    //   hcm_id      TEXT NOT NULL UNIQUE,       -- ID in external HCM system
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Locations table (offices / regions)
    CREATE TABLE IF NOT EXISTS locations (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL,
      code        TEXT NOT NULL UNIQUE,       -- e.g. "LHR", "DXB"
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Leave balances — per employee per location
    -- This is our LOCAL cached copy of what HCM holds.
    CREATE TABLE IF NOT EXISTS leave_balances (
      id              TEXT PRIMARY KEY,
      employee_id     TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      location_id     TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      leave_type      TEXT NOT NULL DEFAULT 'ANNUAL',   -- ANNUAL | SICK | UNPAID
      balance_days    REAL NOT NULL DEFAULT 0,
      last_synced_at  TEXT,                             -- when we last pulled from HCM
      version         INTEGER NOT NULL DEFAULT 1,       -- optimistic locking
      UNIQUE(employee_id, location_id, leave_type)
    );

    -- Time-off requests lifecycle
    CREATE TABLE IF NOT EXISTS time_off_requests (
      id              TEXT PRIMARY KEY,
      employee_id     TEXT NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
      location_id     TEXT NOT NULL REFERENCES locations(id) ON DELETE CASCADE,
      leave_type      TEXT NOT NULL DEFAULT 'ANNUAL',
      days_requested  REAL NOT NULL,
      start_date      TEXT NOT NULL,
      end_date        TEXT NOT NULL,
      reason          TEXT,
      status          TEXT NOT NULL DEFAULT 'PENDING',  -- PENDING | APPROVED | REJECTED | CANCELLED
      manager_id      TEXT,                             -- who approved/rejected
      manager_note    TEXT,
      -- HCM submission tracking
      hcm_submitted   INTEGER NOT NULL DEFAULT 0,       -- 0=false, 1=true
      hcm_reference   TEXT,                             -- HCM's own request ID
      -- Snapshot of balance at request time (defensive audit)
      balance_at_request REAL,
      hcm_balance_at_approval REAL,                     -- confirmed from HCM before approve
      created_at      TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Sync logs — audit trail of every HCM sync operation
    CREATE TABLE IF NOT EXISTS sync_logs (
      id            TEXT PRIMARY KEY,
      sync_type     TEXT NOT NULL,   -- REALTIME | BATCH | WEBHOOK
      triggered_by  TEXT,            -- request_id or 'scheduled' or 'webhook'
      status        TEXT NOT NULL,   -- SUCCESS | PARTIAL | FAILED
      records_total INTEGER DEFAULT 0,
      records_synced INTEGER DEFAULT 0,
      error_message TEXT,
      payload       TEXT,            -- JSON snapshot for debugging
      started_at    TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at  TEXT
    );

    -- Idempotency keys — prevent double-processing of webhooks
    CREATE TABLE IF NOT EXISTS idempotency_keys (
      key         TEXT PRIMARY KEY,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Indexes for common query patterns
    CREATE INDEX IF NOT EXISTS idx_leave_balances_employee 
      ON leave_balances(employee_id);
    CREATE INDEX IF NOT EXISTS idx_leave_balances_location 
      ON leave_balances(location_id);
    CREATE INDEX IF NOT EXISTS idx_requests_employee 
      ON time_off_requests(employee_id);
    CREATE INDEX IF NOT EXISTS idx_requests_status 
      ON time_off_requests(status);
    CREATE INDEX IF NOT EXISTS idx_sync_logs_type 
      ON sync_logs(sync_type);
  `);
}

export default createDatabase;
