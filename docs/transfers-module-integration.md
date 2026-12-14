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
- An `onStockChanged` callback intended to publish Socket.IO events.

The auth middleware sets `res.locals.auth`; the controller converts its `userId`, `companyId`,
and `role` into the transfer service's actor. The router fails closed when authentication or
the application database is unavailable.

Each service operation runs through `withCompany(appPrisma, companyId, ...)`. This opens a
company-scoped transaction and sets the PostgreSQL RLS company context. The repository takes
that transaction as its first argument. Transfer records, status changes, and ledger movements
therefore share the same transaction.

## Integration with other modules

### Authentication

Transfer handlers never trust actor or company identifiers from request bodies. They use the
verified `AuthContext` supplied by the existing auth middleware. The service separately checks
roles and `UserSite` assignments for dispatch, receipt, close, request creation, and fulfilment.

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

The stock movement and corresponding transfer changes commit or roll back together. Decimal
quantities are passed to Ledger as strings to preserve precision. Transfer movement idempotency
keys use `transfer:{id}:dispatch`, `transfer:{id}:receive`, and `transfer:{id}:close`.

### Counts and other stock readers

Counts and Transfers are separate routers, but both use the same Ledger and restricted
application database. Because transfers post normal ledger movements, ledger-based stock reads
and count snapshots observe their effects; Transfers does not update `stock_balance` directly.

### Socket.IO stock notifications

`server.ts` passes `onStockChanged` into the transfer router, but the current transfer service
does not yet call that callback after ledger posts. Consequently, transfer movements update the
ledger transactionally, but do not currently publish `stock.changed` events through Socket.IO.
This is a remaining integration item if clients rely on live stock refreshes after transfers.

## Workflow and safety rules

- Status flow: new dispatch → `IN_TRANSIT` → `CLOSED` or `SHORT_OPEN` → `CLOSED`.
- A guarded status update prevents receiving or closing the same transfer more than once.
- A receive request must answer each transfer line exactly once; a short line needs a reason.
- A weight discrepancy above 0.5% makes the transfer short-open; closing requires a supervisor note.
- The service validates company ownership and role/site permissions; repository lookups are
  company-scoped.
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

## Verification

The API test run reported 161 passing tests and one failing Ledger permission test; the related
`getMovementById` check was reordered to validate site authorization before applying blind-count
filtering. That test change has not yet been rerun. The web test suite passed (50 tests) in the
reported run. Re-run the API typecheck and tests after the latest changes before release.
