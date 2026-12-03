# FlowClaim

**Autonomous Multi-Stage Corporate Expense Verification, Fraud Detection & Financial Ledger Platform.**

**Live Application:** [https://flowclaim-team.vercel.app/](https://flowclaim-team.vercel.app/)

---

## Overview

FlowClaim automates corporate expense claim verification using an event-driven multi-stage pipeline while keeping **all approval, rejection, and financial ledger decisions 100% deterministic**. AI (`Gemini` + structured JSON validation) is strictly confined to multimodal receipt extraction and post-decision breach explanation — it never decides claim outcomes or touches money.

### Key Highlights
- **Deterministic Decision Engine:** Strict precedence across extraction validity, duplicate verification, corporate policy DAG rules, statistical anomaly scoring, and budget availability.
- **Perceptual Duplicate Fraud Screening (`@flowclaim/fraud-engine`):** O(1) SHA-256 Bloom filter pre-screening + 64-bit grayscale gradient `dHash` + bitwise Hamming distance (`BigInt` XOR + Brian Kernighan popcount) + normalized merchant/date/amount verification.
- **Policy DAG Engine (`@flowclaim/policy-engine`):** Models corporate rules and prerequisite dependencies as a Directed Acyclic Graph with **3-Color DFS cycle detection**, **Kahn's Topological Sort**, and short-circuit branch pruning.
- **Statistical Anomaly Scoring (`@flowclaim/anomaly-engine`):** Normalizes historical category expenses (Z-score, category, day-of-week) into a balanced **KD-Tree** and performs exact $k$-nearest neighbor search using a **Bounded Max-Heap** with hypersphere pruning.
- **ACID Financial Ledger (`@flowclaim/ledger`):** Commits approved claims in PostgreSQL transactions using `SELECT ... FOR UPDATE` row locking and unique `idempotency_key` constraints to guarantee zero double deductions or negative budgets.
- **Role-Based Access Control (RBAC):** Dedicated role workflows for **Employee**, **Manager**, **Finance Officer**, and **System Admin**, with private receipt persistence in MongoDB and authenticated upload validation.

---

## Architecture & Repository Structure

```text
FlowClaim/
├── frontend/                  # React 19 + Vite SPA (deployed on Vercel)
├── backend2/                  # Express 5 REST API, Auth/RBAC, & embedded BullMQ worker (Render)
├── worker/                    # BullMQ 8-stage claim processor & ClaimStatePort client
├── packages/
│   ├── fraud-engine/          # Bloom filter, 64-bit dHash, Hamming distance, duplicate verify
│   ├── receipt-ai/            # Multimodal Gemini extractor, schema/math validator, prompt safety
│   ├── policy-engine/         # DAG validation, 3-color DFS cycle detection, Kahn's sort
│   ├── anomaly-engine/        # Z-score normalizer, balanced KD-Tree, BoundedMaxHeap k-NN
│   └── ledger/                # ACID PostgreSQL budget & double-entry ledger transactions
├── infrastructure/            # Docker, Postgres, MongoDB, Redis, and AWS templates
├── scripts/                   # Unified local development orchestrator (start-dev.js)
└── docs/                      # Architecture, API contracts, schemas, and production guide
```

### Polyglot Persistence
- **PostgreSQL:** Users, RBAC roles, monthly employee `budgets`, append-only `ledger_entries`, and `audit_events`.
- **MongoDB:** Claim documents, private receipt payloads, state transitions, and stage execution results.
- **Redis & BullMQ:** Rate limiting, Bloom filter / perceptual fingerprint caching, and durable background job queue (`claim-processing`).

---

## 8-Stage Verification Pipeline

1. **Ingestion & Validation:** Authenticated upload (JPEG/PNG/WEBP/PDF, up to 10 MB) stored privately in MongoDB and dispatched to BullMQ.
2. **Pre-Extraction Fraud Screen:** SHA-256 Bloom filter check + 64-bit perceptual `dHash` candidate lookup.
3. **Multimodal Receipt Extraction:** Gemini structured extraction with mathematical consistency (`subtotal + tax = total`), plausible date checks, and prompt-injection sanitization.
4. **Post-Extraction Duplicate Verification:** Cross-checks dHash candidates on normalized merchant, date, and amount (`3/3` matches → `CONFIRMED_DUPLICATE`, `2/3` → `NEEDS_REVIEW`).
5. **Policy DAG Evaluation:** Evaluates corporate expense rules in Kahn's topological order with prerequisite pruning.
6. **KD-Tree Anomaly Scoring:** Measures k-NN mean Euclidean distance against historical approved category claims.
7. **Transactional Ledger Commit:** Acquires `SELECT FOR UPDATE` lock on the employee's period budget row and records immutable ledger + audit rows.
8. **Deterministic Resolution & Summary:** Applies strict outcome precedence (`APPROVED`, `NEEDS_REVIEW`, `POSSIBLE_DUPLICATE`, or `REJECTED`) and attaches a human-readable breach explanation.

---

## Local Development & Testing

### Prerequisites
- **Node.js** v20+ (v24 recommended)
- **PostgreSQL**, **MongoDB**, and **Redis** (local or cloud URIs configured via `.env` / `backend2/.env`; see `.env.example`)

### Run Locally
```bash
# Start Backend API (port 5000), BullMQ Worker, and Vite Frontend (port 5173)
npm run dev
```

Or run services individually:
```bash
npm run dev:backend
npm run dev:worker
npm run dev:frontend
```

### Run Tests & Build
```bash
# Core DSA & AI engine tests
npm run test:fraud
npm run test:policy
npm run test:anomaly
npm run test:ledger
node --test packages/receipt-ai/tests/*.test.js

# Worker & Backend unit/safety tests
npm run test:worker
npm run test:backend

# Frontend production build
npm --prefix frontend run build
```

---

## Deployment

- **Frontend (Vercel):** Root directory `frontend/`, SPA rewrites via `frontend/vercel.json`, and `VITE_API_URL` pointing to the backend API URL. Live at [https://flowclaim-team.vercel.app/](https://flowclaim-team.vercel.app/).
- **Backend & Worker (Render):** Build command `npm --prefix backend2 ci`, start command `cd backend2 && npm start` (runs embedded BullMQ worker by default via `ENABLE_EMBEDDED_WORKER`). Readiness probes are exposed at `/ready` and `/ready/pipeline`.
- See [docs/production-verification.md](docs/production-verification.md) and [docs/architecture.md](docs/architecture.md) for full operational details.
