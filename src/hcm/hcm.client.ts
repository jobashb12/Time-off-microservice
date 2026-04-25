// Abstraction layer for all outbound calls to the external HCM system.
// Centralizes retry logic, error normalization, and timeout handling.

import { Injectable, Logger } from '@nestjs/common';
import axios, { AxiosInstance, AxiosError } from 'axios';

export interface HcmBalance {
  employeeId: string; // HCM's employee identifier
  locationId: string;
  leaveType: string;
  balanceDays: number;
  asOf: string; // ISO timestamp from HCM
}

export interface HcmBatchRecord {
  employeeHcmId: string;
  locationCode: string;
  leaveType: string;
  balanceDays: number;
  asOf: string;
}

export interface HcmSubmitResult {
  success: boolean;
  hcmReference?: string;
  errorCode?: string;
  errorMessage?: string;
}

export class HcmError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly isRetryable: boolean = false,
  ) {
    super(message);
    this.name = 'HcmError';
  }
}

@Injectable()
export class HcmClient {
  private readonly logger = new Logger(HcmClient.name);
  private readonly http: AxiosInstance;

  constructor() {
    this.http = axios.create({
      baseURL: process.env.HCM_BASE_URL || 'http://localhost:4000',
      timeout: parseInt(process.env.HCM_TIMEOUT_MS || '5000'),
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': process.env.HCM_API_KEY || 'dev-key',
      },
    });

    // Response interceptor for uniform error handling
    this.http.interceptors.response.use(
      (res) => res,
      (err: AxiosError) => {
        this.logger.warn(`HCM call failed: ${err.message}`, {
          url: err.config?.url,
          status: err.response?.status,
        });
        throw this.normalizeError(err);
      },
    );
  }

  /**
   * Get real-time balance for a single employee+location combo from HCM.
   * Called defensively before every approval to get fresh data.
   */
  async getBalance(
    employeeHcmId: string,
    locationCode: string,
    leaveType: string = 'ANNUAL',
  ): Promise<HcmBalance | null> {
    try {
      const response = await this.http.get('/api/balances', {
        params: { employeeId: employeeHcmId, locationCode, leaveType },
      });
      return response.data as HcmBalance;
    } catch (err) {
      if (err instanceof HcmError && err.code === 'NOT_FOUND') {
        return null;
      }
      throw err;
    }
  }

  /**
   * Submit a time-off request to HCM.
   * HCM will validate balance and return success or a structured error.
   * IMPORTANT: HCM may not always return errors even for insufficient balance.
   * We handle this defensively in the approval flow.
   */
  async submitRequest(payload: {
    employeeHcmId: string;
    locationCode: string;
    leaveType: string;
    daysRequested: number;
    startDate: string;
    endDate: string;
    requestId: string;
  }): Promise<HcmSubmitResult> {
    try {
      const response = await this.http.post('/api/time-off', payload);
      return {
        success: true,
        hcmReference: response.data.reference,
      };
    } catch (err) {
      if (err instanceof HcmError) {
        // Structured error from HCM — insufficient balance, invalid dimensions, etc.
        return {
          success: false,
          errorCode: err.code,
          errorMessage: err.message,
        };
      }
      throw err; // Re-throw network/timeout errors
    }
  }

  /**
   * Pull all balances in batch from HCM.
   * Used for scheduled full-sync jobs.
   */
  async getBatchBalances(): Promise<HcmBatchRecord[]> {
    const response = await this.http.get('/api/balances/batch');
    return response.data as HcmBatchRecord[];
  }

  // ---- Private ----

  private normalizeError(err: AxiosError): HcmError {
    if (!err.response) {
      // Network/timeout error
      return new HcmError(
        'NETWORK_ERROR',
        `HCM unreachable: ${err.message}`,
        true,
      );
    }

    const status = err.response.status;
    const data = err.response.data as any;

    switch (status) {
      case 400:
        return new HcmError(
          data?.code || 'BAD_REQUEST',
          data?.message || 'HCM rejected the request',
          false,
        );
      case 404:
        return new HcmError('NOT_FOUND', 'Resource not found in HCM', false);
      case 409:
        return new HcmError(
          'INSUFFICIENT_BALANCE',
          data?.message || 'Insufficient leave balance in HCM',
          false,
        );
      case 429:
        return new HcmError('RATE_LIMITED', 'HCM rate limit exceeded', true);
      case 500:
      case 502:
      case 503:
        return new HcmError('HCM_SERVER_ERROR', 'HCM internal error', true);
      default:
        return new HcmError('UNKNOWN', `HCM returned ${status}`, false);
    }
  }
}
