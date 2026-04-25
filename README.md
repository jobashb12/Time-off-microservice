# ReadyOn Time-Off Microservice

Backend microservice for managing employee time-off requests and syncing leave balances with an external HCM system (Workday, SAP, etc.).

Built with **NestJS** + **SQLite** (better-sqlite3).

---

## Architecture Overview

```
Employee/Manager
      │
      ▼
┌─────────────────────────────────┐
│   ReadyOn Time-Off Microservice │
│                                 │
│  POST /time-off-requests        │  ← Employee submits
│  PATCH /:id/approve             │  ← Manager approves
│  PATCH /:id/reject              │  ← Manager rejects
│  POST /sync/batch               │  ← Scheduled sync
│  POST /sync/webhook             │  ← HCM pushes updates
└────────────┬────────────────────┘
             │ Real-time API + Batch
             ▼
     ┌───────────────┐
     │  HCM System   │  (Workday / SAP)
     │  Source of    │  — can change balance
     │  Truth        │    independently!
     └───────────────┘
```

## Key Design Decision: Defensive Approval Flow

Before every approval:

1. Fetch **fresh balance from HCM** (real-time API)
2. If HCM unreachable → fail safe, request stays PENDING
3. If HCM balance < requested → auto-correct local, reject
4. If balance diverged (e.g., anniversary bonus) → warn + auto-correct
5. Submit to HCM for deduction
6. Only deduct locally AFTER HCM confirms
7. Optimistic concurrency control (version field) on balance table

---

## Quick Start

```bash
# Install dependencies
npm install

# Copy env file
cp .env.example .env

# Start mock HCM server (in a separate terminal)
npm run mock-hcm

# Start the microservice
npm run start:dev

# Swagger docs
open http://localhost:3000/docs
```

---

## Running Tests

```bash
# All tests
npm test

# With coverage report
npm run test:cov

# Unit tests only
npm run test:unit

# Integration tests only
npm run test:integration

# Watch mode
npm run test:watch
```

---

## API Endpoints

### Employees

| Method | Path             | Description        |
| ------ | ---------------- | ------------------ |
| POST   | `/employees`     | Register employee  |
| GET    | `/employees`     | List all employees |
| GET    | `/employees/:id` | Get employee       |

### Locations

| Method | Path         | Description        |
| ------ | ------------ | ------------------ |
| POST   | `/locations` | Register location  |
| GET    | `/locations` | List all locations |

### Leave Balances

| Method | Path                                  | Description                   |
| ------ | ------------------------------------- | ----------------------------- |
| GET    | `/employees/:id/balances`             | All balances for employee     |
| GET    | `/employees/:id/balances/:locationId` | Balance for specific location |

### Time-Off Requests

| Method | Path                              | Description              |
| ------ | --------------------------------- | ------------------------ |
| POST   | `/time-off-requests`              | Submit new request       |
| GET    | `/time-off-requests/pending`      | Get all pending requests |
| GET    | `/time-off-requests/:id`          | Get request by ID        |
| GET    | `/time-off-requests/employee/:id` | Get requests by employee |
| PATCH  | `/time-off-requests/:id/approve`  | Manager approves         |
| PATCH  | `/time-off-requests/:id/reject`   | Manager rejects          |
| PATCH  | `/time-off-requests/:id/cancel`   | Cancel request           |

### Sync

| Method | Path            | Description                  |
| ------ | --------------- | ---------------------------- |
| POST   | `/sync/batch`   | Trigger full HCM batch sync  |
| POST   | `/sync/webhook` | HCM webhook (real-time push) |
| GET    | `/sync/logs`    | View sync audit log          |

---

## Mock HCM Server

The mock HCM server at `mock-hcm-server/server.ts` simulates Workday/SAP.

**Test control endpoints:**

- `POST /api/test/set-balance` — Set any balance directly
- `POST /api/test/anniversary-bonus` — Simulate anniversary bonus
- `POST /api/test/config` — Toggle failure modes:
  - `forceNetworkError: true` — Simulate HCM being completely down
  - `forceBalanceError: true` — Always return insufficient balance
  - `skipBalanceValidation: true` — Simulate HCM bug (doesn't validate)
  - `slowResponseMs: 3000` — Simulate slow HCM
- `POST /api/test/reset` — Reset all state

---

## Database Schema

```sql
employees          -- employee registry with HCM ID mapping
locations          -- office locations
leave_balances     -- per-employee per-location balance (local cache)
time_off_requests  -- request lifecycle with full audit fields
sync_logs          -- audit trail of every HCM sync operation
idempotency_keys   -- prevents duplicate webhook processing
```

---

## Test Coverage Areas

| Area                                  | Test File                                        |
| ------------------------------------- | ------------------------------------------------ |
| Balance CRUD + concurrency            | `test/unit/leave-balances.service.spec.ts`       |
| Approval flow + all failure modes     | `test/unit/time-off-requests.service.spec.ts`    |
| Batch sync + webhook + idempotency    | `test/unit/sync.service.spec.ts`                 |
| HCM client error normalization        | `test/unit/hcm.client.spec.ts`                   |
| Full HTTP flow (real DB + HTTP mocks) | `test/integration/full-flow.integration.spec.ts` |
