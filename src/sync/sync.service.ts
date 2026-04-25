// Handles two sync modes:
//   1. BATCH  — we pull all balances from HCM (scheduled or manual trigger)
//   2. WEBHOOK — HCM pushes balance updates to us (real-time, event-driven)

import {
  Injectable,
  Inject,
  Logger,
  BadRequestException,
} from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE_TOKEN } from '../database/database.module';
import { HcmClient } from '../hcm/hcm.client';
import { LeaveBalancesService } from '../leave-balances/leave-balances.service';
import { EmployeesService } from '../employees/employees.service';
import { LocationsService } from '../locations/locations.service';
import { v4 as uuidv4 } from 'uuid';

export interface WebhookPayload {
  idempotencyKey: string; // HCM must send this; we use it to prevent duplicate processing
  employeeHcmId: string;
  locationCode: string;
  leaveType: string;
  newBalance: number;
  reason: string; // e.g. "ANNIVERSARY_BONUS", "YEAR_RESET", "MANUAL_ADJUSTMENT"
  asOf: string; // ISO timestamp
}

export interface SyncResult {
  syncId: string;
  syncType: string;
  status: string;
  recordsTotal: number;
  recordsSynced: number;
  errors: string[];
  startedAt: string;
  completedAt: string;
}

@Injectable()
export class SyncService {
  private readonly logger = new Logger(SyncService.name);

  constructor(
    @Inject(DATABASE_TOKEN) private readonly db: Database.Database,
    private readonly hcmClient: HcmClient,
    private readonly balancesService: LeaveBalancesService,
    private readonly employeesService: EmployeesService,
    private readonly locationsService: LocationsService,
  ) {}

  // ─────────────────────────────────────────────────────────────────
  // BATCH SYNC — pull all balances from HCM at once
  // ─────────────────────────────────────────────────────────────────

  async runBatchSync(): Promise<SyncResult> {
    const syncId = uuidv4();
    const startedAt = new Date().toISOString();
    const errors: string[] = [];

    this.logger.log(`Starting batch sync [${syncId}]`);

    // Log start
    this.db
      .prepare(
        `INSERT INTO sync_logs (id, sync_type, triggered_by, status, started_at)
         VALUES (?, 'BATCH', 'scheduled', 'IN_PROGRESS', ?)`,
      )
      .run(syncId, startedAt);

    let records: any[] = [];
    try {
      records = await this.hcmClient.getBatchBalances();
    } catch (err) {
      const msg = `Failed to fetch batch from HCM: ${err.message}`;
      this.logger.error(msg);
      this.finalizeSyncLog(syncId, 'FAILED', 0, 0, msg);
      return {
        syncId,
        syncType: 'BATCH',
        status: 'FAILED',
        recordsTotal: 0,
        recordsSynced: 0,
        errors: [msg],
        startedAt,
        completedAt: new Date().toISOString(),
      };
    }

    let synced = 0;

    for (const record of records) {
      try {
        // Look up internal IDs from HCM identifiers
        const employee = this.employeesService.findByHcmId(
          record.employeeHcmId,
        );
        if (!employee) {
          errors.push(`Unknown HCM employee ID: ${record.employeeHcmId}`);
          continue;
        }

        const location = this.locationsService.findByCode(record.locationCode);
        if (!location) {
          errors.push(`Unknown location code: ${record.locationCode}`);
          continue;
        }

        this.balancesService.upsertBalance({
          employeeId: employee.id,
          locationId: location.id,
          leaveType: record.leaveType || 'ANNUAL',
          balanceDays: record.balanceDays,
        });

        synced++;
      } catch (err) {
        errors.push(
          `Error processing record ${JSON.stringify(record)}: ${err.message}`,
        );
      }
    }

    const status =
      errors.length === 0 ? 'SUCCESS' : synced > 0 ? 'PARTIAL' : 'FAILED';
    const completedAt = new Date().toISOString();

    this.finalizeSyncLog(
      syncId,
      status,
      records.length,
      synced,
      errors.join(' | '),
    );

    this.logger.log(
      `Batch sync [${syncId}] done. ${synced}/${records.length} records synced. Status: ${status}`,
    );

    return {
      syncId,
      syncType: 'BATCH',
      status,
      recordsTotal: records.length,
      recordsSynced: synced,
      errors,
      startedAt,
      completedAt,
    };
  }

  // ─────────────────────────────────────────────────────────────────
  // WEBHOOK — HCM pushes a single balance update to us
  // ─────────────────────────────────────────────────────────────────

  async handleWebhook(
    payload: WebhookPayload,
  ): Promise<{ processed: boolean; message: string }> {
    // ── Idempotency check — HCM may retry, don't double-process ──
    const alreadyProcessed = this.db
      .prepare('SELECT key FROM idempotency_keys WHERE key = ?')
      .get(payload.idempotencyKey);

    if (alreadyProcessed) {
      this.logger.log(`Webhook duplicate ignored: ${payload.idempotencyKey}`);
      return { processed: false, message: 'Already processed (idempotent)' };
    }

    const syncId = uuidv4();
    const startedAt = new Date().toISOString();

    this.logger.log(
      `Webhook received [${syncId}]: employee=${payload.employeeHcmId} ` +
        `location=${payload.locationCode} newBalance=${payload.newBalance} reason=${payload.reason}`,
    );

    try {
      const employee = this.employeesService.findByHcmId(payload.employeeHcmId);
      if (!employee) {
        throw new BadRequestException(
          `Unknown HCM employee: ${payload.employeeHcmId}`,
        );
      }

      const location = this.locationsService.findByCode(payload.locationCode);
      if (!location) {
        throw new BadRequestException(
          `Unknown location code: ${payload.locationCode}`,
        );
      }

      // Update the balance
      this.balancesService.upsertBalance({
        employeeId: employee.id,
        locationId: location.id,
        leaveType: payload.leaveType || 'ANNUAL',
        balanceDays: payload.newBalance,
      });

      // Mark idempotency key as used
      this.db
        .prepare('INSERT INTO idempotency_keys (key) VALUES (?)')
        .run(payload.idempotencyKey);

      // Log success
      this.db
        .prepare(
          `INSERT INTO sync_logs (id, sync_type, triggered_by, status, records_total, records_synced, payload, started_at, completed_at)
           VALUES (?, 'WEBHOOK', ?, 'SUCCESS', 1, 1, ?, ?, ?)`,
        )
        .run(
          syncId,
          payload.idempotencyKey,
          JSON.stringify(payload),
          startedAt,
          new Date().toISOString(),
        );

      return { processed: true, message: 'Balance updated successfully' };
    } catch (err) {
      this.logger.error(`Webhook processing failed: ${err.message}`);

      this.db
        .prepare(
          `INSERT INTO sync_logs (id, sync_type, triggered_by, status, error_message, payload, started_at, completed_at)
           VALUES (?, 'WEBHOOK', ?, 'FAILED', ?, ?, ?, ?)`,
        )
        .run(
          syncId,
          payload.idempotencyKey,
          err.message,
          JSON.stringify(payload),
          startedAt,
          new Date().toISOString(),
        );

      throw err;
    }
  }

  // ─────────────────────────────────────────────────────────────────
  // SYNC LOGS — audit trail
  // ─────────────────────────────────────────────────────────────────

  getSyncLogs(limit = 50): any[] {
    return this.db
      .prepare('SELECT * FROM sync_logs ORDER BY started_at DESC LIMIT ?')
      .all(limit);
  }

  // ── Private ──

  private finalizeSyncLog(
    syncId: string,
    status: string,
    total: number,
    synced: number,
    errorMsg: string,
  ): void {
    this.db
      .prepare(
        `UPDATE sync_logs 
         SET status = ?, records_total = ?, records_synced = ?, error_message = ?, completed_at = ?
         WHERE id = ?`,
      )
      .run(
        status,
        total,
        synced,
        errorMsg || null,
        new Date().toISOString(),
        syncId,
      );
  }
}
