// Creates an in-memory SQLite DB for each test suite — fast, isolated, no cleanup needed.

import Database from 'better-sqlite3';
import { createDatabase } from '../../src/database/database';

export function createTestDatabase(): Database.Database {
  return createDatabase(':memory:');
}

export function seedTestData(db: Database.Database) {
  // Employees
  db.prepare(
    `INSERT INTO employees (id, name, email, hcm_id) VALUES
    ('emp-001', 'Ahmed Khan', 'ahmed@company.com', 'HCM-EMP-001'),
    ('emp-002', 'Sara Ali', 'sara@company.com', 'HCM-EMP-002'),
    ('emp-003', 'Bilal Raza', 'bilal@company.com', 'HCM-EMP-003')
  `,
  ).run();

  // Locations
  db.prepare(
    `INSERT INTO locations (id, name, code) VALUES
    ('loc-lhr', 'Lahore Office', 'LHR'),
    ('loc-dxb', 'Dubai Office', 'DXB')
  `,
  ).run();

  // Leave balances
  db.prepare(
    `INSERT INTO leave_balances (id, employee_id, location_id, leave_type, balance_days, last_synced_at) VALUES
    ('bal-001', 'emp-001', 'loc-lhr', 'ANNUAL', 10, datetime('now')),
    ('bal-002', 'emp-001', 'loc-dxb', 'ANNUAL', 5, datetime('now')),
    ('bal-003', 'emp-002', 'loc-lhr', 'ANNUAL', 8, datetime('now')),
    ('bal-004', 'emp-002', 'loc-lhr', 'SICK', 6, datetime('now')),
    ('bal-005', 'emp-003', 'loc-lhr', 'ANNUAL', 0, datetime('now'))
  `,
  ).run();
}
