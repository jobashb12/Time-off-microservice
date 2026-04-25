// A realistic mock of an HCM system (like Workday/SAP).
// Simulates:
//   - Real-time balance API
//   - Batch balance endpoint
//   - Time-off submission with validation
//   - Anniversary bonus (balance changes independently)
//   - Configurable failure modes for testing defensive code

import express from 'express';

const app = express();
app.use(express.json());

// ─────────────────────────────────────────────────────────────────
// In-memory state (simulates HCM database)
// ─────────────────────────────────────────────────────────────────

interface HcmBalance {
  employeeId: string;
  locationCode: string;
  leaveType: string;
  balanceDays: number;
  asOf: string;
}

// Pre-seeded balances
const balances: Map<string, HcmBalance> = new Map();

// Config flags for simulating edge cases
let config = {
  forceNetworkError: false, // Simulate HCM being completely down
  forceBalanceError: false, // Always return insufficient balance error
  skipBalanceValidation: false, // Bug simulation: HCM doesn't validate balance (defensive test)
  slowResponseMs: 0, // Simulate slow HCM
};

function balanceKey(
  employeeId: string,
  locationCode: string,
  leaveType: string,
): string {
  return `${employeeId}:${locationCode}:${leaveType}`;
}

function getBalance(
  employeeId: string,
  locationCode: string,
  leaveType: string,
): HcmBalance | undefined {
  return balances.get(balanceKey(employeeId, locationCode, leaveType));
}

function setBalance(
  employeeId: string,
  locationCode: string,
  leaveType: string,
  days: number,
): void {
  balances.set(balanceKey(employeeId, locationCode, leaveType), {
    employeeId,
    locationCode,
    leaveType,
    balanceDays: days,
    asOf: new Date().toISOString(),
  });
}

// Seed initial data
setBalance('HCM-EMP-001', 'LHR', 'ANNUAL', 10);
setBalance('HCM-EMP-001', 'DXB', 'ANNUAL', 5);
setBalance('HCM-EMP-002', 'LHR', 'ANNUAL', 8);
setBalance('HCM-EMP-002', 'LHR', 'SICK', 6);
setBalance('HCM-EMP-003', 'LHR', 'ANNUAL', 15);

// ─────────────────────────────────────────────────────────────────
// Middleware: simulate network issues and slow responses
// ─────────────────────────────────────────────────────────────────

app.use(async (req, res, next) => {
  if (config.slowResponseMs > 0) {
    await new Promise((r) => setTimeout(r, config.slowResponseMs));
  }
  if (config.forceNetworkError) {
    res
      .status(503)
      .json({ code: 'HCM_SERVER_ERROR', message: 'HCM is down (simulated)' });
    return;
  }
  next();
});

// ─────────────────────────────────────────────────────────────────
// GET /api/balances — Real-time single balance lookup
// ─────────────────────────────────────────────────────────────────

app.get('/api/balances', (req, res) => {
  const {
    employeeId,
    locationCode,
    leaveType = 'ANNUAL',
  } = req.query as Record<string, string>;

  if (!employeeId || !locationCode) {
    return res.status(400).json({
      code: 'BAD_REQUEST',
      message: 'employeeId and locationCode are required',
    });
  }

  const balance = getBalance(employeeId, locationCode, leaveType);
  if (!balance) {
    return res.status(404).json({
      code: 'NOT_FOUND',
      message: `No balance for ${employeeId} at ${locationCode}`,
    });
  }

  res.json(balance);
});

// ─────────────────────────────────────────────────────────────────
// GET /api/balances/batch — Full corpus of all balances
// ─────────────────────────────────────────────────────────────────

app.get('/api/balances/batch', (req, res) => {
  const all = Array.from(balances.values()).map((b) => ({
    employeeHcmId: b.employeeId,
    locationCode: b.locationCode,
    leaveType: b.leaveType,
    balanceDays: b.balanceDays,
    asOf: b.asOf,
  }));
  res.json(all);
});

// ─────────────────────────────────────────────────────────────────
// POST /api/time-off — Submit a time-off request to HCM
// ─────────────────────────────────────────────────────────────────

app.post('/api/time-off', (req, res) => {
  const { employeeHcmId, locationCode, leaveType, daysRequested, requestId } =
    req.body;

  if (!employeeHcmId || !locationCode || !daysRequested) {
    return res
      .status(400)
      .json({ code: 'BAD_REQUEST', message: 'Missing required fields' });
  }

  const balance = getBalance(
    employeeHcmId,
    locationCode,
    leaveType || 'ANNUAL',
  );

  if (!balance) {
    return res.status(404).json({
      code: 'INVALID_DIMENSIONS',
      message: `No balance record for employee ${employeeHcmId} at ${locationCode}`,
    });
  }

  // Simulate the "HCM doesn't validate balance" bug for defensive testing
  if (config.skipBalanceValidation) {
    // Deduct anyway without validation (bug simulation)
    setBalance(
      employeeHcmId,
      locationCode,
      leaveType || 'ANNUAL',
      balance.balanceDays - daysRequested,
    );
    return res.json({ reference: `HCM-REF-${Date.now()}`, status: 'APPROVED' });
  }

  if (config.forceBalanceError || balance.balanceDays < daysRequested) {
    return res.status(409).json({
      code: 'INSUFFICIENT_BALANCE',
      message: `Insufficient balance. Available: ${balance.balanceDays}, Requested: ${daysRequested}`,
    });
  }

  // Deduct from HCM balance
  setBalance(
    employeeHcmId,
    locationCode,
    leaveType || 'ANNUAL',
    balance.balanceDays - daysRequested,
  );

  res.json({
    reference: `HCM-REF-${Date.now()}`,
    status: 'APPROVED',
    remainingBalance: balance.balanceDays - daysRequested,
  });
});

// ─────────────────────────────────────────────────────────────────
// POST /api/test/anniversary-bonus — Simulate HCM adding bonus days
// (Used in tests to simulate balance changing independently)
// ─────────────────────────────────────────────────────────────────

app.post('/api/test/anniversary-bonus', (req, res) => {
  const {
    employeeId,
    locationCode,
    leaveType = 'ANNUAL',
    bonusDays,
  } = req.body;

  const balance = getBalance(employeeId, locationCode, leaveType);
  if (!balance) {
    return res.status(404).json({ message: 'Balance not found' });
  }

  const newBalance = balance.balanceDays + bonusDays;
  setBalance(employeeId, locationCode, leaveType, newBalance);

  res.json({
    message: `Anniversary bonus applied: +${bonusDays} days`,
    previousBalance: balance.balanceDays,
    newBalance,
  });
});

// ─────────────────────────────────────────────────────────────────
// POST /api/test/set-balance — Directly set a balance (for test setup)
// ─────────────────────────────────────────────────────────────────

app.post('/api/test/set-balance', (req, res) => {
  const {
    employeeId,
    locationCode,
    leaveType = 'ANNUAL',
    balanceDays,
  } = req.body;
  setBalance(employeeId, locationCode, leaveType, balanceDays);
  res.json({
    message: 'Balance set',
    employeeId,
    locationCode,
    leaveType,
    balanceDays,
  });
});

// ─────────────────────────────────────────────────────────────────
// POST /api/test/config — Toggle failure simulation modes
// ─────────────────────────────────────────────────────────────────

app.post('/api/test/config', (req, res) => {
  config = { ...config, ...req.body };
  res.json({ message: 'Config updated', config });
});

app.get('/api/test/config', (req, res) => res.json(config));

// ─────────────────────────────────────────────────────────────────
// POST /api/test/reset — Reset all state (between test runs)
// ─────────────────────────────────────────────────────────────────

app.post('/api/test/reset', (req, res) => {
  balances.clear();
  setBalance('HCM-EMP-001', 'LHR', 'ANNUAL', 10);
  setBalance('HCM-EMP-001', 'DXB', 'ANNUAL', 5);
  setBalance('HCM-EMP-002', 'LHR', 'ANNUAL', 8);
  setBalance('HCM-EMP-002', 'LHR', 'SICK', 6);
  setBalance('HCM-EMP-003', 'LHR', 'ANNUAL', 15);
  config = {
    forceNetworkError: false,
    forceBalanceError: false,
    skipBalanceValidation: false,
    slowResponseMs: 0,
  };
  res.json({ message: 'Mock HCM reset to initial state' });
});

// ─────────────────────────────────────────────────────────────────
// GET /api/test/balances — Inspect current HCM state (for test assertions)
// ─────────────────────────────────────────────────────────────────

app.get('/api/test/balances', (req, res) => {
  const all: Record<string, any> = {};
  balances.forEach((v, k) => {
    all[k] = v;
  });
  res.json(all);
});

const PORT = process.env.MOCK_HCM_PORT || 4000;
app.listen(PORT, () => {
  console.log(`🏢 Mock HCM Server running on http://localhost:${PORT}`);
  console.log(`   Simulates: Workday / SAP balance API`);
  console.log(`   Test endpoints: /api/test/*`);
});

export default app;
