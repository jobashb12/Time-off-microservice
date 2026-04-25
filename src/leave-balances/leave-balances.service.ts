// Core balance management. Handles local cache + HCM sync.

import {
  Injectable,
  Inject,
  NotFoundException,
  Logger,
  ConflictException,
} from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE_TOKEN } from '../database/database.module';
import { v4 as uuidv4 } from 'uuid';

export interface LeaveBalance {
  id: string;
  employee_id: string;
  location_id: string;
  leave_type: string;
  balance_days: number;
  last_synced_at: string | null;
  version: number;
}

export interface UpsertBalanceDto {
  employeeId: string;
  locationId: string;
  leaveType?: string;
  balanceDays: number;
}

@Injectable()
export class LeaveBalancesService {
  private readonly logger = new Logger(LeaveBalancesService.name);

  constructor(@Inject(DATABASE_TOKEN) private readonly db: Database.Database) {}

  /**
   * Get balance for a specific employee + location + leave type.
   */
  getBalance(
    employeeId: string,
    locationId: string,
    leaveType = 'ANNUAL',
  ): LeaveBalance {
    const balance = this.db
      .prepare(
        'SELECT * FROM leave_balances WHERE employee_id = ? AND location_id = ? AND leave_type = ?',
      )
      .get(employeeId, locationId, leaveType) as LeaveBalance;

    if (!balance) {
      throw new NotFoundException(
        `No balance found for employee ${employeeId} at location ${locationId}`,
      );
    }
    return balance;
  }

  /**
   * Get all balances for an employee (across all locations).
   */
  getEmployeeBalances(employeeId: string): LeaveBalance[] {
    return this.db
      .prepare('SELECT * FROM leave_balances WHERE employee_id = ?')
      .all(employeeId) as LeaveBalance[];
  }

  /**
   * Upsert balance — used by sync operations.
   * Uses optimistic version increment for audit trail.
   */
  upsertBalance(dto: UpsertBalanceDto): LeaveBalance {
    const leaveType = dto.leaveType || 'ANNUAL';
    const now = new Date().toISOString();

    const existing = this.db
      .prepare(
        'SELECT * FROM leave_balances WHERE employee_id = ? AND location_id = ? AND leave_type = ?',
      )
      .get(dto.employeeId, dto.locationId, leaveType) as
      | LeaveBalance
      | undefined;

    if (existing) {
      this.db
        .prepare(
          `UPDATE leave_balances 
           SET balance_days = ?, last_synced_at = ?, version = version + 1
           WHERE employee_id = ? AND location_id = ? AND leave_type = ?`,
        )
        .run(dto.balanceDays, now, dto.employeeId, dto.locationId, leaveType);
    } else {
      const id = uuidv4();
      this.db
        .prepare(
          `INSERT INTO leave_balances (id, employee_id, location_id, leave_type, balance_days, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          dto.employeeId,
          dto.locationId,
          leaveType,
          dto.balanceDays,
          now,
        );
    }

    return this.getBalance(dto.employeeId, dto.locationId, leaveType);
  }

  /**
   * Deduct days from balance — called ONLY after successful HCM approval.
   * Uses version check for optimistic concurrency control.
   * Returns false if version mismatch (concurrent modification detected).
   */
  deductBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
    days: number,
    expectedVersion: number,
  ): boolean {
    const result = this.db
      .prepare(
        `UPDATE leave_balances 
         SET balance_days = balance_days - ?, version = version + 1
         WHERE employee_id = ? AND location_id = ? AND leave_type = ? 
           AND version = ? AND balance_days >= ?`,
      )
      .run(days, employeeId, locationId, leaveType, expectedVersion, days);

    return result.changes === 1;
  }

  /**
   * Restore days to balance — called when a request is cancelled after approval.
   */
  restoreBalance(
    employeeId: string,
    locationId: string,
    leaveType: string,
    days: number,
  ): void {
    this.db
      .prepare(
        `UPDATE leave_balances 
         SET balance_days = balance_days + ?, version = version + 1
         WHERE employee_id = ? AND location_id = ? AND leave_type = ?`,
      )
      .run(days, employeeId, locationId, leaveType);
  }
}
