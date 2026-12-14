# Transfers Module and Integration Notes

## Summary

The Transfers module implements stock dispatch, receipt, shortfall close-out, in-transit
queries, and stock requests. It is mounted in the API and uses the existing authentication,
restricted Prisma, and append-only Ledger services rather than opening its own database
client or writing stock balances directly.

## Module files

| File | Responsibility |
|---|---|
| `api/src/modules/transfers/routes.ts` | Defines transfer and stock-request endpoints, requires authentication, and exports `TransferRouterDeps`. |
| `api/src/modules/transfers/controller.ts` | Reads the authenticated context from `res.locals.auth`, validates requests, calls the service, and formats transfer errors. |
| `api/src/modules/transfers/validator.ts` | Validates bodies, query strings, and integer URL IDs; rejects server-managed fields. |
| `api/src/modules/transfers/service.ts` | Applies role/site rules, unit conversion, workflow transitions, and ledger posting. |
| `api/src/modules/transfers/repository.ts` | Performs company-scoped transfer, line, site, location, and request queries using a caller-provided transaction. |

## API endpoints

All endpoints are mounted under `/api/v1`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/transfers` | Dispatch stock. |
| `GET` | `/transfers` | List transfers, optionally filtered by status, site, and limit. |
| `GET` | `/transfers/shortfalls` | List transfers with unresolved shortfalls. |
| `GET` | `/transfers/in-transit?productId=...` | Summarize an item's in-transit stock and open transfers. |
| `GET` | `/transfers/:id` | Read a transfer and its lines. |
| `GET` | `/transfers/:id/note` | Return the data needed for a printed transfer note. |
| `POST` | `/transfers/:id/receive` | Record received quantities and pieces. |
| `POST` | `/transfers/:id/close` | Close a short transfer and write off its remaining stock. |
| `POST` | `/stock-requests` | Create a showroom-to-yard stock request. |
| `GET` | `/stock-requests` | List stock requests. |
| `POST` | `/stock-requests/:id/fulfil` | Mark an open request fulfilled. |

## Runtime integration

`api/src/app.ts` accepts optional transfer dependencies and mounts the router at `/api/v1`.
`api/src/server.ts` provides:

- The restricted application Prisma client (`appPrisma`), not the administrative client.
- The shared JWT authentication middleware.
- An `onStockChanged` callback that publishes Socket.IO events after dispatch, receive, and
  shortfall-close transactions commit.

The auth middleware sets `res.locals.auth`; the controller forwards `userId`, `companyId`,
`role`, and `allowedSiteIds` into the transfer service's actor. The service passes the site
allow-list to Ledger as well, so Ledger's own write authorization agrees with the transfer
service's site check. The router fails closed when authentication or the application database
is unavailable.

Each service operation runs through `withCompany(appPrisma, companyId, ...)`. This opens a
company-scoped transaction and sets the PostgreSQL RLS company context. The repository takes
that transaction as its first argument. Transfer records, status changes, and ledger movements
therefore share the same transaction.

## Integration with other modules

### Authentication

Transfer handlers never trust actor or company identifiers from request bodies. They use the
verified `AuthContext` supplied by the existing auth middleware. The service separately checks
roles and `UserSite` assignments for dispatch, receipt, close, request creation, and fulfilment;
administrators bypass site-assignment checks.

### Item master and units

Dispatch and request creation look up items and their configured units from the shared item
master. The service converts entered quantities to the item's base unit using exact decimal
arithmetic, enforces piece-tracking rules, and rejects conversions that require rounding.

### Ledger

The Ledger remains the only stock mutation path. Transfer operations call its internal
`postMovement` function with the current Prisma transaction and authenticated actor:

- Dispatch posts `TRANSFER_OUT` lines that decrement the source and increment the transit site.
- Receipt posts `TRANSFER_IN` lines that decrement transit and increment the destination.
- Closing a short transfer posts `TRANSFER_SHORT` lines to remove the remaining transit stock.
- A tracked line can be short in weight, pieces, or both. Its transit balance and shortfall
  movement preserve each dimension independently, including a zero-quantity piece-only movement.

The stock movement and corresponding transfer changes commit or roll back together. Decimal
quantities are passed to Ledger as strings to preserve precision. Transfer movement idempotency
keys use `transfer:{id}:dispatch`, `transfer:{id}:receive`, and `transfer:{id}:close`.

Dispatch also accepts an optional `Idempotency-Key` header. When supplied, the key and a
canonical request hash are stored with the transfer. Replaying the same key and payload returns
the existing transfer without posting stock a second time; reusing the key with a different
payload returns `409`. The stored key and hash are omitted from API responses. Clients should
reuse the same key when retrying a dispatch; requests without a key are not deduplicated.

### Counts and other stock readers

Counts and Transfers are separate routers, but both use the same Ledger and restricted
application database. Because transfers post normal ledger movements, ledger-based stock reads
and count snapshots observe their effects; Transfers does not update `stock_balance` directly.
The Ledger's `GET /api/v1/stock?productId=...` includes the transit-site balance in its
`inTransit` field. Transfers remain allowed while a count is OPEN or SUBMITTED, consistent with
the count rule that stock movements continue during a count. A transfer completed before a count
line is recorded is reflected in that line's expected balance. For movements after the line's
snapshot, count approval posts only `countedQty - expectedQty`; it does not replace the live
balance, so later Ledger movements such as transfers remain represented. Count lines are not
rewritten when a transfer occurs. Transfer reads also respect the caller's blind count: affected
transfers are hidden from detail, note, list, shortfall, and in-transit responses while that
count is OPEN or SUBMITTED. Category counts hide transfers containing that category at the
counted site. Because transfer lines do not retain their source location, a location count
conservatively hides all transfers touching that site. These read filters do not block dispatch
or receipt.

### Socket.IO stock notifications

The transfer service publishes the Ledger's changed item/site events only after the transaction
commits. A notification failure is logged and does not undo a successful stock movement.
Showroom managers and staff receive only `GOOD` grade in the in-transit response; yard and
administrator roles retain all grades.

## Contract items still requiring confirmation

- `docs/design.md` still marks exact Annexure A.3 request/response shapes as open. The current
  dispatch validator requires `itemId`, `unit`, `truckNo`, and `driver`; receive requires a
  `lines` array. Do not silently add aliases or defaults until the LogicVeda contract is checked.
- `GET /transfers/:id/note` returns note data, not a PDF or a print-ready A4/letterhead document.
  The web source currently has no transfer print screen or template, so the required output format
  still needs a product decision.
- Weight fields are stored and validated when supplied. `docs/decisions.md` says not to assume
  standard or estimated steel weights for exceptional transfers without a weighbridge; no
  weighbridge capability field is currently available to enforce a conditional weight requirement.

## Workflow and safety rules

- Status flow: new dispatch → `IN_TRANSIT` → `CLOSED` or `SHORT_OPEN` → `CLOSED`.
- A guarded status update prevents receiving or closing the same transfer more than once.
- A receive request must answer each transfer line exactly once; a short line needs a reason.
- A weight discrepancy above 0.5% makes the transfer short-open; closing requires a supervisor note.
- Showroom-to-showroom dispatch is allowed for godown items; steel and cement must originate
  from a yard (D-010).
- The service validates company ownership and role/site permissions; repository lookups are
  company-scoped.
- Dispatch retries are deduplicated when clients supply the same `Idempotency-Key`; keys are
  scoped to the company and bound to a hash of the validated request.
- Stock requests are stored and fulfilled independently. The fulfil endpoint changes request
  status; it does not dispatch a transfer itself.

## Recent integration fixes

- Standardized transfer module filenames to `routes.ts`, `controller.ts`, `validator.ts`,
  `service.ts`, and `repository.ts`, matching their imports.
- Added the exported `TransferRouterDeps` contract and connected the router through `app.ts`
  and `server.ts`.
- Replaced the unconfigured module-level Prisma client with the injected application client
  and company-scoped transactions.
- Connected transfer movement posting to the existing Ledger service and changed decimal
  movement quantities to strings to satisfy the Ledger input type without floating-point
  conversion.
- Added post-commit stock-change publishing and showroom grade filtering for in-transit results.
- Added optional dispatch idempotency keys and company-scoped idempotency storage.
- Kept internal dispatch idempotency metadata out of transfer API responses.
- Added row-level security policies and runtime grants for stock-request tables and sequences.
- Added transfer-focused tests for post-commit notifications, dispatch retries, showroom grade
  visibility, and the D-010 showroom/yard rule.

## Verification

The previously reported API run had 161 passing tests and one failing Ledger permission test; the
related `getMovementById` check was reordered to validate site authorization before applying
blind-count filtering. The transfer-specific tests and the latest transfer changes have not been
run yet. Coverage now also checks transfer visibility under an active blind count and count
adjustments remaining deltas. Apply the new Prisma migrations with
`npm --workspace api run db:deploy`, then run API typecheck/tests before release. The web test
suite passed (50 tests) in an earlier run.
