# StockRoom – Shared Schema & Module Dependency Contract

**Prepared by:** Nithiya Sri K (Owner: Module 1 Organisation/Auth & Module 3 Stock Movement Ledger)  
**Target collaborators:** Victor Ikeh Chibundum (Module 2 Item Master, Module 7 Data Loader, Module 8 Live Updates) & Diya Anna Varghese (Module 5 Transfers/Cutting, Module 6 Counts)  
**Reference:** [`docs/design.md`](design.md) (DRAFT), [`docs/team.md`](team.md) (PROPOSED), & Client WhatsApp Clarifications (27 Nov 2026 in [`docs/decisions.md`](decisions.md) `D-009`–`D-012`)

This document defines the exact boundaries between Module 1 / Module 3 and teammates' modules so no duplicate `Item`, `Site`, or `User` models are created.

---

## 1. Ownership Boundaries (No Duplicate Models)

| Models / Services | Owner | Consumers |
|---|---|---|
| `Company`, `Site`, `Location`, `AppUser`, `UserSite`, `withCompany`, auth middleware, `POST /api/v1/auth/login` | **Nithiya** (Module 1) | All modules |
| `Unit`, `Category`, `Brand`, `Supplier`, `Item`, `ItemSourceKey`, `ItemUnit`, unit conversion helpers | **Victor** (Module 2) | Module 3 (FKs & base unit), Module 4, 5, 6, 7 |
| `Movement`, `MovementLine`, `StockBalance`, `postMovement`, stock-on-hand queries, `GET /api/v1/stock` | **Nithiya** (Module 3) | Module 4 (Receiving/Regrades), Module 5 (Transfers/Cutting), Module 6 (Counts), Module 7 (Opening stock), Module 8 (Live updates) |
| `Transfer`, `TransferLine`, `StockRequest`, `StockRequestLine`, `Count`, `CountLine` | **Diya** (Modules 5 & 6) | Reads `Site`, `Location`, `AppUser`, `Item`; posts stock **only** via `postMovement` |

---

## 2. What Victor Must Provide for Item Master Integration (Module 2 → Module 3)

Before Module 3 (`MovementLine` and `StockBalance`) can add its database foreign keys and validation rules (Phase 6–7), Victor's Item Master schema and module must provide:

1. **Agreed Primary Key Type (`UUID` vs `TEXT`)**
   - Must match `Company.id`, `Site.id`, and `Location.id` so composite foreign keys compile in PostgreSQL.
2. **Prisma Models in `api/prisma/schema.prisma`:**
   - `Unit` (shared table, e.g. `code` PK: `KG`, `PCS`, `M`, `BAG`, `BOX`, `BDL`, `SQFT`, `LTR`, `PKT`, `TIN`, `COIL`).
   - `Category`, `Brand`, `Supplier` (company-scoped, `@@unique([companyId, id])`) — category classification must reliably distinguish `Steel`, `Cement`, `Tiles`, and godown items for transfer validation (`D-010`).
   - `Item` with at least these columns required by the ledger:
     - `id` & `companyId` with `@@unique([companyId, id])` (required for composite FKs `(companyId, itemId)` from `MovementLine` and `StockBalance`).
     - `code` with `@@unique([companyId, code])`.
     - `baseUnit` (references `Unit.code`) — all ledger `qty` values are stored in this unit (confirmed as `BOX` for Tiles per `D-011`).
     - `tracksPieces` (`Boolean`) — copied into `StockBalance.tracksPieces` when a bucket row is created so DB `CHECK (NOT tracks_pieces OR (pieces = 0) = (qty = 0))` holds.
     - `lengthMm` (`Int`) — bar/pipe length in mm (`0` for non-length items), used for length bucket keys.
     - `kgPerM` (`Decimal?`) & `minOffcutMm` (`Int?`) — required for cutting/offcut validation.
     - `active` (`Boolean`) — checked before posting new movements.
   - `ItemUnit` (`companyId`, `itemId`, `unitCode`, `basePerUnit Decimal(18,6)`, `piecesPerUnit Int?`) with composite FK `(companyId, itemId) -> Item(companyId, id)`.
   - **Tiles coverage & shade/lot dependency (`D-011`):** Do **not** store tile `SQFT`-per-`BOX` coverage as a single permanent item-level conversion on `Item` / `ItemUnit` — coverage per box and shade/lot number vary per receipt/lot. Coordinate with Nithiya (Modules 3 & 4) on how lot/coverage metadata is modeled across `Item`, `Receipt` / `ReceiptLine`, and (if needed) `MovementLine` / `StockBalance`, without silently changing the shared `Item` model.
3. **Unit Conversion Service (`decimal.js`, round once)**
   - A pure helper in `api/src/modules/items/` that converts an entered `(qty, unitCode)` to `baseUnit` rounded to 3 decimal places once (`design.md` §5), if API callers submit non-base units.
4. **Opening-Stock Data Load Gate (`D-009`):**
   - Module 7 (Data Loader) must **not** begin opening-stock import (`OPENING` movements) until Mr. Murugan's marked Excel file is received and every row's unit (`KG` vs `BDL`) is verified. Do **not** auto-infer units from yard names (`QTY_UK` / `QTY_KP`).
5. **Live Updates Event Hook Contract (Module 8)**
   - Confirmation of the post-commit event publisher signature (e.g. `emitStockChanged({ companyId, itemId, siteId })`) so `postMovement` triggers `stock.changed` to room `company:<id>:item:<itemId>` only **after** the Prisma transaction commits.

---

## 3. What Nithiya's Module 1 & Module 3 Provide to Diya (Transfers, Cutting & Counts)

Diya's modules (`Transfer`, `TransferLine`, `StockRequest`, `Count`, `CountLine`) will **never** write directly to `movement`, `movement_line`, or `stock_balance`. They depend on Nithiya for:

### From Module 1 (Organisation & Auth)
1. **`Site` & `Location` composite keys:**
   - `Site` exposes `@@unique([companyId, id])`, `kind` (`YARD | SHOWROOM | TRANSIT`), and `hasWeighbridge`.
   - `Location` exposes `@@unique([companyId, siteId, id])` and default `MAIN` location per site.
   - Diya's `Transfer` creates/links a dedicated `Location` inside the company's `TRANSIT` site (`transitLocationId`) with composite FK `(companyId, transitSiteId, transitLocationId)` (or `(companyId, transitLocationId)`) so each truck has isolated in-transit stock.
2. **`AppUser` & `UserSite` context + `withCompany`:**
   - Authenticated `AuthContext` (`companyId`, `userId`, `role`, `allowedSiteIds`).
   - `withCompany(companyId, async (tx) => ...)` transaction wrapper so Diya's `transfer` / `count` updates and `postMovement` run in the **same** PostgreSQL transaction (`maxWait: 10s`, `timeout: 15s`, `503 busy_try_again` on timeout).

### From Module 3 (Stock Movement Ledger API)
1. **Single Transactional Entry Point: `postMovement(tx, ctx, input)`**
   - Accepts an active `tx` (from `withCompany`), actor context (`userId`, `approvedBy`, `role`, `allowedSiteIds`), `type`, `reference`, `idempotencyKey`, `reasonCode`, `note`, and `lines[]` (`itemId`, `siteId`, `locationId?`, `grade`, `lengthMm`, `qty` as `Decimal`/string, `pieces?`, `unitCost?`).
   - Behavior provided to Diya:
     - Validates role and site permission (`TRANSIT` site lines allowed when the actor is authorized at the transfer's sending or receiving site).
     - Resolves missing `locationId` to the site's `MAIN` location.
     - Locks touched `stock_balance` buckets (`SELECT ... FOR UPDATE`) in deterministic sorted order to prevent deadlocks.
     - Computes average unit cost (`cost_value ÷ qty`) and average piece weight (`bucket_kg ÷ bucket_pieces`) for outgoing lines from locked buckets (so Diya's `TRANSFER_OUT`, `TRANSFER_IN`, `TRANSFER_SHORT`, `CUT`, and `COUNT_ADJUST` do not duplicate bucket math).
     - Enforces non-negative stock (`409 insufficient_stock` with item and available stock on `CHECK` failure, rolling back the whole transaction including `transfer` / `count` changes).
     - Enforces `Idempotency-Key` uniqueness on `(company_id, idempotency_key)` so retries never double-post.
     - Returns the created `Movement` (with `id`, `seq`, `createdAt`, `userId`, and posted `lines` with exact `qty`, `pieces`, `unitCost`).
2. **Stock & Ledger Read Helpers for Transfers & Counts:**
   - `getStockOnHand(tx, ctx, filter)` — supports `GET /api/v1/stock?productId=` including in-transit stock (`Site.kind === 'TRANSIT'`) and role-based `GOOD` vs `SECONDS`/`SCRAP` separation.
   - **Blind Count Hook (`design.md` §4.5):** Read helper / query contract allowing Module 6 (Counts) to suppress expected quantities on open counts (`OPEN`) for the counter and snapshot `expected_qty` atomically at line submission (`counted_at`) inside `withCompany` before posting `COUNT_ADJUST` on approval.
   - **No Update/Delete Guarantee:** Movement rows are immutable; any transfer or count correction after posting requires a `REVERSAL` or compensating `COUNT_ADJUST` movement.

### Confirmed Transfer Rules Flagged for Diya (27 Nov 2026 Client Clarifications)
- **Showroom-to-showroom transfers (`D-010`):**
  - `POST /api/v1/transfers` (and stock requests) must allow showroom-to-showroom transfers for **godown items**.
  - **Steel** and **Cement** must move **only from a stock yard** (`fromSite.kind === 'YARD'`); steel and cement transfers must go through a stock yard and must be rejected if originating from a `SHOWROOM` site.
- **Steel without weighbridge (`D-012`):**
  - Showrooms do not hold steel, and steel moves only from a stock yard, so transfers to locations without a weighbridge (`hasWeighbridge = false`) should not normally occur.
  - Do **not** assume standard weight, estimated weight, or `weight_in = dispatched weight`. Flag any non-weighbridge steel transfer as an exceptional case requiring client consultation before implementing a weight-recording method.
