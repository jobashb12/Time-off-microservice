import { Controller, Post, Body, Get, Query } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SyncService } from './sync.service';
import type { WebhookPayload } from './sync.service';

@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(private readonly syncService: SyncService) {}

  /**
   * Manually trigger a full batch sync from HCM.
   * In production this would also be triggered by a scheduler (cron).
   */
  @Post('batch')
  @ApiOperation({
    summary: 'Trigger a full batch sync from HCM',
    description: 'Pulls all leave balances from HCM and updates local cache.',
  })
  runBatchSync() {
    return this.syncService.runBatchSync();
  }

  /**
   * HCM calls this endpoint when a balance changes (anniversary bonus, year reset, etc.)
   * Requires idempotencyKey to prevent duplicate processing on HCM retries.
   */
  @Post('webhook')
  @ApiOperation({
    summary: 'HCM webhook — receive real-time balance update',
    description:
      'HCM posts here when balance changes externally (e.g. anniversary bonus). ' +
      'idempotencyKey is required and must be unique per event.',
  })
  handleWebhook(@Body() payload: WebhookPayload) {
    return this.syncService.handleWebhook(payload);
  }

  /**
   * View sync audit log.
   */
  @Get('logs')
  @ApiOperation({ summary: 'View sync audit logs' })
  getLogs(@Query('limit') limit?: string) {
    return this.syncService.getSyncLogs(limit ? parseInt(limit) : 50);
  }
}
