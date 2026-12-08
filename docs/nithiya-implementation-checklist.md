# Nithiya – Design Approval Checklist (Module 1 & Module 3)

**Owner:** Nithiya Sri K (`NithiyaSriK22`)  
**Modules covered:** Module 1 (Organisation and Authentication) & Module 3 (Stock Movement Ledger API)  
**Source status:** [`docs/design.md`](design.md) is currently `DRAFT for approval` (`Approved by: _not yet_`). [`docs/team.md`](team.md) is `PROPOSED`.  
**Missing local artifacts:** `docs/private/` (client BRD and `KBM_ITEMMASTER_17NOV.xlsx`) is git-ignored and not present in the local repository. Open points that depend on the BRD text are marked clearly below rather than guessed.  
**Update note (2026-12-03):** Incorporates client clarifications received via WhatsApp on **27 November 2026** (recorded in [`docs/decisions.md`](decisions.md) as `D-009`–`D-012`), kept separate from the original `docs/design.md` draft defaults.

---

## Part A: Client Open Points (`OP 1`–`OP 6` from `docs/design.md` §11)

### 1. OP 1 – Actual versus standard steel weight (`OP 1 / Q6`)
- **Status:** **UNRESOLVED** (no new client clarification on 27 Nov 2026).
- **Original `docs/design.md` draft default:** Average actual weight of the bucket (`n × (bucket_kg ÷ bucket_pieces)` computed from the locked `stock_balance` row; the last piece takes all remaining kg so `qty` and `pieces` reach zero together). Issuing by kilo shows the nearest whole number of bars and posts after user confirmation (`Q2`).
- **What needs confirmation:** Whether issues and cuts use actual bucket average weight or standard theoretical weight (`kg_per_m × length_mm`), and whether the `Q2` confirmation flow is approved.
- **Who must confirm:** Client (Mr. Subramaniam), Mentor (Shaurya Pandey), Victor (Item Master & Units), Nithiya (Ledger), Diya (Cutting).
- **Impact on my modules:**
  - *Module 1:* None.
  - *Module 3:* Determines how `postMovement` calculates `qty` and `pieces` on `ISSUE` and `CUT` lines for items with `tracks_pieces = true`, and ensures `qty = 0` and `pieces = 0` invariants (`CHECK (NOT tracks_pieces OR (pieces = 0) = (qty = 0))`) hold without rounding drift.

### 2. OP 2 – Store-to-store transfers (`OP 2`)
- **Status:** **RESOLVED (Business Rule Confirmed — WhatsApp, 27 Nov 2026, `D-010`).**
- **Original `docs/design.md` draft default:** Supported by the schema and design, switched off by a global configuration setting (Showroom Manager can dispatch only if OP 2 allows store-to-store transfers, per `docs/design.md` §7).
- **Client clarification (WhatsApp, 27 Nov 2026):**
  - Showroom-to-showroom transfers are **allowed for godown items**.
  - **Steel** must move **only from a stock yard**.
  - **Cement** must move **only from a stock yard**.
  - Steel and cement transfers must therefore go through a stock yard (never showroom-to-showroom).
- **What still needs team confirmation / design update:** Update `docs/design.md` §7 & §11 from a single global toggle to item-category/site-kind transfer rules; confirm exact category/item classification used to identify `Steel`, `Cement`, and godown items across Item Master, Transfers, and Ledger.
- **Who must confirm:** Nithiya (Org `Site.kind` & Ledger), Diya (Transfers validation), Victor (Item Master categories), Mentor.
- **Impact on my modules:**
  - *Module 1:* `Site.kind` (`YARD`, `SHOWROOM`, `TRANSIT`) is essential for transfer origin validation; a simple boolean "allow store-to-store" company setting is insufficient on its own.
  - *Module 3:* `postMovement` (and Diya's Module 5 Transfers before calling `postMovement`) must respect category/site transfer constraints so `Steel` and `Cement` `TRANSFER_OUT` movements only originate from `Site.kind === 'YARD'`.

### 3. OP 3 – Tiles by box or square feet (`OP 3 / Q32`)
- **Status:** **BASE UNIT RESOLVED; RECEIPT/LOT MODELING REQUIRES TEAM DESIGN CONFIRMATION (WhatsApp, 27 Nov 2026, `D-011`).**
- **Original `docs/design.md` draft default:** Tiles stay in `BOX` as `base_unit`; `SQFT` is for display only (`10.76` in the item file is held back in `api/src/modules/loader/rules.ts` because it is sq ft per sq m, not box coverage). `ItemUnit` stored a single `base_per_unit` conversion per item.
- **Client clarification (WhatsApp, 27 Nov 2026):**
  - Tiles must be stocked by **`BOX`**.
  - **Coverage per box can differ between receipts/lots.** Store coverage-per-box against each **receipt/lot**, **not** as a single permanent item-level value.
  - Store **shade/lot number** against each receipt because shades may differ across lots.
- **What needs confirmation:**
  1. How Victor's Item Master (`Item` / `ItemUnit`) separates permanent units from receipt/lot-level tile coverage (do not silently modify the shared `Item` model).
  2. Whether `shade` / `lotNo` and `coveragePerBox` live only on Receiving tables (`Receipt` / `ReceiptLine`, Module 4 — Nithiya) or whether ledger buckets (`MovementLine` / `StockBalance` in Module 3) must also track lot/shade when issuing or transferring tiles.
- **Who must confirm:** Victor (Item Master & Loader), Nithiya (Module 3 Ledger & Module 4 Receiving), Diya (Transfers/Counts), Mentor, Client (if lot-level stock selection on issue/transfer needs confirmation).
- **Impact on my modules:**
  - *Module 1:* None.
  - *Module 3:* Base unit `BOX` is confirmed (`MovementLine.qty` & `StockBalance.qty` in `BOX`). Must confirm whether ledger buckets stay `(company_id, item_id, site_id, location_id, grade, length_mm)` or need a lot/shade dimension before freezing the Module 3 schema.

### 4. OP 4 – Steel weight without weighbridge (`OP 4`)
- **Status:** **PREVIOUS DRAFT DEFAULT SUPERSEDED — MARKED AS EXCEPTIONAL CASE REQUIRING CLIENT CONSULTATION (WhatsApp, 27 Nov 2026, `D-012`).**
- **Original `docs/design.md` draft default:** At a site without a weighbridge (`site.has_weighbridge = false`), `weight_in = dispatched weight` and the 0.5% weight difference check is skipped (`docs/design.md` §11).
- **Client clarification (WhatsApp, 27 Nov 2026):**
  - Showrooms do **not** hold steel.
  - Steel moves **only from a stock yard**.
  - Therefore, transfers to locations without a weighbridge should **not normally occur**.
  - If such a transfer ever occurs, **the client must be consulted before implementing a weight-recording method** (do **not** assume standard weight, estimated weight, or any alternative method).
- **What needs confirmation:** Update `docs/design.md` §11 to remove the unapproved `weight_in = dispatched weight` fallback; confirm with Diya & Mentor how Module 5 Transfers / Module 4 Receiving flag or reject steel transfers to/from a site with `has_weighbridge = false`.
- **Who must confirm:** Client (if exceptional case ever arises), Mentor, Diya (Transfers), Nithiya (Module 1 `Site` & Module 4 Receiving).
- **Impact on my modules:**
  - *Module 1:* `Site.hasWeighbridge` (`Boolean`) remains required on `Site`.
  - *Module 3:* Do not implement any estimated/standard weight fallback inside `postMovement` for non-weighbridge steel transfers.

### 5. OP 5 – Yard steel quantities (`OP 5 / Q27`)
- **Status:** **RULE CONFIRMED; OPENING-STOCK IMPORT BLOCKED UNTIL MARKED EXCEL FILE IS RECEIVED (WhatsApp, 27 Nov 2026, `D-009`).**
- **Original `docs/design.md` draft default:** Yard steel quantities (`QTY_UK`, `QTY_KP`) are held back during item-file loading and not posted as opening stock until the client confirms whether they are in kg or bundles (`docs/design.md` §6, `rules.ts`).
- **Client clarification (WhatsApp, 27 Nov 2026):**
  - **Mr. Murugan** (yard in-charge) will mark each row in the existing Excel file to indicate whether its quantity is recorded in **kilograms** or **bundles**.
  - Rough guidance only: Ukkadam yard (`QTY_UK`) is generally kilograms; Kalapatti yard (`QTY_KP`) is generally bundles.
  - **Authoritative rule:** Do **not** automatically infer units from the yard name. Mr. Murugan's individual row markings are authoritative, and **opening-stock import must not begin until the marked Excel file is received and every row's unit has been verified**.
- **What needs confirmation:** Receipt of the marked `.xlsx` file from Mr. Murugan and verification of every row's unit before running any opening-stock load.
- **Who must confirm:** Mr. Murugan / Client (via Nithiya as Client Lead), Victor (Data Loader & Item Master), Mentor.
- **Impact on my modules:**
  - *Module 1:* None.
  - *Module 3:* Does not block building the Module 3 Ledger API, but **blocks executing opening-stock `OPENING` movement imports** for the client data until the verified file arrives.

### 6. OP 6 – Tamil labels (`OP 6`)
- **Status:** **UNRESOLVED** (no new client clarification on 27 Nov 2026).
- **Original `docs/design.md` draft default:** English UI with all labels centralized in one file so Tamil can be added later (`docs/design.md` §11).
- **What needs confirmation:** Whether Phase 1 requires Tamil UI labels or English-only at launch.
- **Who must confirm:** Client, Mentor, Victor (Frontend Lead).
- **Impact on my modules:**
  - *Module 1 & Module 3:* API responses must return stable machine-readable error codes (`insufficient_stock`, `busy_try_again`, `not_found`, etc.) and enum codes rather than relying on English prose for frontend logic.

---

## Part B: Technical & Schema Decisions Requiring Confirmation

### 7. Exact `ReasonCode` enum values (BRD rule 9)
- **Current draft default:** `docs/design.md` §3.2 specifies `reason_code` on `movement` (and `regrade_request` / `count_line`) using "the fixed list in rule 9; `OTHER` requires a note". The exact enum values are in the client BRD (`docs/private/`), which is not in the local repo.
- **What needs confirmation:** The complete, exact list of `ReasonCode` enum values from BRD rule 9 (and whether `reason_code` is nullable for normal `OPENING` / `RECEIPT` / `TRANSFER_IN` movements or required only for adjustments/regrades/disposals/shortfalls/reversals).
- **Who must confirm:** Nithiya (Client Lead to extract from BRD), Diya (Quality/Counts/Shortfalls), Victor, Mentor.
- **Impact on my modules:** Required before finalizing the `ReasonCode` Prisma enum and `Movement.reasonCode` validation in `postMovement` and `POST /api/v1/movements/:id/reverse`.

### 8. `Company.id` — `UUID` versus `TEXT`
- **Current draft default:** Conflict between existing code and `design.md`:
  - Existing migration `api/prisma/migrations/20261128062642_init/migration.sql` defines `"Company"."id"` as `TEXT NOT NULL` (from `id String @id @default(uuid())` in `api/prisma/schema.prisma`).
  - `docs/design.md` §3.1–3.2 states *"All tables have `id uuid`"* and writes the RLS policy with `::uuid`.
- **What needs confirmation:** Whether to alter `"Company"."id"` (while empty) to `@db.Uuid` so all tables use native PostgreSQL `uuid`, or keep `TEXT` across all Prisma models and adjust the RLS expression (`current_setting('app.company_id', true)` as `text`).
- **Who must confirm:** Nithiya, Victor, Diya, Mentor.
- **Impact on my modules:** Affects every primary key and composite foreign key across Module 1 (`Site`, `Location`, `AppUser`, `UserSite`), Module 2 (`Item`), and Module 3 (`Movement`, `MovementLine`, `StockBalance`), plus RLS SQL policies.

### 9. Site code conventions (`Q40`)
- **Current draft default:** `api/src/modules/loader/rules.ts` uses spreadsheet columns `QTY_GP`, `QTY_SC`, `QTY_SN`, `QTY_UK`, `QTY_KP` (noting Ukkadam and Kalapatti are the two yards, *"site codes to be confirmed, Q40"*). `docs/design.md` §3.2 adds one `TRANSIT` site per company (`kind = 'TRANSIT'`) and default location `MAIN` per site.
- **What needs confirmation:** Canonical `Site.code` values and `Site.name` / `Site.kind` / `Site.hasWeighbridge` for all 5 physical sites plus the `TRANSIT` site code (e.g. `TRANSIT`).
- **Who must confirm:** Client, Nithiya (Module 1), Victor (Module 7 loader mapping), Diya (Module 5 transfers).
- **Impact on my modules:** Needed for Module 1 site seeding/setup and for `postMovement` when looking up `TRANSIT` and `MAIN` locations.

### 10. `UserRole` enum values
- **Current draft default:** `docs/design.md` §7 table lists 6 roles: `Admin`, `Yard Supervisor`, `Purchase`, `Showroom Mgr`, `Showroom Staff`, `Viewer`. Exact Prisma enum identifiers (e.g. `ADMIN`, `YARD_SUPERVISOR`, `PURCHASE`, `SHOWROOM_MGR`, `SHOWROOM_STAFF`, `VIEWER`) are not yet frozen in `schema.prisma`.
- **What needs confirmation:** Exact enum member names for `UserRole` and which roles are allowed to post each `MovementType` directly vs through workflow endpoints (Receipts, Transfers, Counts, Regrades), plus `Q44` quick user-switch rules on shared yard PCs.
- **Who must confirm:** Nithiya (Module 1 & 3), Diya (Module 5 & 6), Victor (Frontend & Module 2), Mentor.
- **Impact on my modules:** Required for `AppUser.role`, JWT claims, `POST /api/v1/auth/login`, role-based `postMovement` authorization, and `GET /api/v1/stock` showroom `GOOD`-only visibility rules.

### 11. `StockBalance.costValue` precision & cost rules (`Q14`)
- **Current draft default:** `docs/design.md` §3.2 defines `MovementLine.qty` as `numeric(18,3)` and `MovementLine.unit_cost` as `numeric(14,4)`, and lists `StockBalance.cost_value` without specifying exact `(precision, scale)`. `design.md` §4.5 & §11 (`Q14`, `Q36`) states outgoing lines use bucket average cost (`cost_value ÷ qty`), regrades carry cost, seconds are valued at 50% and scrap at nil on statements, and opening rows with no `RATE` load at cost `0`.
- **What needs confirmation:** Exact SQL decimal type for `StockBalance.cost_value` (e.g. `numeric(18,4)` to hold `qty(18,3) × unit_cost(14,4)` without overflow/truncation), rounding rules for average cost division, and client confirmation on `Q14`.
- **Who must confirm:** Client (`Q14`), Nithiya (Module 3), Mentor.
- **Impact on my modules:** Directly affects `StockBalance` Prisma column definition (`@db.Decimal(...)`) and `postMovement` cost calculation when stock enters or leaves a bucket.

### 12. PostgreSQL RLS strategy (`docs/design.md` §3.1 & Risk K3)
- **Current draft default:** 3-layer company isolation:
  1. `withCompany(companyId, tx => ...)` setting transaction-local `app.company_id`.
  2. Composite keys `(company_id, id)` on every table and composite FKs.
  3. PostgreSQL RLS policies enforced via a non-owner role `stockroom_app` (with `SELECT`/`INSERT` only on `movement` and `movement_line`), `SECURITY DEFINER` function `auth_lookup(login)` for pre-tenant sign-in, and `stockroom_ops` (`BYPASSRLS`) for background jobs. Risk K3 notes falling back to Layers 1 + 2 if RLS is fragile with `@prisma/adapter-pg`.
- **What needs confirmation:** Confirming how `stockroom_app` vs migration-owner roles are provisioned in local `docker-compose.yml`, GitHub Actions CI, and Render staging (`stockroom-db` free plan where Render supplies a single `DATABASE_URL`).
- **Who must confirm:** Nithiya (Module 1), Victor (CI & Render staging lead), Diya (Security/Isolation acceptance test #1), Mentor.
- **Impact on my modules:** Determines how `withCompany`, Prisma client initialization, and integration test database roles are configured in Phases 5 and 8.

### 13. API contracts from BRD Annexure A.3
- **Current draft default:** `README.md` lists the fixed BRD Annexure A.3 endpoints that must not be renamed:
  - `POST /api/v1/auth/login` (Module 1 — Nithiya)
  - `GET /api/v1/stock?productId=` (Module 3 — Nithiya)
  - `POST /api/v1/receipts` (Module 4 — Nithiya)
  - `GET /api/v1/products?search=` (Module 2 — Victor)
  - `POST /api/v1/transfers`, `POST /api/v1/transfers/{id}/receive` (Module 5 — Diya)
  - `POST /api/v1/counts`, `POST /api/v1/counts/{id}/approve` (Module 6 — Diya)
  - `GET /api/v1/health` (Done)
  - Plus Module 3 ledger endpoints (`POST /api/v1/movements`, `GET /api/v1/movements`, `GET /api/v1/movements/:id`, `POST /api/v1/movements/:id/reverse`; **no PUT/PATCH/DELETE**).
- **What needs confirmation:** Exact request/response field names required by the LogicVeda automated platform tests for `POST /api/v1/auth/login` (e.g. `login` vs `username`, token field name) and `GET /api/v1/stock?productId=` (e.g. `productId` query param mapping to `item_id`, site breakdown + in-transit shape, `available` vs `seconds` vs `scrap`).
- **Who must confirm:** Nithiya, Victor, Diya, Mentor (using BRD Annexure A.3).
- **Impact on my modules:** Must be confirmed before writing Phase 4 (`login`) and Phase 10–11 (`stock` & `movements`) route handlers and DTOs so automated BRD tests pass without breaking changes.
