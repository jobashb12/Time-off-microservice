import { Test, TestingModule } from '@nestjs/testing';
import { BadRequestException } from '@nestjs/common';
import { SyncService } from '../../src/sync/sync.service';
import { LeaveBalancesService } from '../../src/leave-balances/leave-balances.service';
import { HcmClient } from '../../src/hcm/hcm.client';
import { EmployeesService } from '../../src/employees/employees.service';
import { LocationsService } from '../../src/locations/locations.service';
import { DATABASE_TOKEN } from '../../src/database/database.module';
import { createTestDatabase, seedTestData } from '../helpers/test-db';
import Database from 'better-sqlite3';

describe('SyncService (Unit)', () => {
  let service: SyncService;
  let db: Database.Database;
  let hcmClient: HcmClient;
  let balancesService: LeaveBalancesService;

  const mockHcmClient = {
    getBalance: jest.fn(),
    submitRequest: jest.fn(),
    getBatchBalances: jest.fn(),
  };

  beforeEach(async () => {
    db = createTestDatabase();
    seedTestData(db);
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SyncService,
        LeaveBalancesService,
        EmployeesService,
        LocationsService,
        { provide: DATABASE_TOKEN, useValue: db },
        { provide: HcmClient, useValue: mockHcmClient },
      ],
    }).compile();

    service = module.get<SyncService>(SyncService);
    balancesService = module.get<LeaveBalancesService>(LeaveBalancesService);
  });

  afterEach(() => db.close());

  // ─────────────────────────────────────────────────────────────────
  // BATCH SYNC
  // ─────────────────────────────────────────────────────────────────

  describe('runBatchSync', () => {
    it('syncs all records from HCM successfully', async () => {
      mockHcmClient.getBatchBalances.mockResolvedValue([
        {
          employeeHcmId: 'HCM-EMP-001',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 12,
          asOf: new Date().toISOString(),
        },
        {
          employeeHcmId: 'HCM-EMP-002',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 9,
          asOf: new Date().toISOString(),
        },
      ]);

      const result = await service.runBatchSync();

      expect(result.status).toBe('SUCCESS');
      expect(result.recordsTotal).toBe(2);
      expect(result.recordsSynced).toBe(2);
      expect(result.errors).toHaveLength(0);
    });

    it('updates local balances to match HCM (anniversary bonus scenario)', async () => {
      // HCM shows emp-001 now has 15 days (was 10, got 5 anniversary bonus)
      mockHcmClient.getBatchBalances.mockResolvedValue([
        {
          employeeHcmId: 'HCM-EMP-001',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 15,
          asOf: new Date().toISOString(),
        },
      ]);

      await service.runBatchSync();

      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(15);
    });

    it('returns FAILED status when HCM is unreachable', async () => {
      mockHcmClient.getBatchBalances.mockRejectedValue(
        new Error('Connection refused'),
      );

      const result = await service.runBatchSync();

      expect(result.status).toBe('FAILED');
      expect(result.recordsSynced).toBe(0);
    });

    it('returns PARTIAL status when some records fail to sync', async () => {
      mockHcmClient.getBatchBalances.mockResolvedValue([
        {
          employeeHcmId: 'HCM-EMP-001',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 12,
          asOf: new Date().toISOString(),
        },
        {
          employeeHcmId: 'HCM-EMP-UNKNOWN',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 5,
          asOf: new Date().toISOString(),
        }, // unknown
      ]);

      const result = await service.runBatchSync();

      expect(result.status).toBe('PARTIAL');
      expect(result.recordsSynced).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toContain('HCM-EMP-UNKNOWN');
    });

    it('handles unknown location codes gracefully without crashing', async () => {
      mockHcmClient.getBatchBalances.mockResolvedValue([
        {
          employeeHcmId: 'HCM-EMP-001',
          locationCode: 'UNKNOWN-LOC',
          leaveType: 'ANNUAL',
          balanceDays: 5,
          asOf: new Date().toISOString(),
        },
      ]);

      const result = await service.runBatchSync();

      expect(result.status).toBe('FAILED'); // 0 synced, 1 error
      expect(result.errors[0]).toContain('UNKNOWN-LOC');
    });

    it('creates a sync log entry for every run', async () => {
      mockHcmClient.getBatchBalances.mockResolvedValue([]);

      await service.runBatchSync();

      const logs = service.getSyncLogs(10);
      expect(logs).toHaveLength(1);
      expect(logs[0].sync_type).toBe('BATCH');
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // WEBHOOK
  // ─────────────────────────────────────────────────────────────────

  describe('handleWebhook', () => {
    const validPayload = {
      idempotencyKey: 'idem-key-001',
      employeeHcmId: 'HCM-EMP-001',
      locationCode: 'LHR',
      leaveType: 'ANNUAL',
      newBalance: 15,
      reason: 'ANNIVERSARY_BONUS',
      asOf: new Date().toISOString(),
    };

    it('processes webhook and updates balance', async () => {
      const result = await service.handleWebhook(validPayload);

      expect(result.processed).toBe(true);
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(15);
    });

    it('ignores duplicate webhook (idempotency)', async () => {
      await service.handleWebhook(validPayload);
      const result = await service.handleWebhook(validPayload); // same key

      expect(result.processed).toBe(false);
      expect(result.message).toContain('Already processed');
    });

    it('processes two webhooks with different idempotency keys', async () => {
      await service.handleWebhook({
        ...validPayload,
        idempotencyKey: 'key-1',
        newBalance: 15,
      });
      await service.handleWebhook({
        ...validPayload,
        idempotencyKey: 'key-2',
        newBalance: 20,
      });

      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(20); // latest wins
    });

    it('throws if HCM employee ID is unknown', async () => {
      await expect(
        service.handleWebhook({
          ...validPayload,
          employeeHcmId: 'HCM-UNKNOWN',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws if location code is unknown', async () => {
      await expect(
        service.handleWebhook({ ...validPayload, locationCode: 'UNKNOWN' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('creates sync log entry for successful webhook', async () => {
      await service.handleWebhook(validPayload);
      const logs = service.getSyncLogs(10);
      const webhookLog = logs.find((l) => l.sync_type === 'WEBHOOK');
      expect(webhookLog).toBeDefined();
      expect(webhookLog.status).toBe('SUCCESS');
    });

    it('creates FAILED sync log entry when webhook processing fails', async () => {
      await expect(
        service.handleWebhook({ ...validPayload, employeeHcmId: 'UNKNOWN' }),
      ).rejects.toThrow();

      const logs = service.getSyncLogs(10);
      const failedLog = logs.find(
        (l) => l.sync_type === 'WEBHOOK' && l.status === 'FAILED',
      );
      expect(failedLog).toBeDefined();
    });
  });
});
