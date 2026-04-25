import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';
import { LeaveBalancesService } from '../../src/leave-balances/leave-balances.service';
import { DATABASE_TOKEN } from '../../src/database/database.module';
import { createTestDatabase, seedTestData } from '../helpers/test-db';
import Database from 'better-sqlite3';

describe('LeaveBalancesService (Unit)', () => {
  let service: LeaveBalancesService;
  let db: Database.Database;

  beforeEach(async () => {
    db = createTestDatabase();
    seedTestData(db);

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        LeaveBalancesService,
        { provide: DATABASE_TOKEN, useValue: db },
      ],
    }).compile();

    service = module.get<LeaveBalancesService>(LeaveBalancesService);
  });

  afterEach(() => db.close());

  // ── getBalance ──────────────────────────────────────────────────

  describe('getBalance', () => {
    it('returns the correct balance for employee+location', () => {
      const balance = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(balance.balance_days).toBe(10);
      expect(balance.employee_id).toBe('emp-001');
      expect(balance.location_id).toBe('loc-lhr');
    });

    it('returns different balance for different location (same employee)', () => {
      const lhr = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      const dxb = service.getBalance('emp-001', 'loc-dxb', 'ANNUAL');
      expect(lhr.balance_days).toBe(10);
      expect(dxb.balance_days).toBe(5);
    });

    it('returns different balance for different leave type', () => {
      const annual = service.getBalance('emp-002', 'loc-lhr', 'ANNUAL');
      const sick = service.getBalance('emp-002', 'loc-lhr', 'SICK');
      expect(annual.balance_days).toBe(8);
      expect(sick.balance_days).toBe(6);
    });

    it('defaults to ANNUAL leave type', () => {
      const balance = service.getBalance('emp-001', 'loc-lhr');
      expect(balance.leave_type).toBe('ANNUAL');
    });

    it('throws NotFoundException for unknown employee+location', () => {
      expect(() => service.getBalance('emp-999', 'loc-lhr', 'ANNUAL')).toThrow(
        NotFoundException,
      );
    });
  });

  // ── getEmployeeBalances ─────────────────────────────────────────

  describe('getEmployeeBalances', () => {
    it('returns all balances for an employee across locations and types', () => {
      const balances = service.getEmployeeBalances('emp-001');
      expect(balances).toHaveLength(2); // LHR ANNUAL + DXB ANNUAL
    });

    it('returns balances including different leave types', () => {
      const balances = service.getEmployeeBalances('emp-002');
      expect(balances).toHaveLength(2); // LHR ANNUAL + LHR SICK
      const types = balances.map((b) => b.leave_type);
      expect(types).toContain('ANNUAL');
      expect(types).toContain('SICK');
    });

    it('returns empty array for employee with no balances', () => {
      const balances = service.getEmployeeBalances('emp-nonexistent');
      expect(balances).toHaveLength(0);
    });
  });

  // ── upsertBalance ───────────────────────────────────────────────

  describe('upsertBalance', () => {
    it('updates existing balance correctly', () => {
      service.upsertBalance({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        balanceDays: 15,
      });
      const updated = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(updated.balance_days).toBe(15);
    });

    it('increments version on update (for optimistic concurrency)', () => {
      const before = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      service.upsertBalance({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        balanceDays: 20,
      });
      const after = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(after.version).toBe(before.version + 1);
    });

    it('creates new balance if none exists', () => {
      service.upsertBalance({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        leaveType: 'UNPAID',
        balanceDays: 3,
      });
      const balance = service.getBalance('emp-001', 'loc-lhr', 'UNPAID');
      expect(balance.balance_days).toBe(3);
    });

    it('sets last_synced_at on upsert', () => {
      service.upsertBalance({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        balanceDays: 10,
      });
      const balance = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(balance.last_synced_at).not.toBeNull();
    });
  });

  // ── deductBalance ───────────────────────────────────────────────

  describe('deductBalance', () => {
    it('deducts days from balance successfully', () => {
      const before = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      const result = service.deductBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
        3,
        before.version,
      );
      expect(result).toBe(true);
      const after = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(after.balance_days).toBe(7);
    });

    it('returns false if version mismatch (concurrent modification)', () => {
      const result = service.deductBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
        3,
        999,
      );
      expect(result).toBe(false);
      // Balance should be unchanged
      const balance = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(balance.balance_days).toBe(10);
    });

    it('returns false if insufficient balance (prevents negative balance)', () => {
      const before = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      const result = service.deductBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
        999,
        before.version,
      );
      expect(result).toBe(false);
    });

    it('allows deducting exact remaining balance (zero left)', () => {
      const before = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      const result = service.deductBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
        10,
        before.version,
      );
      expect(result).toBe(true);
      const after = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(after.balance_days).toBe(0);
    });
  });

  // ── restoreBalance ──────────────────────────────────────────────

  describe('restoreBalance', () => {
    it('restores deducted days when request is cancelled', () => {
      const before = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      service.deductBalance('emp-001', 'loc-lhr', 'ANNUAL', 3, before.version);
      service.restoreBalance('emp-001', 'loc-lhr', 'ANNUAL', 3);
      const after = service.getBalance('emp-001', 'loc-lhr', 'ANNUAL');
      expect(after.balance_days).toBe(10);
    });
  });
});
