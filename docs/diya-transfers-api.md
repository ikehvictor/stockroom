## StockRoom - Transfers API

**Owner:** Nithiya Sri K (`NithiyaSriK22`)  
**Module:** Transfer and stock-request workflow  
**Status:** Transfer routes are mounted through `api/src/app.ts`; see
[`transfers-module-integration.md`](./transfers-module-integration.md) for runtime integration notes.

---

## 1. Scope

The transfer module implements BRD requirements R18-R21 and rules 1, 5 and 8:

- Dispatch stock from a source site to a destination site.
- Move dispatched stock through a company `TRANSIT` site while it is on the truck.
- Receive all lines at the destination.
- Record quantity, piece and weight shortfalls.
- Close short transfers with a reason and, where required, a supervisor note.
- List open shortfalls and stock currently in transit.
- Create and fulfil stock requests.
- Print the data required for a yard transfer note.

The implementation is in `api/src/modules/transfers/`:

- `routes.ts` - Express routes and dependency contract.
- `controller.ts` - authenticated HTTP handlers.
- `validator.ts` - request validation.
- `service.ts` - transfer workflow and business rules.
- `repository.ts` - Prisma and guarded database operations.

The transfer router is mounted with `app.use("/api/v1", createTransferRouter(deps.transfers))`.
The runtime dependencies are supplied by `api/src/server.ts`.

### Integration with other modules

- **Authentication:** `routes.ts` invokes the shared auth middleware. `controller.ts` reads the
  middleware-provided `res.locals.auth`; clients cannot supply the actor or company identity.
- **Database and tenancy:** `server.ts` passes the restricted application Prisma client. The
  service uses `withCompany(...)` for company-scoped transactions, and the repository receives
  that transaction rather than creating another Prisma client.
- **Item master:** dispatch and stock-request creation read items and allowed unit conversions
  from the existing item data.
- **Ledger:** dispatch, receive, and close call the existing `postMovement(...)` service. They
  do not write stock balances directly; transfer state and ledger entries share a transaction.
- **Counts and stock readers:** these remain separate modules but use the same Ledger. A transfer
  completed before a count line is recorded is included in its expected balance. Transfers remain
  allowed during open counts, and count approval posts only the saved `countedQty - expectedQty`
  variance, preserving subsequent ledger movements without rewriting the count snapshot. Transfer
  read endpoints suppress records that overlap the caller's active blind count; dispatch and
  receipt remain available.
- **Live notifications:** `server.ts` supplies an `onStockChanged` callback, but the transfer
  service publishes Ledger change events after dispatch, receive, and shortfall-close
  transactions commit. Callback failures are logged and do not roll back stock changes.
- **Dispatch retries:** callers can send `Idempotency-Key`; the service stores it with a hash of
  the request. Retrying with the same key and payload returns the original transfer. Reusing the
  key with a different payload returns `409`.
- **Showroom in-transit visibility:** showroom managers and staff see only `GOOD` grade in
  `/transfers/in-transit`; yard and administrator roles can see all grades.

## 2. Transfer Status

```text
dispatch -> IN_TRANSIT
receive  -> CLOSED or SHORT_OPEN
close    -> CLOSED
```

Only `IN_TRANSIT` transfers can be received. Only `SHORT_OPEN` transfers can be closed.
`CLOSED` is terminal, and a transfer cannot return to `IN_TRANSIT`.

## 3. Dispatch

`POST /api/v1/transfers`

The dispatching role must be `YARD_SUPERVISOR`, `SHOWROOM_MANAGER`, or `ADMINISTRATOR`.
Non-administrators must be assigned to the source site; administrators do not require a site
assignment. Showroom managers can dispatch godown items from their assigned showroom, while the
existing yard-only rule for steel and cement still applies.

The request contains:

- `fromSiteId`
- `toSiteId`
- `truckNo`
- `driver`
- `slipNo`
- optional `weightOutKg`
- `lines[]`, each containing `itemId`, `unit`, `qty`, optional `pieces`, `grade`, `lengthMm` and `locationId`

Dispatch clients may include an `Idempotency-Key` header and should reuse it when retrying the
same request after a timeout.

Validation and workflow rules:

- Source and destination must be different.
- Source and destination cannot be `TRANSIT` sites.
- Showroom-to-showroom transfers are allowed for godown items (D-010).
- Steel and cement must be dispatched from a `YARD`; they cannot be dispatched from a showroom.
- The company must have an active `TRANSIT` site.
- Quantities are exact decimals and are converted to the item base unit when a valid conversion exists.
- Piece counts are required for piece-tracked items and are rejected for items that do not track pieces.
- Duplicate item, grade, length and location lines are rejected.

Dispatch reserves a transfer number, creates a transfer and a truck-specific transit location, and posts
one `TRANSFER_OUT` ledger movement:

1. Stock leaves the source site.
2. The same quantity enters the truck's transit location.
3. The transfer starts in `IN_TRANSIT`.

Transfer numbers use `T-000001`, `T-000002`, and so on. Gaps can occur if a dispatch transaction rolls back.

## 4. Receive

`POST /api/v1/transfers/:id/receive`

The receiving role must be `SHOWROOM_MANAGER`, `YARD_SUPERVISOR`, or `ADMINISTRATOR`. The actor must be
assigned to the destination site unless they are an administrator.

The request contains optional `weightInKg` and one answer for every transfer line:

- `lineId`
- `receivedQty`
- optional `receivedPieces`
- optional `locationId`
- optional `reasonCode`
- optional `note`

Every transfer line must be answered exactly once. A received quantity cannot be negative or exceed the
dispatched quantity. For piece-tracked items, the received piece count is checked independently of
weight; a line can be short in either dimension or both. Any short line requires a reason.

Stock is posted from the truck transit location to the destination location. This creates a
`TRANSFER_IN` ledger movement. A transfer becomes `SHORT_OPEN` when:

- a quantity or piece shortfall exists, or
- the received weight differs from dispatched weight by more than 0.5%.

Otherwise it becomes `CLOSED`.

The receive is guarded by an `updateMany` that changes status only from `IN_TRANSIT`, so two concurrent
requests cannot receive the same transfer twice.

## 5. Close a Short Transfer

`POST /api/v1/transfers/:id/close`

The closing role must be `SHOWROOM_MANAGER`, `YARD_SUPERVISOR`, or `ADMINISTRATOR`. Non-administrators
must be assigned to either the source or destination site.

The close step:

- Requires `SHORT_OPEN`.
- Requires a reason code when a quantity or piece shortfall remains.
- Requires a supervisor note when the weight difference exceeds 0.5%.
- Uses a guarded status update so the transfer cannot be closed twice.
- Posts remaining truck quantities and pieces as `TRANSFER_SHORT`; either dimension may be zero
  when the other still has a shortfall.

The shortfall is removed from the truck/transit balance and the transfer becomes `CLOSED`.

## 6. Read and Note Routes

| Method | Route | Purpose |
|---|---|---|
| `GET` | `/api/v1/transfers/:id` | Get one transfer |
| `GET` | `/api/v1/transfers` | List transfers; supports status, site and limit filters |
| `GET` | `/api/v1/transfers/shortfalls?siteId=` | List open short transfers |
| `GET` | `/api/v1/transfers/:id/note` | Get printed yard transfer-note data |
| `GET` | `/api/v1/transfers/in-transit?productId=` | List current transit stock and carrying transfers |

Readers may view transfers across their company. Write actions remain restricted to the role and site
rules above.

## 7. Stock Requests

The same module implements the R21 stock-request workflow:

| Method | Route | Purpose |
|---|---|---|
| `POST` | `/api/v1/stock-requests` | Create a request |
| `GET` | `/api/v1/stock-requests` | List requests |
| `POST` | `/api/v1/stock-requests/:id/fulfil` | Fulfil a request |

Showroom managers or administrators can create requests from a yard to a showroom. A request is
marked fulfilled by a yard supervisor or administrator assigned to the yard; that endpoint updates
request status and does not itself dispatch a transfer.

## 8. Atomic Stock and Ledger Updates

Dispatch, receive and close run inside the Prisma transaction owned by the service.
The transfer row and lines, transit location, status changes and stock ledger movements are committed
together. A failed stock check or ledger post rolls back the complete operation.

Ledger movements use idempotency keys:

- Dispatch: `transfer:{transferId}:dispatch`
- Receive: `transfer:{transferId}:receive`
- Close: `transfer:{transferId}:close`

This prevents a replayed step from posting the same stock movement twice.

## 9. Tenant and Site Security

- Every transfer query is scoped by `companyId`.
- Composite foreign keys keep sites, locations and users in the same company.
- Dispatch, receive and close verify the actor's `UserSite` assignments.
- Readers can see company transfers, but write actions are role- and site-restricted.
- The transfer router accepts the authentication middleware as a dependency.
- Request bodies reject unknown fields and spoofed actor or company fields.

## 10. Main Data Models

The Prisma models are in `api/prisma/schema.prisma`:

- `Transfer`
- `TransferLine`
- `StockRequest`
- `StockRequestLine`

`TransferStatus` contains `IN_TRANSIT`, `SHORT_OPEN`, and `CLOSED`.

## 11. Verification Status

The router is now mounted and uses the injected restricted application Prisma client. The latest
reported API test run had one failing Ledger permission test; its authorization check has since
been reordered, but that test and the newly added transfer tests have not yet been rerun. New
Prisma migrations add stock-request RLS/grants and dispatch idempotency storage. See
[`transfers-module-integration.md`](./transfers-module-integration.md) for the status and
verification commands to rerun.
