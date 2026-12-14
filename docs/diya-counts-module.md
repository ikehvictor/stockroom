# Counts and Ledger Integration

**Module owner:** Diya Anna Varghese  
**Scope:** Stock counts (Module 6) and their connection to the append-only stock ledger (Module 3)  
**Status:** Scoped counts, blind stock reads, approval checks, and ledger adjustments are implemented. Approval now posts the approved variance in the same company-scoped transaction, and a SQL migration adds the location/category targets and company-scoped foreign keys already declared in `schema.prisma`.

## Purpose and ownership

Counts record physical stock and compare it with a ledger snapshot. Counts do not write directly to `stock_balance` or `movement_line`: when an approved count has a variance, the Counts service sends a `COUNT_ADJUST` movement through the ledger's `postMovement(...)` function. The ledger remains the single owner of stock mutations, bucket validation, balance updates, and movement history.

The runtime connection is in `api/src/modules/counts/routers.ts` and `api/src/server.ts`. The router creates the Count service from the restricted Prisma client and passes through the stock-change callback. The main ledger calls are in `api/src/modules/counts/service.ts`:

- `getStockOnHand(tx, auth, ...)` reads the expected stock for a count line.
- `postMovement(tx, auth, ...)` posts approved differences as a ledger movement.
- Both calls receive the transaction opened by `withCompany(...)`, so the count records and any stock movement can commit or roll back together.

## End-to-end flow

1. **Create (`OPEN`)** — `POST /api/v1/counts` creates a count for the authenticated user's company. Administrators, yard supervisors, showroom managers, and showroom staff can open counts; Purchase and Viewer roles cannot. Non-administrators must be assigned to the selected site; administrators do not need a site assignment. A `LOCATION` count requires `locationId`; a `CATEGORY` count requires `categoryId`. The service verifies the target belongs to the company (and location belongs to the selected site). The server supplies the counter identity and initial status.
2. **Enter physical lines** — `POST /api/v1/counts/:countId/lines` accepts counted quantities and optional piece counts. It validates active items and locations, site membership, tracked-piece rules, line uniqueness, and count status.
3. **Snapshot expected stock** — For each item, the service calls `getStockOnHand` inside the same company-scoped transaction. It selects the matching site/location/grade/length bucket; if no bucket exists, expected quantity and pieces are zero. The server stores `expectedQty`, `expectedPieces`, and `countedAt`. Clients cannot submit expected values.
4. **Submit (`SUBMITTED`)** — `POST /api/v1/counts/:countId/submit` requires at least one complete line and returns only the count header.
5. **Review and approve or reject** — A different eligible approver can review the expected, counted, and variance values. A showroom manager or yard supervisor can approve only when each quantity variance is no greater than 0.5% of expected; any non-zero variance with expected quantity zero, or a larger variance, requires an administrator. The counter cannot approve or reject their own count.
6. **Approve and post atomically (`POSTED`)** — `POST /api/v1/counts/:countId/approve` records the approval, computes `counted - expected` for each line, and sends non-zero quantity differences together as one `COUNT_ADJUST` movement through `postMovement`. The approval, movement, and `POSTED` state commit in the same transaction. If there are no quantity differences, no movement is created, but the count is still approved and posted. After commit, the service publishes the ledger's stock-changed events when a callback is configured.

The adjustment is a delta, not an instruction to overwrite current stock with the counted quantity. This preserves the append-only ledger and keeps the count adjustment auditable. The expected value is the snapshot captured when that line is added; sales and other ledger activity are not stopped while the count is open.

The public Ledger route `POST /api/v1/movements` rejects `COUNT_ADJUST` with `count_adjust_via_counts_only`. The Counts service is the authorized path: it calls `postMovement(...)` internally during approval, rather than asking a client to post a count movement directly.

## API surface

All routes require authentication and are mounted under `/api/v1/counts`.

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/counts` | Create an `OPEN` count (`siteId`, `scope`, and the matching `locationId` or `categoryId`). |
| `GET` | `/counts` | List permitted count headers; filterable by status, site, and limit. |
| `GET` | `/counts/:countId` | Return the counter's blind view or an approver's review view. |
| `POST` | `/counts/:countId/lines` | Add physical count lines and server-captured ledger expectations. |
| `POST` | `/counts/:countId/submit` | Validate completion and move the count to `SUBMITTED`. |
| `POST` | `/counts/:countId/approve` | Approve a submitted count and atomically post its variance if role and variance rules allow it. |
| `POST` | `/counts/:countId/reject` | Reject a submitted count with a reason. |
| `POST` | `/counts/:countId/post` | Legacy recovery for counts left `APPROVED` by a version deployed before atomic approval posting. New counts post during approval. |

`GET /counts/:countId` returns `view: "counter"` with lines that omit expected values to the counter. Eligible non-counter approvers receive `view: "review"` with expected, counted, and variance values. Count list results contain headers only.

## Submission and approval: request/response and ledger boundary

Both actions are authenticated using the middleware-populated `AuthContext`; the client does not send the acting user, company, status, expected stock, or approval result in the body.

### Submit

```http
POST /api/v1/counts/{countId}/submit
Authorization: Bearer <token>
Content-Type: application/json

{}
```

The body may be omitted. The service verifies that the caller is the counter, is assigned to the count's site, the count is `OPEN`, and it has at least one complete line. It then changes the status to `SUBMITTED` and returns the count header (`CountSummaryDTO`); no line quantities or ledger movement are returned or written.

### Approve

```http
POST /api/v1/counts/{countId}/approve
Authorization: Bearer <token>
Content-Type: application/json

{}
```

The body may be omitted. Optionally, it may include `reasonCode` and `note` for the ledger movement. The service verifies the approver role/site, prevents self-approval, requires `SUBMITTED`, and enforces the role-specific variance threshold. It records the approver, posts the `COUNT_ADJUST` movement through the Ledger, and changes status to `POSTED` in one transaction. If the movement fails, the approval is rolled back too. The response is the count header; no variance means there is no ledger movement.

### Which count steps use the ledger?

| Count step | Counts module responsibility | Ledger responsibility |
|---|---|---|
| Add lines | Collect physical figures, enforce the chosen location/category scope, and persist line snapshots. | `getStockOnHand(..., { skipCountBlinding: true })` supplies the full expected quantity/pieces inside the same transaction. The bypass is an internal server-side option, never request-controlled. |
| Submit | Check completion and transition `OPEN` → `SUBMITTED`. | None; no stock movement is created. |
| Approve | Enforce role, separation of duties, and variance limit; record approval and final `POSTED` state. | In the same transaction, the Count service calls `postMovement(...)` to write `COUNT_ADJUST` when there is a quantity variance. The public movement endpoint rejects client-supplied count adjustments. |
| Reject | Enforce role and separation of duties, then record the rejection. | None; no stock movement is created. |
| Legacy post action | Complete a pre-upgrade count that is already `APPROVED`. | Posts through the same Ledger service and marks the count `POSTED` transactionally. |

Approval is the point at which the authorized correction is applied. Stock changes only through the append-only Ledger. The API errors for submit/approve follow the Counts error format described below; in particular, invalid state returns `409`, permission failures return `403`, and database availability failures return `503`.

## Transaction and ledger guarantees

- Each count operation uses `withCompany(appPrisma, auth.companyId, ...)` to set the company scope and run database work transactionally.
- Count rows are locked while transitions and line updates are in progress, preventing concurrent requests from changing the same count at once.
- Adding lines reads the expected quantities through the ledger within the count transaction; the client cannot choose the expected balance or timestamp.
- Approval invokes the existing ledger movement service with `MovementType.COUNT_ADJUST`, the approved user, a count reference, and an idempotency key derived from the count ID.
- A ledger validation failure aborts the approval transaction, so neither the approval nor `POSTED` state is persisted without its corresponding stock movement.
- If posting the movement fails, its ledger error is translated into a Counts error response.
- After commit, stock-change notifications are published from the ledger result. Notification failure is logged and does not undo the committed count.
- Database constraints protect non-negative count quantities/pieces, positive supplied lengths, and the rule that the counter cannot approve their own count.

## Roles, validation, and error behavior

- The counter is always the authenticated user; server-managed company, count status, approver, expected quantities, and timestamps are rejected if supplied by a client.
- Creating and editing a count requires site assignment. Approver actions require a role permitted to post `COUNT_ADJUST` at that site.
- Lines are limited to 200 per request; quantities are parsed as exact decimals and count lines are unique by item, location, grade, and length within a count.
- Errors use the Counts error shape (`error`, `message`, optional `details`). Invalid input returns `400`, permission failures `403`, missing records `404`, conflicting state `409`, and unavailable/busy database conditions `503`. Unexpected errors are logged and return `500`.

## Alignment with `design.md` (§4.5, R24-R26)

The current Count/Ledger code covers these design requirements:

| Design requirement | Current implementation |
|---|---|
| R24 — keep counts blind | The counter's `OPEN`/`SUBMITTED` location or category buckets are excluded from stock buckets and totals. Count-line snapshots use a server-only bypass. Insufficient-stock errors mask the available quantity for blinded buckets. |
| R25 — controlled count approval | Submission requires complete lines; only eligible approvers can approve; self-approval is blocked; manager approval enforces the 0.5% limit and administrator approval is required above it or when expected is zero. |
| R26 — sales continue during a count | The count does not lock or pause normal movement posting. Posting applies a `counted - expected` delta rather than overwriting the bucket. |
| §4.2 — one ledger write path | Count adjustments go through `postMovement(...)`; the public movement endpoint rejects client-supplied `COUNT_ADJUST`. |
| §4.5 — approval posts the adjustment | Approval, the ledger movement (when there is a variance), and the `POSTED` state are committed in one company-scoped transaction. |
| §4.2 — transaction and retry safety | The movement uses a count-derived idempotency key; a failed ledger write rolls back approval and status updates. |

### Migration and verification

- **Database migration added:** `20261210100800_add_count_scope_targets` adds nullable `count.location_id`/`count.category_id` columns and company-scoped foreign keys to `location` and `category`. It skips columns or constraints already present, so it can also reconcile a database where these fields were created before the migration was checked in.
- **Verification status:** Focused approval and validator tests were added. Typecheck and tests have not been run after these changes because terminal execution was unavailable. Database migration application and full lifecycle integration tests also remain unverified.

## Main implementation files

- `api/src/modules/counts/routers.ts` — authenticated routes and dependency contract.
- `api/src/modules/counts/controller.ts` — request/response and error handling.
- `api/src/modules/counts/validator.ts` — strict request validation and server-owned field rejection.
- `api/src/modules/counts/service.ts` — workflow, ledger reads, variance checks, and ledger posting.
- `api/src/modules/counts/repository.ts` — count persistence, line snapshots, and row locking.
- `api/src/modules/ledger/service.ts` — stock reads and append-only movement posting.
- `api/src/modules/ledger/types.ts` — shared auth, movement, and stock DTO types.
- `api/src/app.ts` and `api/src/server.ts` — router mount and runtime dependency wiring.
- `api/prisma/schema.prisma` and `api/prisma/migrations/` — Count schema and database migration history.
- `docs/design.md` — product rules R24-R26 and count approval policy.
