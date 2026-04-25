// End-to-end integration tests using:
//   - Real SQLite in-memory DB (actual SQL queries)
//   - HTTP mock of HCM (nock) — no real HCM needed
//   - Real NestJS app (not just services)
//
// These catch bugs that unit tests miss: routing, validation pipes,
// controller→service→db wiring, HTTP error codes, etc.

import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import nock from 'nock';
import { AppModule } from '../../src/app.module';
import { createDatabase } from '../../src/database/database';
import { DATABASE_TOKEN } from '../../src/database/database.module';

// ── HCM mock URL (must match HCM_BASE_URL in test env) ──
const HCM_URL = 'http://mock-hcm-test:4000';

describe('Full Flow Integration Tests', () => {
  let app: INestApplication;
  let db: any;

  // Seed IDs
  let employeeId: string;
  let locationId: string;

  beforeAll(async () => {
    process.env.HCM_BASE_URL = HCM_URL;

    db = createDatabase(':memory:');

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(DATABASE_TOKEN)
      .useValue(db)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
  });

  afterAll(async () => {
    nock.cleanAll();
    await app.close();
    db.close();
  });

  beforeEach(() => {
    nock.cleanAll();
  });

  // ─────────────────────────────────────────────────────────────────
  // SETUP: Create employee and location via API
  // ─────────────────────────────────────────────────────────────────

  describe('Setup — Register employee and location', () => {
    it('creates an employee', async () => {
      const res = await request(app.getHttpServer())
        .post('/employees')
        .send({
          name: 'Ahmed Khan',
          email: 'ahmed@test.com',
          hcmId: 'HCM-EMP-INT-001',
        })
        .expect(201);

      employeeId = res.body.id;
      expect(res.body.name).toBe('Ahmed Khan');
      expect(res.body.hcm_id).toBe('HCM-EMP-INT-001');
    });

    it('creates a location', async () => {
      const res = await request(app.getHttpServer())
        .post('/locations')
        .send({ name: 'Lahore Office', code: 'INTLHR' })
        .expect(201);

      locationId = res.body.id;
      expect(res.body.code).toBe('INTLHR');
    });

    it('rejects duplicate employee email', async () => {
      await request(app.getHttpServer())
        .post('/employees')
        .send({ name: 'Ahmed 2', email: 'ahmed@test.com', hcmId: 'HCM-DIFF' })
        .expect(409);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // BALANCE MANAGEMENT
  // ─────────────────────────────────────────────────────────────────

  describe('Balance management', () => {
    it('sets initial balance via webhook', async () => {
      const res = await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: 'setup-balance-001',
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 10,
          reason: 'INITIAL_LOAD',
          asOf: new Date().toISOString(),
        })
        .expect(201);

      expect(res.body.processed).toBe(true);
    });

    it('returns correct balance for employee+location', async () => {
      const res = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/balances/${locationId}`)
        .query({ leaveType: 'ANNUAL' })
        .expect(200);

      expect(res.body.balance_days).toBe(10);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // HAPPY PATH: Request → Approve
  // ─────────────────────────────────────────────────────────────────

  describe('Happy path: create and approve request', () => {
    let requestId: string;

    it('creates a time-off request', async () => {
      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId,
          locationId,
          daysRequested: 3,
          startDate: '2025-08-01',
          endDate: '2025-08-03',
          reason: 'Family vacation',
        })
        .expect(201);

      requestId = res.body.id;
      expect(res.body.status).toBe('PENDING');
      expect(res.body.balance_at_request).toBe(10);
    });

    it('approves the request after fresh HCM balance check', async () => {
      // Mock HCM getBalance
      nock(HCM_URL)
        .get('/api/balances')
        .query({
          employeeId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
        })
        .reply(200, {
          employeeId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          balanceDays: 10,
          asOf: new Date().toISOString(),
        });

      // Mock HCM submitRequest
      nock(HCM_URL)
        .post('/api/time-off')
        .reply(200, { reference: 'HCM-INT-REF-001', status: 'APPROVED' });

      const res = await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerId: 'mgr-001', note: 'Approved' })
        .expect(200);

      expect(res.body.request.status).toBe('APPROVED');
      expect(res.body.request.hcm_reference).toBe('HCM-INT-REF-001');
      expect(res.body.hcmBalanceAtApproval).toBe(10);
    });

    it('balance is reduced after approval', async () => {
      const res = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/balances/${locationId}`)
        .query({ leaveType: 'ANNUAL' })
        .expect(200);

      expect(res.body.balance_days).toBe(7); // 10 - 3
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // ANNIVERSARY BONUS SCENARIO
  // ─────────────────────────────────────────────────────────────────

  describe('Anniversary bonus scenario', () => {
    let requestId: string;

    beforeEach(async () => {
      // Set balance back to 10
      await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: `reset-for-anniversary-${Date.now()}`,
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 10,
          reason: 'TEST_RESET',
          asOf: new Date().toISOString(),
        });

      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId,
          locationId,
          daysRequested: 3,
          startDate: '2025-09-01',
          endDate: '2025-09-03',
        });
      requestId = res.body.id;
    });

    it('auto-corrects balance when HCM shows higher balance (anniversary bonus)', async () => {
      // HCM gave anniversary bonus — now has 15 days
      nock(HCM_URL).get('/api/balances').query(true).reply(200, {
        employeeId: 'HCM-EMP-INT-001',
        locationCode: 'INTLHR',
        leaveType: 'ANNUAL',
        balanceDays: 15,
        asOf: new Date().toISOString(),
      });

      nock(HCM_URL)
        .post('/api/time-off')
        .reply(200, { reference: 'HCM-INT-REF-002' });

      const res = await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerId: 'mgr-001' })
        .expect(200);

      expect(res.body.request.status).toBe('APPROVED');
      expect(res.body.warning).toBeDefined(); // Should warn about divergence
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // HCM FAILURE SCENARIOS
  // ─────────────────────────────────────────────────────────────────

  describe('HCM failure scenarios', () => {
    let requestId: string;

    beforeEach(async () => {
      await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: `reset-${Date.now()}`,
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 10,
          reason: 'TEST_RESET',
          asOf: new Date().toISOString(),
        });

      const res = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId,
          locationId,
          daysRequested: 2,
          startDate: '2025-10-01',
          endDate: '2025-10-02',
        });
      requestId = res.body.id;
    });

    it('returns 500 and keeps request PENDING when HCM is unreachable', async () => {
      nock(HCM_URL)
        .get('/api/balances')
        .query(true)
        .replyWithError('ECONNREFUSED');

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerId: 'mgr-001' })
        .expect(500);

      // Request must still be PENDING
      const res = await request(app.getHttpServer())
        .get(`/time-off-requests/${requestId}`)
        .expect(200);
      expect(res.body.status).toBe('PENDING');
    });

    it('returns 400 when HCM reports insufficient balance', async () => {
      nock(HCM_URL).get('/api/balances').query(true).reply(200, {
        employeeId: 'HCM-EMP-INT-001',
        locationCode: 'INTLHR',
        leaveType: 'ANNUAL',
        balanceDays: 0, // HCM says zero
        asOf: new Date().toISOString(),
      });

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerId: 'mgr-001' })
        .expect(400);
    });

    it('does not deduct local balance when HCM rejects submission', async () => {
      nock(HCM_URL).get('/api/balances').query(true).reply(200, {
        employeeId: 'HCM-EMP-INT-001',
        locationCode: 'INTLHR',
        leaveType: 'ANNUAL',
        balanceDays: 10,
        asOf: new Date().toISOString(),
      });

      nock(HCM_URL)
        .post('/api/time-off')
        .reply(409, { code: 'INSUFFICIENT_BALANCE', message: 'HCM rejected' });

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${requestId}/approve`)
        .send({ managerId: 'mgr-001' })
        .expect(400);

      // Balance must be untouched
      const balRes = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/balances/${locationId}`)
        .query({ leaveType: 'ANNUAL' })
        .expect(200);
      expect(balRes.body.balance_days).toBe(10);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // IDEMPOTENCY: Webhook deduplication
  // ─────────────────────────────────────────────────────────────────

  describe('Webhook idempotency', () => {
    it('processes same idempotency key only once', async () => {
      const key = `idem-test-${Date.now()}`;

      const first = await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: key,
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 20,
          reason: 'TEST',
          asOf: new Date().toISOString(),
        })
        .expect(201);

      const second = await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: key,
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 999, // different value — should be ignored
          reason: 'TEST',
          asOf: new Date().toISOString(),
        })
        .expect(201);

      expect(first.body.processed).toBe(true);
      expect(second.body.processed).toBe(false);

      // Balance should be 20, not 999
      const balRes = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/balances/${locationId}`)
        .query({ leaveType: 'ANNUAL' });
      expect(balRes.body.balance_days).toBe(20);
    });
  });

  // ─────────────────────────────────────────────────────────────────
  // CANCEL: restores balance
  // ─────────────────────────────────────────────────────────────────

  describe('Cancel approved request', () => {
    it('restores balance when an approved request is cancelled', async () => {
      await request(app.getHttpServer())
        .post('/sync/webhook')
        .send({
          idempotencyKey: `cancel-test-reset-${Date.now()}`,
          employeeHcmId: 'HCM-EMP-INT-001',
          locationCode: 'INTLHR',
          leaveType: 'ANNUAL',
          newBalance: 10,
          reason: 'RESET',
          asOf: new Date().toISOString(),
        });

      const createRes = await request(app.getHttpServer())
        .post('/time-off-requests')
        .send({
          employeeId,
          locationId,
          daysRequested: 4,
          startDate: '2025-11-01',
          endDate: '2025-11-04',
        });

      const reqId = createRes.body.id;

      nock(HCM_URL).get('/api/balances').query(true).reply(200, {
        employeeId: 'HCM-EMP-INT-001',
        locationCode: 'INTLHR',
        leaveType: 'ANNUAL',
        balanceDays: 10,
        asOf: new Date().toISOString(),
      });
      nock(HCM_URL)
        .post('/api/time-off')
        .reply(200, { reference: 'REF-CANCEL-001' });

      await request(app.getHttpServer())
        .patch(`/time-off-requests/${reqId}/approve`)
        .send({ managerId: 'mgr-001' });

      // Now cancel it
      await request(app.getHttpServer())
        .patch(`/time-off-requests/${reqId}/cancel`)
        .expect(200);

      const balRes = await request(app.getHttpServer())
        .get(`/employees/${employeeId}/balances/${locationId}`)
        .query({ leaveType: 'ANNUAL' });
      expect(balRes.body.balance_days).toBe(10); // restored
    });
  });
});
