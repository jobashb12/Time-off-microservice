// Tests the HCM client's error normalization and retry-ability flags

import nock from 'nock';
import { HcmClient, HcmError } from '../../src/hcm/hcm.client';

const HCM_URL = 'http://localhost:4000';

describe('HcmClient (Unit)', () => {
  let client: HcmClient;

  beforeEach(() => {
    process.env.HCM_BASE_URL = HCM_URL;
    process.env.HCM_TIMEOUT_MS = '2000';
    client = new HcmClient();
    nock.cleanAll();
  });

  afterAll(() => nock.cleanAll());

  describe('getBalance', () => {
    it('returns balance on success', async () => {
      nock(HCM_URL)
        .get('/api/balances')
        .query({
          employeeId: 'EMP-001',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
        })
        .reply(200, {
          employeeId: 'EMP-001',
          locationCode: 'LHR',
          leaveType: 'ANNUAL',
          balanceDays: 10,
          asOf: '2025-01-01T00:00:00Z',
        });

      const result = await client.getBalance('EMP-001', 'LHR', 'ANNUAL');
      expect(result).not.toBeNull();
      expect(result!.balanceDays).toBe(10);
    });

    it('returns null on 404 (employee not in HCM)', async () => {
      nock(HCM_URL)
        .get('/api/balances')
        .query(true)
        .reply(404, { code: 'NOT_FOUND', message: 'Not found' });

      const result = await client.getBalance('UNKNOWN', 'LHR', 'ANNUAL');
      expect(result).toBeNull();
    });

    it('throws retryable HcmError on network failure', async () => {
      nock(HCM_URL)
        .get('/api/balances')
        .query(true)
        .replyWithError('ECONNREFUSED');

      await expect(
        client.getBalance('EMP-001', 'LHR', 'ANNUAL'),
      ).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
        isRetryable: true,
      });
    });

    it('throws retryable HcmError on 503 (HCM down)', async () => {
      nock(HCM_URL).get('/api/balances').query(true).reply(503, {});

      await expect(
        client.getBalance('EMP-001', 'LHR', 'ANNUAL'),
      ).rejects.toMatchObject({
        code: 'HCM_SERVER_ERROR',
        isRetryable: true,
      });
    });

    it('throws non-retryable HcmError on 400 (bad request)', async () => {
      nock(HCM_URL)
        .get('/api/balances')
        .query(true)
        .reply(400, { code: 'BAD_REQUEST', message: 'Invalid params' });

      await expect(
        client.getBalance('EMP-001', 'LHR', 'ANNUAL'),
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        isRetryable: false,
      });
    });
  });

  describe('submitRequest', () => {
    const payload = {
      employeeHcmId: 'EMP-001',
      locationCode: 'LHR',
      leaveType: 'ANNUAL',
      daysRequested: 3,
      startDate: '2025-06-01',
      endDate: '2025-06-03',
      requestId: 'req-001',
    };

    it('returns success result with HCM reference', async () => {
      nock(HCM_URL)
        .post('/api/time-off')
        .reply(200, { reference: 'HCM-REF-999', status: 'APPROVED' });

      const result = await client.submitRequest(payload);
      expect(result.success).toBe(true);
      expect(result.hcmReference).toBe('HCM-REF-999');
    });

    it('returns failure result on 409 (insufficient balance)', async () => {
      nock(HCM_URL).post('/api/time-off').reply(409, {
        code: 'INSUFFICIENT_BALANCE',
        message: 'Not enough days',
      });

      const result = await client.submitRequest(payload);
      expect(result.success).toBe(false);
      expect(result.errorCode).toBe('INSUFFICIENT_BALANCE');
    });

    it('throws on network error (not swallowed as failure result)', async () => {
      nock(HCM_URL).post('/api/time-off').replyWithError('ECONNREFUSED');

      await expect(client.submitRequest(payload)).rejects.toMatchObject({
        code: 'NETWORK_ERROR',
      });
    });
  });

  describe('getBatchBalances', () => {
    it('returns array of records', async () => {
      nock(HCM_URL)
        .get('/api/balances/batch')
        .reply(200, [
          {
            employeeHcmId: 'EMP-001',
            locationCode: 'LHR',
            leaveType: 'ANNUAL',
            balanceDays: 10,
            asOf: '2025-01-01T00:00:00Z',
          },
        ]);

      const result = await client.getBatchBalances();
      expect(result).toHaveLength(1);
      expect(result[0].balanceDays).toBe(10);
    });

    it('throws on HCM failure', async () => {
      nock(HCM_URL).get('/api/balances/batch').reply(500, {});

      await expect(client.getBatchBalances()).rejects.toMatchObject({
        code: 'HCM_SERVER_ERROR',
      });
    });
  });
});
