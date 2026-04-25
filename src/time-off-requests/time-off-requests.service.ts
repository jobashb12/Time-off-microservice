// MOST CRITICAL FILE — contains the approval flow with defensive HCM sync.
//
// The key insight: HCM is authoritative but not always reliable.
// Before every approval:
//   1. Fetch fresh balance from HCM (real-time API)
//   2. If HCM is unreachable → fail safe (reject with a retryable error)
//   3. If HCM says balance is insufficient → reject
//   4. Submit to HCM for deduction → if HCM rejects → fail
//   5. Only deduct locally AFTER HCM confirms
//   6. If local deduction fails (version mismatch) → log inconsistency, HCM already deducted
//      so we must also deduct locally to stay consistent (with a compensating write).

import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
  InternalServerErrorException,
} from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE_TOKEN } from '../database/database.module';
import { LeaveBalancesService } from '../leave-balances/leave-balances.service';
import { HcmClient, HcmError } from '../hcm/hcm.client';
import { EmployeesService } from '../employees/employees.service';
import { LocationsService } from '../locations/locations.service';
import { v4 as uuidv4 } from 'uuid';

export type RequestStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'CANCELLED';

export interface TimeOffRequest {
  id: string;
  employee_id: string;
  location_id: string;
  leave_type: string;
  days_requested: number;
  start_date: string;
  end_date: string;
  reason: string | null;
  status: RequestStatus;
  manager_id: string | null;
  manager_note: string | null;
  hcm_submitted: number;
  hcm_reference: string | null;
  balance_at_request: number | null;
  hcm_balance_at_approval: number | null;
  created_at: string;
  updated_at: string;
}

export interface CreateTimeOffRequestDto {
  employeeId: string;
  locationId: string;
  leaveType?: string;
  daysRequested: number;
  startDate: string;
  endDate: string;
  reason?: string;
}

export interface ApproveRejectDto {
  managerId: string;
  note?: string;
}

export interface ApprovalResult {
  request: TimeOffRequest;
  hcmBalanceAtApproval: number;
  warning?: string; // e.g. "HCM balance lower than ReadyOn balance — auto-corrected"
}

@Injectable()
export class TimeOffRequestsService {
  private readonly logger = new Logger(TimeOffRequestsService.name);

  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: Database.Database,
    private readonly balancesService: LeaveBalancesService,
    private readonly hcmClient: HcmClient,
    private readonly employeesService: EmployeesService,
    private readonly locationsService: LocationsService,
  ) {}

  // ─────────────────────────────────────────────────────────────────
  // CREATE REQUEST
  // ─────────────────────────────────────────────────────────────────

  async createRequest(dto: CreateTimeOffRequestDto): Promise<TimeOffRequest> {
    const employee = this.employeesService.findById(dto.employeeId);
    const location = this.locationsService.findById(dto.locationId);
    const leaveType = dto.leaveType || 'ANNUAL';

    if (dto.daysRequested <= 0) {
      throw new BadRequestException('Days requested must be greater than 0');
    }

    // Basic date validation
    const start = new Date(dto.startDate);
    const end = new Date(dto.endDate);
    if (end < start) {
      throw new BadRequestException('End date cannot be before start date');
    }

    // Snapshot local balance at request time (for audit purposes only)
    let balanceAtRequest: number | null = null;
    try {
      const balance = this.balancesService.getBalance(
        dto.employeeId,
        dto.locationId,
        leaveType,
      );
      balanceAtRequest = balance.balance_days;

      // Optimistic local check — we still validate with HCM at approval time
      if (balanceAtRequest < dto.daysRequested) {
        throw new BadRequestException(
          `Insufficient balance. Available: ${balanceAtRequest}, Requested: ${dto.daysRequested}`,
        );
      }
    } catch (err) {
      if (err instanceof NotFoundException) {
        throw new BadRequestException(
          'No leave balance found for this employee+location combination',
        );
      }
      throw err;
    }

    const id = uuidv4();
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO time_off_requests 
         (id, employee_id, location_id, leave_type, days_requested, start_date, end_date, reason, balance_at_request, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        dto.employeeId,
        dto.locationId,
        leaveType,
        dto.daysRequested,
        dto.startDate,
        dto.endDate,
        dto.reason || null,
        balanceAtRequest,
        now,
        now,
      );

    this.logger.log(
      `Created time-off request ${id} for employee ${dto.employeeId}`,
    );
    return this.findById(id);
  }

  // ─────────────────────────────────────────────────────────────────
  // APPROVE REQUEST — Most complex and critical path
  // ─────────────────────────────────────────────────────────────────

  async approveRequest(
    requestId: string,
    dto: ApproveRejectDto,
  ): Promise<ApprovalResult> {
    const request = this.findById(requestId);
    this.assertStatus(request, 'PENDING', 'approve');

    const employee = this.employeesService.findById(request.employee_id);
    const location = this.locationsService.findById(request.location_id);

    let warning: string | undefined;

    // ── STEP 1: Fetch fresh balance from HCM (defensive, authoritative check) ──
    this.logger.log(
      `Fetching HCM balance for request ${requestId} before approval`,
    );

    let hcmBalance: number;
    try {
      const hcmData = await this.hcmClient.getBalance(
        employee.hcm_id,
        location.code,
        request.leave_type,
      );

      if (!hcmData) {
        throw new BadRequestException(
          'Employee+location combination not found in HCM. Cannot approve.',
        );
      }

      hcmBalance = hcmData.balanceDays;
    } catch (err) {
      if (err instanceof HcmError) {
        if (err.isRetryable) {
          throw new InternalServerErrorException(
            `HCM is temporarily unavailable. Please retry. (${err.message})`,
          );
        }
        throw new BadRequestException(`HCM error: ${err.message}`);
      }
      // Non-HCM error — re-throw
      throw err;
    }

    // ── STEP 2: Validate against HCM balance (HCM is authoritative) ──
    if (hcmBalance < request.days_requested) {
      this.logger.warn(
        `HCM balance (${hcmBalance}) insufficient for request ${requestId} (${request.days_requested} days needed)`,
      );
      // Auto-correct our local balance to match HCM
      this.balancesService.upsertBalance({
        employeeId: request.employee_id,
        locationId: request.location_id,
        leaveType: request.leave_type,
        balanceDays: hcmBalance,
      });
      // Reject the request
      await this.rejectRequest(requestId, {
        managerId: dto.managerId,
        note: `Auto-rejected: HCM balance (${hcmBalance} days) insufficient for ${request.days_requested} days requested`,
      });
      throw new BadRequestException(
        `Insufficient balance in HCM. Available: ${hcmBalance}, Requested: ${request.days_requested}`,
      );
    }

    // Check if local balance diverged from HCM (e.g., anniversary bonus happened)
    const localBalance = this.balancesService.getBalance(
      request.employee_id,
      request.location_id,
      request.leave_type,
    );

    if (Math.abs(localBalance.balance_days - hcmBalance) > 0.01) {
      this.logger.warn(
        `Balance divergence detected for employee ${request.employee_id}: ` +
          `ReadyOn=${localBalance.balance_days}, HCM=${hcmBalance}. Auto-correcting.`,
      );
      warning = `Balance was updated from ${localBalance.balance_days} to ${hcmBalance} days (HCM sync)`;
      // Sync local to HCM
      this.balancesService.upsertBalance({
        employeeId: request.employee_id,
        locationId: request.location_id,
        leaveType: request.leave_type,
        balanceDays: hcmBalance,
      });
    }

    // ── STEP 3: Submit to HCM for deduction ──
    this.logger.log(`Submitting request ${requestId} to HCM for deduction`);
    const hcmResult = await this.hcmClient.submitRequest({
      employeeHcmId: employee.hcm_id,
      locationCode: location.code,
      leaveType: request.leave_type,
      daysRequested: request.days_requested,
      startDate: request.start_date,
      endDate: request.end_date,
      requestId: request.id,
    });

    if (!hcmResult.success) {
      this.logger.warn(
        `HCM rejected request ${requestId}: ${hcmResult.errorMessage}`,
      );
      throw new BadRequestException(
        `HCM rejected the time-off submission: ${hcmResult.errorMessage}`,
      );
    }

    // ── STEP 4: Deduct locally (optimistic concurrency) ──
    const freshBalance = this.balancesService.getBalance(
      request.employee_id,
      request.location_id,
      request.leave_type,
    );

    const deducted = this.balancesService.deductBalance(
      request.employee_id,
      request.location_id,
      request.leave_type,
      request.days_requested,
      freshBalance.version,
    );

    if (!deducted) {
      // Concurrent modification — HCM already deducted, we must still deduct locally
      this.logger.error(
        `Concurrent modification on balance for employee ${request.employee_id}. ` +
          `HCM deducted ${request.days_requested} days. Forcing local deduction to stay consistent.`,
      );
      // Force deduction regardless of version
      this.db
        .prepare(
          `UPDATE leave_balances SET balance_days = balance_days - ?, version = version + 1
           WHERE employee_id = ? AND location_id = ? AND leave_type = ?`,
        )
        .run(
          request.days_requested,
          request.employee_id,
          request.location_id,
          request.leave_type,
        );
      warning =
        (warning || '') +
        ' Warning: concurrent modification detected — balance was force-corrected.';
    }

    // ── STEP 5: Update request status ──
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE time_off_requests 
         SET status = 'APPROVED', manager_id = ?, manager_note = ?, 
             hcm_submitted = 1, hcm_reference = ?, hcm_balance_at_approval = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        dto.managerId,
        dto.note || null,
        hcmResult.hcmReference || null,
        hcmBalance,
        now,
        requestId,
      );

    this.logger.log(
      `Request ${requestId} approved. HCM ref: ${hcmResult.hcmReference}`,
    );

    return {
      request: this.findById(requestId),
      hcmBalanceAtApproval: hcmBalance,
      warning,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // REJECT REQUEST
  // ─────────────────────────────────────────────────────────────────

  async rejectRequest(
    requestId: string,
    dto: ApproveRejectDto,
  ): Promise<TimeOffRequest> {
    const request = this.findById(requestId);
    this.assertStatus(request, 'PENDING', 'reject');

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE time_off_requests 
         SET status = 'REJECTED', manager_id = ?, manager_note = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(dto.managerId, dto.note || null, now, requestId);

    this.logger.log(
      `Request ${requestId} rejected by manager ${dto.managerId}`,
    );
    return this.findById(requestId);
  }

  // ─────────────────────────────────────────────────────────────────
  // CANCEL REQUEST
  // ─────────────────────────────────────────────────────────────────

  async cancelRequest(requestId: string): Promise<TimeOffRequest> {
    const request = this.findById(requestId);

    if (!['PENDING', 'APPROVED'].includes(request.status)) {
      throw new BadRequestException(
        `Cannot cancel a ${request.status} request`,
      );
    }

    // If it was approved, restore the balance
    if (request.status === 'APPROVED') {
      this.balancesService.restoreBalance(
        request.employee_id,
        request.location_id,
        request.leave_type,
        request.days_requested,
      );
    }

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE time_off_requests SET status = 'CANCELLED', updated_at = ? WHERE id = ?`,
      )
      .run(now, requestId);

    return this.findById(requestId);
  }

  // ─────────────────────────────────────────────────────────────────
  // QUERIES
  // ─────────────────────────────────────────────────────────────────

  findById(id: string): TimeOffRequest {
    const request = this.db
      .prepare('SELECT * FROM time_off_requests WHERE id = ?')
      .get(id) as TimeOffRequest;

    if (!request) {
      throw new NotFoundException(`Time-off request ${id} not found`);
    }
    return request;
  }

  findByEmployee(employeeId: string, status?: RequestStatus): TimeOffRequest[] {
    if (status) {
      return this.db
        .prepare(
          'SELECT * FROM time_off_requests WHERE employee_id = ? AND status = ? ORDER BY created_at DESC',
        )
        .all(employeeId, status) as TimeOffRequest[];
    }
    return this.db
      .prepare(
        'SELECT * FROM time_off_requests WHERE employee_id = ? ORDER BY created_at DESC',
      )
      .all(employeeId) as TimeOffRequest[];
  }

  findPending(): TimeOffRequest[] {
    return this.db
      .prepare(
        "SELECT * FROM time_off_requests WHERE status = 'PENDING' ORDER BY created_at ASC",
      )
      .all() as TimeOffRequest[];
  }

  // ─────────────────────────────────────────────────────────────────
  // HELPERS
  // ─────────────────────────────────────────────────────────────────

  private assertStatus(
    request: TimeOffRequest,
    expected: RequestStatus,
    action: string,
  ): void {
    if (request.status !== expected) {
      throw new ConflictException(
        `Cannot ${action} a request with status '${request.status}'. Expected '${expected}'.`,
      );
    }
  }
}
