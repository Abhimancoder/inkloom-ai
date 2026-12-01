# Inkloom AI — Staging MongoDB Atlas Migration Runbook

> **SAFETY WARNING:** Execute this runbook **ONLY** after verifying your `mongosh` shell is connected to the **dedicated staging database** (e.g., `inkloom_staging`), **NEVER** the existing production `/inkloom` database (`cluster0.r2trjmg.mongodb.net/inkloom`).

## Verification State Legend
- **Schema Code Status:** Audited against `IntegrationConfig.js`, `WebhookEvent.js`, `User.js`, `ContentCheck.js`, `Finding.js`, and `ReviewDecision.js` (`backend/tests/phase3a1Infrastructure.test.js` & `phase28Remediation.test.js`).
- **Disposable Test Status:** Documented procedure below — **NOT YET EXECUTED** (no staging DB provisioned).
- **Staging Execution Status:** **NOT EXECUTED** (stopped cleanly pending dedicated staging URI).

---

## Step 1 — Target Database Verification (Mandatory Gate)
```javascript
// Verify current database name BEFORE touching any index:
db.getName()
// EXPECTED: "inkloom_staging" (must contain "staging" and MUST NOT equal "inkloom")

db.runCommand({ connectionStatus: 1 }).authInfo.authenticatedUsers
```
If `db.getName() === "inkloom"`, **ABORT IMMEDIATELY**.

## Step 2 — Existing Index Inspection
```javascript
db.integrationconfigs.getIndexes()
db.webhookevents.getIndexes()
db.users.getIndexes()
db.contentchecks.getIndexes()
db.findings.getIndexes()
db.reviewdecisions.getIndexes()
```

## Step 3 — Duplicate-Data Preflight Checks (Read-Only)
```javascript
// 1. Check IntegrationConfig collisions on target composite key (provider, brandProfileId)
db.integrationconfigs.aggregate([
  { $group: { _id: { provider: "$provider", brandProfileId: "$brandProfileId" }, count: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { count: { $gt: 1 } } }
])

// 2. Check WebhookEvent active-status duplicates BEFORE partial unique index creation
db.webhookevents.aggregate([
  { $match: { status: { $in: ["Pending", "Delivered", "Simulated"] } } },
  { $group: { _id: "$idempotencyKey", count: { $sum: 1 }, ids: { $push: "$_id" } } },
  { $match: { count: { $gt: 1 } } }
])

// 3. Check User email & non-null refreshTokenHash duplicates
db.users.aggregate([
  { $group: { _id: "$email", count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } }
])
db.users.aggregate([
  { $match: { refreshTokenHash: { $type: "string", $ne: "" } } },
  { $group: { _id: "$refreshTokenHash", count: { $sum: 1 } } },
  { $match: { count: { $gt: 1 } } }
])
```

## Step 4 — Legacy `provider_1` & Conflicting Index Removal
Review exact index names returned in Step 2 before running drops (never drop `_id_` or healthy indexes):
```javascript
// Drop legacy single-field unique provider index if present
db.integrationconfigs.dropIndex("provider_1")

// Only if an older non-partial idempotencyKey index exists
// db.webhookevents.dropIndex("idempotencyKey_1")

// Only if refreshTokenHash_1 was previously created without { sparse: true }
// db.users.dropIndex("refreshTokenHash_1")
```

## Step 5 — Per-Brand, Idempotency & Secondary Index Creation
Matches Mongoose schema definitions verbatim:
```javascript
// IntegrationConfig (IntegrationConfig.js L66)
db.integrationconfigs.createIndex({ provider: 1, brandProfileId: 1 }, { unique: true })

// WebhookEvent retry-safe partial unique index (WebhookEvent.js L82-88) + brand log index
db.webhookevents.createIndex(
  { idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { status: { $in: ["Pending", "Delivered", "Simulated"] } } }
)
db.webhookevents.createIndex({ brandProfileId: 1, dispatchedAt: -1 })

// User single unique email + sparse refreshTokenHash (User.js L9, L70)
db.users.createIndex({ email: 1 }, { unique: true })
db.users.createIndex({ refreshTokenHash: 1 }, { sparse: true })

// Secondary query indexes (F-13)
db.contentchecks.createIndex({ brandProfileId: 1, createdAt: -1 })
db.contentchecks.createIndex({ status: 1, createdAt: -1 })
db.findings.createIndex({ checkId: 1, severityType: 1 })
db.reviewdecisions.createIndex({ brandProfileId: 1, decidedAt: -1 })
db.reviewdecisions.createIndex({ checkId: 1, decidedAt: -1 })
```

## Step 6 — Disposable Validation Queries (Staging Sanity Checks)
Verify constraints on disposable staging test docs (`_test_phase3a_*`), then remove only those disposable test docs cleanly:
```javascript
const brandA = new ObjectId()
const brandB = new ObjectId()

// Verify same provider across two distinct brands succeeds
db.integrationconfigs.insertMany([
  { provider: "slack", brandProfileId: brandA, displayName: "_test_phase3a_A" },
  { provider: "slack", brandProfileId: brandB, displayName: "_test_phase3a_B" }
])

// Verify same idempotencyKey rejects second Delivered row (throws E11000), while Failed permits retry
db.webhookevents.insertOne({ eventId: "_test_e1", idempotencyKey: "_test_k1", provider: "slack", status: "Failed" })
db.webhookevents.insertOne({ eventId: "_test_e2", idempotencyKey: "_test_k1", provider: "slack", status: "Delivered" }) // Must succeed!
// Clean disposable test records
db.integrationconfigs.deleteMany({ displayName: { $in: ["_test_phase3a_A", "_test_phase3a_B"] } })
db.webhookevents.deleteMany({ eventId: { $in: ["_test_e1", "_test_e2"] } })
```

## Step 7 — Rollback Procedure
Test rollback only on a disposable dataset first:
1. Keep/export global default connector configs (`brandProfileId: null`).
2. Drop `{ provider: 1, brandProfileId: 1 }` -> verify zero conflicting providers remain for global mode -> recreate `{ provider: 1 }, { unique: true }`.
3. Additive secondary indexes (`contentchecks`, `findings`, `reviewdecisions`, `webhookevents.brandProfileId`) are schema-safe and may remain or be dropped by index name (`db.<collection>.dropIndex("<indexName>")`).

## Step 8 — Post-Migration Acceptance Checks
- Run `db.<collection>.getIndexes()` on all 6 collections and capture output in Staging Verification Log.
- Run staging backend `GET /api/ready` (`200`), then provision staging test accounts via `backend/scripts/provisionUser.js` (pointing exclusively to staging DB).
