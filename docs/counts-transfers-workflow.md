# Counts and Transfers: Workflow and Implementation

This document explains how stock counts and inter-site transfers work together in
StockRoom. Both modules use the shared Ledger; neither module writes stock balances
directly.

## At a glance

```text
Transfer dispatch ──> TRANSFER_OUT ──> source stock decreases, transit stock increases
Transfer receive  ──> TRANSFER_IN  ──> transit stock decreases, destination stock increases
Transfer close    ──> TRANSFER_SHORT ──> remaining shortfall is removed from transit

Count line entry  ──> read current Ledger balance and save expected quantity
Count approval    ──> COUNT_ADJUST of counted quantity minus saved expected quantity
```

All writes use a company-scoped transaction. A transfer's workflow state and its
Ledger movement commit or roll back together. Count approval and its Ledger adjustment
are likewise atomic.

## Count workflow

1. **Create a count** — `POST /api/v1/counts` creates an `OPEN` count for a site and a
   location or category scope. The authenticated user becomes the counter.
2. **Enter counted lines** — `POST /api/v1/counts/:id/lines` records physical quantities.
   For each line, the service reads on-hand stock from the Ledger in the same transaction
   and saves that value as `expectedQty`, along with the physical `countedQty`.
   The client cannot provide the expected quantity.
3. **Submit** — the counter submits a complete count. An `OPEN` count becomes `SUBMITTED`.
4. **Approve or reject** — an authorized approver checks the variance. The counter cannot
   approve their own count. Approval thresholds determine whether an administrator is
   required.
5. **Post the adjustment** — approval posts a `COUNT_ADJUST` movement for each line's
   `countedQty - expectedQty` delta and marks the count posted in the same transaction.

While a counter's count is `OPEN` or `SUBMITTED`, Ledger stock reads hide quantities in
that count's scope from that counter. The internal count snapshot explicitly bypasses
that blind-read filter so it can save the expected balance.

## Transfer workflow

1. **Dispatch** — `POST /api/v1/transfers` validates the source, destination, items,
   units, pieces, role, and site access. It creates an `IN_TRANSIT` transfer and posts
   `TRANSFER_OUT`: stock leaves the source and enters a dedicated location at the
   company's `TRANSIT` site.
2. **Receive** — `POST /api/v1/transfers/:id/receive` records quantities and pieces
   received at the destination. `TRANSFER_IN` moves received stock from transit to the
   destination. Any shortfall is recorded with its reason and leaves the transfer
   `SHORT_OPEN`.
3. **Close a shortfall** — `POST /api/v1/transfers/:id/close` posts `TRANSFER_SHORT`
   to remove the remaining unreceived stock from transit, then closes the transfer.

Dispatch, receive, and close publish stock-change notifications after their transactions
commit. Transfers can proceed while a count is active; a count does not freeze stock
movements.

## How the workflows interact

- **Shared source of truth:** Counts reads Ledger balances. Transfers changes stock only
  by posting Ledger movements, so transfer activity appears in later stock reads and
  count snapshots.
- **Snapshot timing:** a count line's expected balance is captured when that line is
  entered, not when the count is created. A transfer completed before line entry is
  included in the expected balance.
- **Movements after snapshot:** count approval posts only the saved difference
  (`countedQty - expectedQty`); it does not set the live balance to the physical count.
  Later Ledger movements, including transfers, therefore remain in the balance.
  Existing count lines are not recalculated when a transfer happens.
- **Blind-count reads:** during the counter's own `OPEN` or `SUBMITTED` count, transfer
  detail, list, note, shortfall, and in-transit reads suppress transfers overlapping the
  blind scope. This is a read restriction only; it does not block dispatch or receipt.
- **Scope matching:** category counts match transfers containing an item in that category
  at the counted site. Transfer lines do not persist their source location, so a location
  count conservatively hides transfers that touch that site rather than trying to infer
  which line came from that location.
- **Other users:** the blind-count filter is scoped to the current counter. Authorized
  users who are not counting continue to use normal role and site permissions.

## Implementation map

| Concern | Implementation |
|---|---|
| Count creation, line snapshots, submission, and approval | `api/src/modules/counts/service.ts` |
| Count persistence and scoped row locking | `api/src/modules/counts/repository.ts` |
| Transfer dispatch, receive, close, and count-aware reads | `api/src/modules/transfers/service.ts` |
| Transfer persistence and guarded state transitions | `api/src/modules/transfers/repository.ts` |
| Shared stock movement and stock reads | `api/src/modules/ledger/service.ts` |
| Active blind-count scope lookup and bucket matching | `api/src/modules/ledger/count-scope.ts` |
| Router registration | `api/src/app.ts` and `api/src/server.ts` |

## Implementation sequence

When adding or changing this integration:

1. Keep transfer stock writes routed through Ledger `postMovement`; never directly update
   stock balances in the transfer service.
2. Keep the transfer record/status update and Ledger movement in the same
   `withCompany` transaction.
3. Capture each count line's expected quantity from Ledger stock inside the count
   transaction. Keep the explicit internal bypass for the counter's blind-read filter.
4. At count approval, post the stored variance, not an absolute replacement balance.
5. Apply the shared blind-scope lookup to transfer read endpoints that could reveal
   quantities. Do not apply it to dispatch/receive authorization or block those movements.
6. Preserve company scoping, role/site checks, and post-commit notification behavior.
7. Test both sides: transfers remain allowed during an active count; covered transfer
   details and balances stay hidden from that counter; count approval posts the saved
   delta; a dispatch/receipt after line entry does not get overwritten by count approval.

Focused checks:

```powershell
Set-Location C:\Users\diyan\stockroom\api
npm run typecheck
npm exec -- vitest run test/transfers.test.ts test/counts-approval.test.ts test/ledger.test.ts
```
