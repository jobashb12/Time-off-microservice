// Tests the most critical service — approval flow with defensive HCM sync.
// HCM client is mocked to simulate all failure modes.

import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { TimeOffRequestsService } from '../../src/time-off-requests/time-off-requests.service';
import { LeaveBalancesService } from '../../src/leave-balances/leave-balances.service';
import { HcmClient, HcmError } from '../../src/hcm/hcm.client';
import { EmployeesService } from '../../src/employees/employees.service';
import { LocationsService } from '../../src/locations/locations.service';
import { DATABASE_TOKEN } from '../../src/database/database.module';
import { createTestDatabase, seedTestData } from '../helpers/test-db';
import Database from 'better-sqlite3';

// ── Mock HCM Client factory ──────────────────────────────────────
function makeMockHcmClient(overrides: Partial<HcmClient> = {}): HcmClient {
  return {
    getBalance: jest.fn().mockResolvedValue({
      employeeId: 'HCM-EMP-001',
      locationId: 'loc-lhr',
      leaveType: 'ANNUAL',
      balanceDays: 10,
      asOf: new Date().toISOString(),
    }),
    submitRequest: jest.fn().mockResolvedValue({
      success: true,
      hcmReference: 'HCM-REF-123',
    }),
    getBatchBalances: jest.fn().mockResolvedValue([]),
    ...overrides,
  } as unknown as HcmClient;
}

describe('TimeOffRequestsService (Unit)', () => {
  let service: TimeOffRequestsService;
  let db: Database.Database;
  let hcmClient: HcmClient;
  let balancesService: LeaveBalancesService;

  beforeEach(async () => {
    db = createTestDatabase();
    seedTestData(db);
    hcmClient = makeMockHcmClient();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        TimeOffRequestsService,
        LeaveBalancesService,
        EmployeesService,
        LocationsService,
        { provide: DATABASE_TOKEN, useValue: db },
        { provide: HcmClient, useValue: hcmClient },
      ],
    }).compile();

    service = module.get<TimeOffRequestsService>(TimeOffRequestsService);
    balancesService = module.get<LeaveBalancesService>(LeaveBalancesService);
  });

  afterEach(() => db.close());

  // ─────────────────────────────────────────────────────────────────
  // CREATE REQUEST
  // ─────────────────────────────────────────────────────────────────

  describe('createRequest', () => {
    it('creates a PENDING request with correct data', async () => {
      const request = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      expect(request.status).toBe('PENDING');
      expect(request.days_requested).toBe(3);
      expect(request.employee_id).toBe('emp-001');
      expect(request.leave_type).toBe('ANNUAL');
    });

    it('snapshots balance at request time', async () => {
      const request = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      expect(request.balance_at_request).toBe(10);
    });

    it('rejects if employee does not exist', async () => {
      await expect(
        service.createRequest({
          employeeId: 'emp-nonexistent',
          locationId: 'loc-lhr',
          daysRequested: 3,
          startDate: '2025-06-01',
          endDate: '2025-06-03',
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('rejects if employee has insufficient LOCAL balance', async () => {
      await expect(
        service.createRequest({
          employeeId: 'emp-001',
          locationId: 'loc-lhr',
          daysRequested: 99,
          startDate: '2025-06-01',
          endDate: '2025-06-30',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects if days requested is zero or negative', async () => {
      await expect(
        service.createRequest({
          employeeId: 'emp-001',
          locationId: 'loc-lhr',
          daysRequested: 0,
          startDate: '2025-06-01',
          endDate: '2025-06-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects if end date is before start date', async () => {
      await expect(
        service.createRequest({
          employeeId: 'emp-001',
          locationId: 'loc-lhr',
          daysRequested: 2,
          startDate: '2025-06-10',
          endDate: '2025-06-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects if no balance exists for employee+location combo', async () => {
      // emp-001 has no balance at loc-dxb for SICK leave
      await expect(
        service.createRequest({
          employeeId: 'emp-001',
          locationId: 'loc-dxb',
          leaveType: 'SICK',
          daysRequested: 1,
          startDate: '2025-06-01',
          endDate: '2025-06-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // APPROVE REQUEST — Critical path
  // ─────────────────────────────────────────────────────────────────

  describe('approveRequest', () => {
    let requestId: string;

    beforeEach(async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      requestId = req.id;
    });

    it('successfully approves when HCM confirms sufficient balance', async () => {
      const result = await service.approveRequest(requestId, {
        managerId: 'mgr-001',
      });
      expect(result.request.status).toBe('APPROVED');
      expect(result.request.hcm_reference).toBe('HCM-REF-123');
      expect(result.hcmBalanceAtApproval).toBe(10);
    });

    it('fetches fresh HCM balance before approving (always calls HCM)', async () => {
      await service.approveRequest(requestId, { managerId: 'mgr-001' });
      expect(hcmClient.getBalance).toHaveBeenCalledWith(
        'HCM-EMP-001',
        'LHR',
        'ANNUAL',
      );
    });

    it('deducts balance locally after HCM approval', async () => {
      await service.approveRequest(requestId, { managerId: 'mgr-001' });
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(7); // 10 - 3
    });

    it('stores HCM balance at approval time in request record', async () => {
      const result = await service.approveRequest(requestId, {
        managerId: 'mgr-001',
      });
      expect(result.request.hcm_balance_at_approval).toBe(10);
    });

    // ── DEFENSIVE TESTS ─────────────────────────────────────────────

    it('[DEFENSIVE] rejects when HCM balance is insufficient (even if local shows enough)', async () => {
      // HCM says balance is only 1 day — even though local shows 10
      (hcmClient.getBalance as jest.Mock).mockResolvedValueOnce({
        employeeId: 'HCM-EMP-001',
        locationCode: 'LHR',
        leaveType: 'ANNUAL',
        balanceDays: 1, // Only 1 day in HCM, but we requested 3
        asOf: new Date().toISOString(),
      });

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('[DEFENSIVE] auto-corrects local balance when HCM shows different value (anniversary bonus)', async () => {
      // Simulate: anniversary bonus added 5 days in HCM, ReadyOn doesn't know yet
      (hcmClient.getBalance as jest.Mock).mockResolvedValueOnce({
        employeeId: 'HCM-EMP-001',
        locationCode: 'LHR',
        leaveType: 'ANNUAL',
        balanceDays: 15, // HCM has 15, ReadyOn has 10
        asOf: new Date().toISOString(),
      });

      const result = await service.approveRequest(requestId, {
        managerId: 'mgr-001',
      });
      // Should approve (15 >= 3), should warn about divergence, local balance should now be 12 (15-3)
      expect(result.request.status).toBe('APPROVED');
      expect(result.warning).toBeDefined();
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(12); // 15 - 3
    });

    it('[DEFENSIVE] throws retryable error when HCM is unreachable (does not approve)', async () => {
      (hcmClient.getBalance as jest.Mock).mockRejectedValueOnce(
        new HcmError('NETWORK_ERROR', 'Connection refused', true),
      );

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(InternalServerErrorException);

      // Request must still be PENDING — not approved
      const req = service.findById(requestId);
      expect(req.status).toBe('PENDING');
    });

    it('[DEFENSIVE] rejects when HCM submission fails (even after balance check passes)', async () => {
      (hcmClient.submitRequest as jest.Mock).mockResolvedValueOnce({
        success: false,
        errorCode: 'INSUFFICIENT_BALANCE',
        errorMessage: 'HCM rejected: balance too low',
      });

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(BadRequestException);

      // Balance must NOT be deducted
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(10);
    });

    it('[DEFENSIVE] handles case where HCM returns null (employee not in HCM)', async () => {
      (hcmClient.getBalance as jest.Mock).mockResolvedValueOnce(null);

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects if request is already APPROVED (idempotency)', async () => {
      await service.approveRequest(requestId, { managerId: 'mgr-001' });

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(ConflictException);
    });

    it('rejects if request is REJECTED (cannot approve rejected request)', async () => {
      await service.rejectRequest(requestId, { managerId: 'mgr-001' });

      await expect(
        service.approveRequest(requestId, { managerId: 'mgr-001' }),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // REJECT REQUEST
  // ─────────────────────────────────────────────────────────────────

  describe('rejectRequest', () => {
    it('sets status to REJECTED', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      const rejected = await service.rejectRequest(req.id, {
        managerId: 'mgr-001',
        note: 'Too busy period',
      });
      expect(rejected.status).toBe('REJECTED');
      expect(rejected.manager_note).toBe('Too busy period');
    });

    it('does NOT deduct balance when rejecting', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      await service.rejectRequest(req.id, { managerId: 'mgr-001' });
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(10); // unchanged
    });

    it('cannot reject an already approved request', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      await service.approveRequest(req.id, { managerId: 'mgr-001' });

      await expect(
        service.rejectRequest(req.id, { managerId: 'mgr-001' }),
      ).rejects.toThrow(ConflictException);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // CANCEL REQUEST
  // ─────────────────────────────────────────────────────────────────

  describe('cancelRequest', () => {
    it('cancels a PENDING request without restoring balance (nothing was deducted)', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      const cancelled = await service.cancelRequest(req.id);
      expect(cancelled.status).toBe('CANCELLED');
      // Balance unchanged (was never deducted)
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(10);
    });

    it('cancels an APPROVED request AND restores balance', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      await service.approveRequest(req.id, { managerId: 'mgr-001' });
      // Balance is now 7
      await service.cancelRequest(req.id);
      // Balance should be restored to 10
      const balance = balancesService.getBalance(
        'emp-001',
        'loc-lhr',
        'ANNUAL',
      );
      expect(balance.balance_days).toBe(10);
    });

    it('cannot cancel an already REJECTED request', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 3,
        startDate: '2025-06-01',
        endDate: '2025-06-03',
      });
      await service.rejectRequest(req.id, { managerId: 'mgr-001' });
      await expect(service.cancelRequest(req.id)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // ZERO BALANCE EDGE CASE
  // ─────────────────────────────────────────────────────────────────

  describe('zero balance edge cases', () => {
    it('employee with zero balance cannot create request', async () => {
      // emp-003 has 0 balance at LHR
      await expect(
        service.createRequest({
          employeeId: 'emp-003',
          locationId: 'loc-lhr',
          daysRequested: 1,
          startDate: '2025-06-01',
          endDate: '2025-06-01',
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // FINDBYEMPLOYEE QUERY
  // ─────────────────────────────────────────────────────────────────

  describe('findByEmployee', () => {
    it('returns all requests for an employee', async () => {
      await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 1,
        startDate: '2025-06-01',
        endDate: '2025-06-01',
      });
      await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 2,
        startDate: '2025-07-01',
        endDate: '2025-07-02',
      });
      const requests = service.findByEmployee('emp-001');
      expect(requests).toHaveLength(2);
    });

    it('filters by status correctly', async () => {
      const req = await service.createRequest({
        employeeId: 'emp-001',
        locationId: 'loc-lhr',
        daysRequested: 1,
        startDate: '2025-06-01',
        endDate: '2025-06-01',
      });
      await service.approveRequest(req.id, { managerId: 'mgr-001' });

      const pending = service.findByEmployee('emp-001', 'PENDING');
      const approved = service.findByEmployee('emp-001', 'APPROVED');
      expect(pending).toHaveLength(0);
      expect(approved).toHaveLength(1);
    });
  });
});
