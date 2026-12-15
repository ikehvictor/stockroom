# StockRoom Release 1.0: design document

**Status: DRAFT for approval.** Approved by: _not yet_. Incorporates BRD reconciliation and client WhatsApp clarifications dated **27 November 2026** (recorded in [`docs/decisions.md`](decisions.md) as `D-009`–`D-012`). When the mentor or client approves the remaining open items, record who and when here and in `docs/decisions.md`.

Team No 2 · Kovai Build Mart · Due 1 December 2026 · Drafted by Victor (owner of this task on
LogicVeda). Each module owner in [team.md](team.md) reviews and signs off their part.

This document says **how** we will meet the BRD. References such as R9 are BRD requirements,
"rule 6" is BRD section 11, and "OP 1" is a BRD open point. Questions marked **Q24** are in our
question list to the client. Where a client answer is still pending, the design names the default
we will build and what changes if the answer differs.

## 1. Principles

1. **The ledger is the truth.** Stock changes only by adding movements. Nothing ever updates or
   deletes a movement (R9, R10, rule 10). A mistake is fixed by a reversing movement.
2. **Every row belongs to one company.** Every business table has `company_id`, and the database
   refuses links between companies (R3, Annexure A.2).
3. **Quantities are exact decimals.** Stock is held in the item's base unit as
   `numeric(18,3)`. JavaScript floating point is never used for quantities (R27, rule 1).
4. **Round once, then move exact amounts.** A quantity is rounded to 3 decimals once, when it is
   entered. Every other line of the same movement uses that stored value or its exact negation,
   so a movement can never create or lose stock.
5. **The server enforces every rule.** The web app hides buttons a user cannot use, but the API
   checks role, site and company on every request (BRD section 10).
6. **Every save can be retried safely.** Each write carries an idempotency key, checked at the
   start of the request before anything is changed, so a save resent after a dropped connection
   returns the first result instead of being posted twice (section 4.2).

## 2. Architecture

```mermaid
flowchart LR
  Web["Web app: React 18 + Vite"]
  API["API: Node 22 + Express 5"]
  Worker["Worker: BullMQ jobs"]
  PG[("PostgreSQL 17")]
  Redis[("Redis")]
  Web -->|HTTPS /api/v1| API
  API -.->|Socket.io stock.changed| Web
  API -->|Prisma 7| PG
  Worker -->|Prisma 7| PG
  API -->|queue jobs, pub/sub| Redis
  Worker -->|read jobs| Redis
```

- **API** (`api/src/modules/*`): one folder per module from team.md, each with routes, a service
  (business rules) and tests. Routes never touch Prisma directly; services do.
- **Worker** (`api/src/workers/*`): the item file loader and the nightly ledger check run as
  BullMQ jobs so a long load never blocks a request.
- **Live updates:** after a movement commits, the API publishes `stock.changed` to Socket.io
  rooms (section 8).
- **Hosting:** Render web service (API + Socket.io), Render background worker, Render
  PostgreSQL and Render Key Value (Redis). Daily database backups; restore is demonstrated once
  before release.

## 3. Company-scoped schema

### 3.1 How companies are kept apart

Three layers, so that one mistake in code does not leak data:

| Layer | How | What it catches |
|---|---|---|
| 1. Request scope | `companyId` comes only from the signed-in user's token, never from the URL or body. Every service runs inside `withCompany(companyId, tx => …)`, and every query filters on it. | Normal use |
| 2. Composite keys | Every table has a unique key on `(company_id, id)`. Every foreign key includes `company_id`, e.g. `(company_id, item_id)` → `item(company_id, id)`. Locations also carry their site: `(company_id, site_id, location_id)` → `location(company_id, site_id, id)`. | A row pointing at another company's item, or at a location in a different site, is rejected by PostgreSQL |
| 3. Row-level security | PostgreSQL RLS policy `company_id = NULLIF(current_setting('app.company_id', true), '')::uuid` on every business table. | A query that forgot its filter returns nothing |

How layer 3 works with Prisma and a connection pool:

- `withCompany` opens a Prisma interactive transaction and first runs
  `SELECT set_config('app.company_id', $1, true)`. The `true` makes the setting last only for that
  transaction, so a pooled connection never carries one company's setting into the next request.
  **Every** query, reads included, runs inside `withCompany`; a lint rule bans the bare client
  outside `api/src/lib`.
- The API connects as `stockroom_app`, which does not own the tables, so RLS applies to it.
  Migrations run as the owner.
- Sign-in happens before a company is known. `app_user.login` is unique across all companies, and
  sign-in calls a `SECURITY DEFINER` function `auth_lookup(login)` that returns only that one
  user's id, company, role, active flag and password hash.
- The nightly ledger check and the data loader's cross-company admin tasks use a separate role,
  `stockroom_ops`, with `BYPASSRLS`. It is never used for requests.

A record from another company is answered with **404 not found**, never 403, so its existence is
not revealed (Annexure A.2, acceptance 1).

> **Design note — confirmed requirement vs. proposed implementation:** Company isolation and 404 responses on cross-company access are **confirmed BRD requirements** (R3, Annexure A.2). The 3-layer technical mechanism (`withCompany`, composite keys, PostgreSQL RLS with `stockroom_app` / `stockroom_ops` / `auth_lookup`) is **proposed**. Two technical decisions remain **OPEN** (see section 11):
> 1. **`Company.id` type (`UUID` vs `TEXT`)** — existing initial migration uses `TEXT` whereas this draft writes `uuid`.
> 2. **RLS deployment strategy** — provisioning `stockroom_app` vs `stockroom_ops` on Render's single `DATABASE_URL` vs falling back to Layers 1 + 2 (risk K3).

### 3.2 Tables

> **Note:** `id uuid` below is **proposed** pending confirmation of **`Company.id`: `UUID` vs `TEXT` (OPEN)**. "Inactive" means `active = false`; nothing is deleted (rule 10).

**Organisation** (owner: Diya)

| Table | Main columns | Notes |
|---|---|---|
| `company` | name, active | Exists already (`id` currently `TEXT` in initial migration; `UUID` vs `TEXT` **OPEN**) |
| `site` | company_id, code, name, kind (`YARD`, `SHOWROOM`, `TRANSIT`), has_weighbridge, active | Five real sites, plus one `TRANSIT` site per company for stock on a truck (R19). `kind` (`YARD` vs `SHOWROOM`) is required to enforce Steel/Cement yard-only transfer rules (`D-010`) |
| `location` | company_id, site_id, code (bay, rack, godown, or a transfer number), active | Every site has a default location `MAIN`. Counts are by location or item group (R23). Each dispatched transfer gets its own location in the `TRANSIT` site, so trucks never share stock |
| `app_user` | company_id, name, login (unique across all companies), password_hash (argon2id), role, active | One login per person (R1). Switched off by `active = false` (R4). Exact `UserRole` enum values are **OPEN** |
| `user_site` | company_id, user_id, site_id | Sites where the user may act (R2). Everyone may view all sites |

**Item master** (owner: Diya)

| Table | Main columns | Notes |
|---|---|---|
| `category` | company_id, name | The 10 cleaned groups from the item file |
| `brand`, `supplier` | company_id, name | Cleaned names; spellings in the file map to one row |
| `unit` | code (`KG`, `PCS`, `M`, `BAG`, `BOX`, `BDL`, `SQFT`, `LTR`, …), name | Shared by all companies. File spellings (NOS, Nos., PCS) map to one code |
| `item` | company_id, code, name, category_id, brand_id, size_grade, hsn (text), base_unit, length_mm, kg_per_m, min_offcut_mm, tracks_pieces, active | R5, R8. Unique `(company_id, code)`. `hsn` is text so leading zeros survive. `length_mm` is set for bars and pipes |
| `item_source_key` | company_id, source_key, item_id | Unique `(company_id, source_key)`. Links each name-and-brand spelling in the item file to one item, so reloading finds the same items (section 6) |
| `item_unit` | company_id, item_id, unit_code, base_per_unit `numeric(18,6)`, pieces_per_unit `integer` | R6. "Base units per this unit", e.g. cement `BAG` = 50 kg. For items that track pieces, units are defined in pieces instead (`BDL` = 10 pieces), because their weight comes from the stock itself (section 5). Per item, so brands can differ. **For tiles (`D-011`), do NOT store a permanent item-level coverage-per-box conversion here**, because coverage per box varies by receipt/lot |

Base units we will use: **kg** for steel (with pieces also tracked, R28), **metres** for pipes
(with pieces), **`BOX`** for tiles (confirmed 27 Nov 2026, `D-011`; coverage per box and shade/lot vary by receipt/lot), and the selling unit for everything else (bag, box, piece, litre).

**Ledger** (owner: Nithiya)

| Table | Main columns | Notes |
|---|---|---|
| `movement` | seq (`bigserial`), company_id, type, reference, idempotency_key, reason_code, note, user_id, approved_by, created_at, reverses_id | One business event. Never updated or deleted. Unique `(company_id, idempotency_key)` and unique `reverses_id`. Exact `ReasonCode` enum values are **OPEN** |
| `movement_line` | company_id, movement_id, item_id, site_id, location_id, grade, length_mm, qty `numeric(18,3)`, pieces `integer`, unit_cost `numeric(14,4)` | Signed: positive in, negative out. `qty` is in the base unit. `unit_cost` is the cost per base unit carried with the stock. Whether tiles require lot/shade tracking here is **OPEN** (`D-011`) |
| `stock_balance` | company_id, item_id, site_id, location_id, grade, length_mm, tracks_pieces, qty, pieces, cost_value, version | One row per bucket (section 4.1). Kept in step with the ledger in the same transaction. `CHECK (qty >= 0 AND pieces >= 0)` (R11), with `tracks_pieces` copied from the item when the bucket is created. Transfer shortfalls may temporarily leave weight-only or pieces-only stock in transit until close-out. `cost_value` precision and tiles lot/shade bucket tracking are **OPEN** |

All bucket key columns are `NOT NULL` (grade defaults to `GOOD` and length to 0; `postMovement`
fills in the site's `MAIN` location when none is given), so every bucket has exactly one row.

Movement types: `OPENING`, `RECEIPT`, `ISSUE`, `TRANSFER_OUT`, `TRANSFER_IN`, `TRANSFER_SHORT`,
`CUT`, `REGRADE`, `DISPOSE` (scrap leaving the yard), `COUNT_ADJUST`, `REVERSAL`. Reason codes are
the fixed list in rule 9 (`OTHER` requires a note) — exact enum values **OPEN**.

**Receiving** (owner: Nithiya)

| Table | Main columns | Notes |
|---|---|---|
| `purchase_order` | company_id, number, supplier_id, site_id, status (`OPEN`, `CLOSED`), created_by | |
| `po_line` | company_id, po_id, item_id, ordered_qty, received_qty, unit_cost. `CHECK (received_qty <= ordered_qty)` | |
| `receipt` | company_id, po_id, movement_id, slip_no, gross_kg, tare_kg, net_kg, invoice_kg, weight_flag | Tile receipts/lots must also record `shade` / lot number and `coverage_per_box` per receipt/lot (`D-011`) |

**Transfers** (owner: Diya)

| Table | Main columns |
|---|---|
| `transfer` | company_id, number, from_site_id, to_site_id, transit_location_id, truck_no, driver, loaded_by, slip_no, status (`RESERVED`, `IN_TRANSIT`, `SHORT_OPEN`, `CLOSED`), weight_out_kg, weight_in_kg, supervisor_note, project_id, reservation_expires_at |
| `transfer_line` | company_id, transfer_id, item_id, source_location_id, grade, length_mm, qty, pieces, reserved_qty, received_qty, received_pieces, short_reason. `CHECK (received_qty <= qty)` |
| `stock_request`, `stock_request_line` | company_id, from_site_id, to_site_id, status; lines with item_id and qty (R21) |

**Reservations** (implemented within Transfers; no separate module or table-Diya)

A reservation is represented by a `transfer` in `RESERVED` status and its `transfer_line`
rows. It records the builder's project (`project_id`), the source yard, the source location
for each reserved line, the reserved quantity, and an expiry time 15 days after creation.
`reserved_qty` is in the item's base unit. Reservation creation validates that the yard has
enough unreserved stock for every requested line. It does **not** post a movement or change
`stock_balance`; it reduces the quantity available to other stock-consuming operations.

An unexpired reservation is active while its transfer is `RESERVED` and
`reservation_expires_at` is in the future. At expiry it no longer reduces available stock;
this is a logical release, not a physical stock movement. Reservation creation and stock
consumption must use a consistent transaction and bucket-locking strategy so concurrent
operations cannot reserve or consume the same available stock.

Dispatching a reservation consumes its reserved quantity and continues through the existing
transfer workflow: the transfer becomes `IN_TRANSIT` and the Ledger records the physical
`TRANSFER_OUT` movement. Receiving, shortfall recording, and closing retain their existing
behavior. Every other operation that consumes stock must also subtract active reservations
when validating availability; this rule applies beyond Transfers.

**Counts** (owner: Diya)

| Table | Main columns |
|---|---|
| `count` | company_id, site_id, scope (location or category), status (`OPEN`, `SUBMITTED`, `APPROVED`, `REJECTED`), counted_by, approved_by |
| `count_line` | company_id, count_id, item_id, location_id, grade, length_mm, counted_qty, counted_pieces, expected_qty, counted_at, reason_code |

**Damaged stock** (owner: Nithiya)

| Table | Main columns |
|---|---|
| `regrade_request` | company_id, site_id, item_id, location_id, from_grade, to_grade, qty, cost_value, reason_code, note, status (`PENDING`, `APPROVED`, `REJECTED`), requested_by, approved_by, movement_id |

**Data loader** (owner: Victor)

| Table | Main columns |
|---|---|
| `import_run` | company_id, file_sha256, file_name, status, started_by, totals |
| `import_row` | company_id, run_id, row_no, raw (jsonb), outcome (`LOADED`, `CORRECTED`, `SKIPPED`), corrections (jsonb), site_outcomes (jsonb), message, item_id |

### 3.3 Diagram

```mermaid
erDiagram
  company ||--o{ site : has
  site ||--o{ location : has
  company ||--o{ app_user : employs
  app_user ||--o{ user_site : "acts at"
  site ||--o{ user_site : "staffed by"
  company ||--o{ item : sells
  item ||--o{ item_unit : "can be counted in"
  movement ||--|{ movement_line : contains
  item ||--o{ movement_line : "moved in"
  location ||--o{ movement_line : "held at"
  item ||--o{ stock_balance : "balance of"
  location ||--o{ stock_balance : "balance at"
  purchase_order ||--|{ po_line : has
  purchase_order ||--o{ receipt : "received by"
  receipt ||--|| movement : posts
  transfer ||--|{ transfer_line : has
  transfer ||--|| location : "travels in"
  count ||--|{ count_line : has
  regrade_request ||--o| movement : posts
  import_run ||--|{ import_row : reports
```

## 4. The append-only movement ledger

### 4.1 Stock buckets

Stock is held per **bucket**: `(company_id, item_id, site_id, location_id, grade, length_mm)`.
Grade is `GOOD`, `SECONDS` or `SCRAP` (R35). Length is the bar or pipe length in mm (12,000 for a
full TMT bar), or 0 for items without length. So an offcut of 12 mm bar, 3.4 m long, in Bay 4 at
Ukkadam is its own bucket, and "offcuts at least 2 m long" is a simple query (R32). Whether tiles
require lot/shade-aware buckets in `movement_line` and `stock_balance` (or store shade/lot and
coverage-per-box only on receiving/lot records) is **OPEN** pending team confirmation (`D-011`).

### 4.2 Posting a movement

Every module posts stock through one function, `postMovement(ctx, movement)`, in
`api/src/modules/ledger`. Nobody else writes to `movement`, `movement_line` or `stock_balance`.
It runs inside the caller's `withCompany` transaction, so the module's own checks (for example
the PO or transfer update in section 4.5) commit or roll back together with the stock. It:

1. checks the user's role and that they may act at each real site in the lines (R2). Lines in the
   `TRANSIT` site are allowed when the user may act at the transfer's sending or receiving site;
2. fills in the site's `MAIN` location for any line that names no location;
3. locks every bucket it touches with `SELECT … FOR UPDATE`, **in a fixed order of bucket key**
   (to avoid deadlocks), creating missing buckets at zero first;
4. computes amounts that depend on current stock (steel weight per piece, section 5) from the
   locked rows, so no other entry can change them in between;
5. inserts the `movement` and its lines, and adds each line to its bucket
   (`qty = qty + line.qty`, `pieces = pieces + line.pieces`, `version = version + 1`);
6. if any bucket would go below zero, the `CHECK` fails, the whole transaction rolls back and the
   API answers **409 `insufficient_stock`** with the item and the stock available (R11);
7. after commit, publishes `stock.changed` for the affected items (section 8).

**Retries.** Every write request (receipt, issue, dispatch, receive, cut, regrade, count) sends an
`Idempotency-Key` header. Before the module changes anything, a middleware looks the key up in
`movement`. If it is there, the request returns the stored result and does nothing else. If two
copies of the same request race, the second fails the unique key on `movement`, its whole
transaction rolls back (including any PO or transfer update), and it too returns the stored
result. So a retry can never add to `received_qty` twice or post stock twice.

**Transaction settings.** `withCompany` sets Prisma's interactive transaction `maxWait` to 10 s
and `timeout` to 15 s, and the connection pool to 20, so requests queued behind a bucket lock
wait instead of failing. A request that still times out is answered 503 `busy_try_again`, never
500, and has changed nothing.

**Why this is safe with 50 people at once (R13, acceptance 3):** step 3 makes entries on the
same bucket wait for each other instead of overwriting each other, and the new balance is
computed by PostgreSQL from the locked row. We will prove it with a test that fires 50 parallel
requests at one item and checks `opening + accepted = final`, and that the refused ones got 409.

### 4.3 Movements cannot be changed

- A PostgreSQL trigger on `movement` and `movement_line` raises an error on any `UPDATE` or
  `DELETE`.
- The `stockroom_app` role has only `SELECT` and `INSERT` on those two tables.
- A correction is a `REVERSAL` movement with `reverses_id` pointing at the original. `reverses_id`
  is unique, so a movement can be reversed only once. The reversal must pass the zero check like
  any other movement.

### 4.4 Balances stay true

`stock_balance` is a fast copy of the sum of the ledger. A nightly BullMQ job (and a CI test)
compares `SUM(movement_line)` per bucket with `stock_balance` and reports any difference to the
administrator. The stock card (R12) is read straight from the ledger with a running total:
`SUM(qty) OVER (PARTITION BY item_id, site_id ORDER BY seq)`. Because entries on the same bucket
are serialised by the lock in step 3, their `seq` order is the order they were applied.

### 4.5 How each flow posts

| Flow | Lines posted | Rules checked in the same transaction |
|---|---|---|
| Receipt (R14–R17) | `+qty` GOOD at the receiving site with the PO line's cost; steel also `+pieces` from the yard's count | `UPDATE po_line SET received_qty = received_qty + $q WHERE id = $1 AND received_qty + $q <= ordered_qty` must update one row, else the receipt is refused (R16, acceptance 5). Net weight vs invoice > 0.5% sets `weight_flag` for Purchase (R29, rule 8). Tile receipts record `shade` / lot number and `coverage_per_box` per receipt/lot (`D-011`) |
| Issue | `−qty` against a delivery slip number, from GOOD, or from SECONDS when sold as seconds | Showroom users can issue SECONDS only when the sale is marked as a seconds sale |
| Dispatch (R18, R19) | `−qty` at the sender, `+qty` into the transfer's own `TRANSIT` location | Validation uses item classification and `site.kind` (`D-010`): showroom-to-showroom transfers are allowed for godown items; **Steel and Cement must move only from a `YARD` site** (never from a showroom). Showrooms do not hold steel, and steel transfers involving a location without a weighbridge (`has_weighbridge = false`) are exceptional — stop and obtain client confirmation before implementing any weight-recording method (`D-012`) |
| Receive transfer | `−received` from the transfer's `TRANSIT` location, `+received` at the destination | `UPDATE transfer SET status = … WHERE id = $1 AND status = 'IN_TRANSIT'` must update one row, so a second or parallel receive gets 409 (acceptance 6). `received ≤ dispatched` per line. Do not assume standard, estimated, or dispatched weight for steel without a weighbridge (`D-012`) |
| Shortfall (R20) | The short quantity stays in the transfer's `TRANSIT` location and the transfer is `SHORT_OPEN` until someone closes it with a reason; `TRANSFER_SHORT` then moves it out | Steel weight difference > 0.5% needs the yard supervisor's note before closing (rule 5). Within 0.5%, the weight difference is closed automatically with reason `OTHER` and the note "weight within tolerance (rule 5)" |
| Reservation (within Transfers) | None | A `RESERVED` transfer and its lines hold a 15-day, project-linked commitment against yard stock. Validate against on-hand minus active reservations, scoped to the source stock bucket. No Ledger movement or `stock_balance` change occurs until dispatch. At expiry the hold stops reducing available stock without a physical movement. All stock-consuming operations must honor active reservations, not only transfers |
| Cut (R31–R33) | `−1` bar from its bucket; cut pieces issued against a slip; `+1` offcut at its length and location | Weight split by length (section 5). Offcut shorter than the item minimum (rule 3: 1 m TMT, 0.5 m pipe) goes to `SCRAP` |
| Regrade (R36) | `−qty` GOOD, `+qty` SECONDS or SCRAP, carrying the cost | Reason required. Above 20 boxes, 100 kg or Rs. 10,000 at cost the request waits as `PENDING` for an administrator, who is recorded as `approved_by` (rule 7) |
| Dispose | `−qty` SCRAP when scrap leaves the yard | Reason and slip number required |
| Count approval (R25) | `COUNT_ADJUST` of `counted − expected` per line | Up to 0.5% of expected: showroom manager or yard supervisor. More, or expected = 0: administrator (rule 6, acceptance 9). The approver cannot be the counter |

**Counts stay blind and do not stop sales (R24, R26).** While a count is open, the buckets in its
scope show no figures to the counter on any screen or endpoint. `expected_qty` is taken from the
balance **when each line is submitted** (that time is `counted_at`), not when the count starts, so sales made before that
moment are already in it and do not show up as false differences.
Transfers likewise continue through the Ledger during a count. A transfer completed before a count
line is submitted is reflected in its expected balance; approval applies only the saved
`counted − expected` variance, preserving subsequent transfer movements rather than replacing the
live balance. Transfer read endpoints also suppress records that overlap the caller's blind count;
dispatch and receipt remain available. For a location count, the whole transfer is hidden when it
touches the counted site because source locations are not stored on transfer lines.

**Seconds and scrap are never shown as available (R35, acceptance 2).** The stock service that
backs `GET /api/v1/stock`, search results and the stock card applies one grade rule by role:
showroom roles see only `GOOD` as available. Seconds and scrap are listed separately as "seconds"
and "scrap", never in the available figure; seconds can be issued only through an issue marked as
a seconds sale. A test calls every read endpoint as a showroom user and checks that no non-GOOD
quantity appears as available.

**Cost (rule 4).** Each receipt line carries its cost per base unit. A bucket keeps its total
`cost_value`, so its average cost is `cost_value ÷ qty`. Outgoing lines take the average cost
of the bucket they leave; regraded stock carries its cost with it. The seconds and scrap
statement values seconds at 50% and scrap at nil (rule 4), read from these costs. Opening stock
uses RATE from the file; rows with no rate load with cost 0 and are listed in the row report
(Q36).

## 5. Units, weight and length

- **Entering in any unit (R27):** the screen offers the units in `item_unit`. The API converts
  `entered × base_per_unit` with decimal.js, rounds to 3 decimals **once**, and every other line
  in the movement uses that exact value (principle 4).
- **Showing in any unit (R7):** the stock screen converts the base quantity for display and rounds
  only on screen (rule 1).
- **Steel weight and pieces (R28, acceptance 4):** both are stored on every line and every
  bucket. Pieces are never turned into kg through a fixed factor. Issuing n pieces takes
  `n × (bucket kg ÷ bucket pieces)`, computed from the locked bucket, and issuing the last piece
  takes all the remaining kg. So weight and pieces always reach zero together. Issuing by kilo
  shows the nearest whole number of bars; after the user confirms (Q2), it posts that number of
  pieces with their average weight, exactly as an issue by piece. Which weight is used when actual and standard differ is OP 1 / Q6; this
  average-weight method is our default.
- **Transfer shortfall exception:** a received line can be short in weight, pieces, or both. Its
  remaining transit balance preserves each reported dimension independently, including zero weight
  with missing pieces or positive weight with no missing pieces. Closing the shortfall removes the
  remaining dimension(s) through `TRANSFER_SHORT`. The ledger therefore permits a movement line
  with zero quantity only when it changes pieces, and does not require tracked weight and pieces to
  reach zero simultaneously during the open-shortfall state.
- **Cutting:** the bar's actual weight is split by length: every part except the last gets
  `bar_kg × part_length ÷ bar_length`, rounded **down** to 3 decimals, and the last part (the
  offcut, or the last cut piece when there is no offcut) gets the bar's weight minus the others.
  The parts always add up to the bar exactly, and none can be negative.

## 6. Loading the item file (R38–R40)

1. An administrator uploads `KBM_ITEMMASTER_17NOV.xlsx`. The API stores it with its SHA-256 and
   creates an `import_run`, and queues a BullMQ job whose id is the run id. The worker runs the
   load in transactions that each start with `pg_advisory_xact_lock` on the company, so two runs
   can never load at the same time, and a later run of the same file is always allowed.
2. The worker reads each row and applies the **correction table** (approved by the client, Q42):
   unit spellings, group, brand and supplier spellings, conversion direction, and the yard steel
   kg-or-bundle rule (OP 5, Q27). Per the 27 Nov 2026 client clarification (`D-009`), Mr. Murugan's
   row-by-row Excel markings authoritatively determine whether each yard steel quantity is `KG` or
   `BDL`; Ukkadam (`QTY_UK`) and Kalapatti (`QTY_KP`) names are rough guidelines only and must **not**
   be used to auto-infer units. **Opening-stock import is blocked until the marked Excel file is
   received and every row's unit is verified.**
3. Each row gets exactly one outcome in `import_row`: `LOADED` as is, `CORRECTED` with what was
   changed, or `SKIPPED` with the reason, plus what happened to each of its five site quantities.
   The row report always totals 6,512 (acceptance 7).
4. Items are matched through `item_source_key`: a row's raw key is the file's own name and brand,
   upper-cased with spaces collapsed. The correction table lists which raw keys are the same item
   (for example "TMT 12MM FE500D" and "TMT BAR 12 MM Fe 500D" under one brand), and every raw key
   maps to exactly one item. Rows that map to the same item are merged, their quantities are added
   together per site, and the report names the item they merged into (Q24). Changing a correction
   later moves a key to another item instead of creating a duplicate.
5. Opening stock is one `OPENING` movement per item and site, with the idempotency key
   `opening:<item>:<site>`, which is unique. Loading the same file again finds every item and
   every opening movement already there, so nothing is duplicated (R40), and the second run's
   report matches the first.
6. Quantities we cannot trust are **not loaded as stock** until the client answers: negative
   quantities (Q34), yard steel with an unknown unit (OP 5) and fractions of whole items (Q31).
   The item itself is still loaded, and the row is reported as `CORRECTED` or `SKIPPED` with the
   reason.

The report can be downloaded as CSV for Accounts to check against their stock-take (R39).

## 7. Sign-in and permissions

- **Confirmed BRD rules:** one login per person (`R1`), actions restricted to the user's assigned sites (`R2`), deactivated users locked out (`R4`), passwords hashed with `argon2id` (BRD section 10), and `POST /api/v1/auth/login` as a fixed address (Annexure A.3).
- **Proposed technical implementation:**
  - `POST /api/v1/auth/login` returns a signed access token (JWT, 8 hours) with `AuthContext` (`userId`, `companyId`, `role`). The web app keeps it in memory and `sessionStorage`, and sends it as a Bearer header.
  - Every request reloads the user's `active` flag and sites (`user_site`, cached in Redis for 60 seconds), so a switched-off user is locked out within a minute (R4).
  - Login is rate-limited per IP and per login.
  - Exact `UserRole` enum identifiers, the final permission matrix, and exact Annexure A.3 login/stock payload shapes remain **OPEN** (section 11).

| Action | Admin | Yard Supervisor | Purchase | Showroom Mgr | Showroom Staff | Viewer |
|---|---|---|---|---|---|---|
| View stock, all sites (except buckets in an open count they are counting) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| Users, sites, settings | ✓ | | | | | |
| Items, units, POs | ✓ | | ✓ | | | |
| Receive against a PO | ✓ | ✓ | | ✓ | | |
| Dispatch, cut | ✓ | ✓ | | Dispatch godown items only (Steel and Cement must move only from a `YARD` site, `D-010`) | | |
| Dispose of scrap | ✓ | ✓ | | | | |
| Request stock from a yard (R21) | ✓ | | | ✓ | | |
| Receive transfer | ✓ | ✓ | | ✓ | | |
| Close a shortfall | ✓ | ✓ | | ✓ | | |
| Issue against slip | ✓ | ✓ | | ✓ | ✓ | |
| Regrade (within rule 7 limits) | ✓ | ✓ | | ✓ | | |
| Count | ✓ | ✓ | | ✓ | ✓ | |
| Approve count (≤ 0.5%), not their own | ✓ | ✓ | | ✓ | | |
| Approve count (> 0.5%), large regrade | ✓ | | | | | |
| Load item file | ✓ | | | | | |

Actions apply only at the user's own sites (R2).

## 8. Live updates

After a movement commits, the API emits `stock.changed { itemId, siteId }` to the Socket.io room
`company:<id>:item:<itemId>`. A screen showing an item joins its room, and refetches that item's
stock when the event arrives. The socket handshake checks the same token as the API, and a socket
can only join rooms of its own company. If we run more than one API instance, the
`@socket.io/redis-adapter` shares events between them.

## 9. Measurable targets

BRD section 10 asks us to turn expectations into numbers. To be agreed with the client:

| Expectation | Target | How we measure |
|---|---|---|
| Item search feels instant | 95% of searches answer in under 300 ms on the test server with all 6,512 rows loaded | Load test script run against the test server |
| Showroom sees yard changes without refresh | Under 5 seconds from saving to the screen updating | Timed test with two browsers |
| Item file loads in minutes | Under 5 minutes for 6,512 rows | Job timing in the row report |
| Many users at once | 60 users at once with no errors (BRD section 14) | Load test |
| Same-item entries | 50 parallel entries: final = opening + accepted (acceptance 3) | Automated test |
| Slow yard connection | Yard pages under 300 KB to first use; every save shows success or a clear retry message, and retrying never posts twice | Browser network tab on a throttled "Slow 3G" profile |
| Data can be restored | Restore of last night's backup to a fresh database in under 30 minutes, shown once | Recorded demo before release |
| Isolation | Every endpoint returns 404 for another company's records | Automated test with two companies |

## 10. Risks

| # | Risk | Effect | What we do |
|---|---|---|---|
| K1 | Client answers on units (OP 1, OP 3, OP 5) come late | Data load slips past 7 Dec | Load items first; hold only the doubtful stock; follow up in every Friday note |
| K2 | Rounding in conversions creates or loses stock | Fails R27 and acceptance 4 | decimal.js only, round once, exact negation, and tests with real steel weights |
| K3 | Row-level security is hard with Prisma's adapter | Weaker isolation | Composite keys still block cross-company links; two-company test on every endpoint |
| K4 | Deadlocks or lost entries under load | Wrong stock | Fixed lock order, balances computed from locked rows, the 50-entry test in CI |
| K5 | One shared yard computer and a weak connection | Wrong user on entries, lost or doubled saves | Quick user switch (Q44), small pages, idempotency keys on every save |
| K6 | Three people building one ledger | Inconsistent rules | Every module posts through `postMovement` only; the ledger owner reviews any change to it |
| K7 | Render free tier sleeps and has limited database size | Slow first request in the demo | Paid tier for the demo week, or a warm-up ping before the review |

## 11. Open points & unresolved decisions

### 11.1 Client open points (`OP 1`–`OP 6` & BRD questions)

| Point | Status | Confirmed rule or current open question | Owner / confirmation needed |
|---|---|---|---|
| OP 1 / Q6: actual or standard steel weight | **OPEN** | Draft default: average actual weight of the locked bucket (`Q2` bar-count confirmation when issuing by kg). Not yet confirmed by client. | Client, Mentor, Victor, Nithiya, Diya |
| OP 2: showroom-to-showroom transfers (`D-010`) | **CONFIRMED** (27 Nov 2026) | Showroom-to-showroom transfers are allowed for godown items. **Steel and Cement must move only from a `YARD` site** (must go through a stock yard). Validation uses item classification and `site.kind`, not a single company-wide toggle. | Confirmed by client; Diya (Transfers) & Nithiya (Org/Ledger) to enforce |
| OP 3 / Q32: tiles unit & lot coverage (`D-011`) | **BASE UNIT CONFIRMED** (27 Nov 2026) | Base unit is **`BOX`**. Coverage per box varies by receipt/lot, and shade/lot number must be recorded per receipt/lot; do **not** store a permanent item-level coverage conversion. | Base unit confirmed; lot/shade ledger bucket question **OPEN** below |
| OP 4: steel transfer without a weighbridge (`D-012`) | **EXCEPTIONAL — CLIENT CONSULTATION REQUIRED** (27 Nov 2026) | Showrooms do not hold steel, and steel moves only from a yard, so transfers involving a location without a weighbridge should not normally occur. Do **not** assume standard weight, estimated weight, or dispatched weight; stop and obtain client confirmation before implementing any fallback. | Client (only if exceptional case arises), Mentor, Diya, Nithiya |
| OP 5 / Q27: yard steel kg or bundles (`D-009`) | **RULE CONFIRMED / IMPORT BLOCKED** (27 Nov 2026) | Mr. Murugan's row-by-row Excel markings authoritatively determine `KG` vs `BDL` (do not infer from Ukkadam/Kalapatti names). Opening-stock import is blocked until the marked Excel file is received and every row is verified. | Mr. Murugan / Client, Victor (Loader), Nithiya |
| OP 6: Tamil labels | **OPEN** | Draft default: English UI with labels centralized in one file so Tamil can be added later. | Client, Mentor, Victor |
| Q3: net weight within tolerance but above the PO quantity | **OPEN** | Draft default: refused, as R16 says, until the client decides otherwise. | Client, Nithiya (Receiving) |
| Q14: which cost values seconds and scrap | **OPEN** | Draft default: average cost of the bucket (section 4.5). | Client, Nithiya (Ledger), Mentor |

### 11.2 Open technical & schema decisions (do not invent values)

| Decision | Status | Details & options | Owner / confirmation needed |
|---|---|---|---|
| `Company.id` type (`UUID` vs `TEXT`) | **OPEN** | Initial migration (`20261128062642_init`) created `"Company"."id"` as `TEXT`, while section 3 specifies `uuid`. Must decide whether to migrate `"Company"."id"` to `uuid` or use `TEXT` consistently. | Nithiya, Victor, Diya, Mentor |
| Exact `UserRole` enum & permission matrix | **OPEN** | Section 7 lists 6 roles (`Admin`, `Yard Supervisor`, `Purchase`, `Showroom Mgr`, `Showroom Staff`, `Viewer`). Exact Prisma enum identifiers and per-`MovementType` ledger permissions need confirmation. | Nithiya, Diya, Victor, Mentor |
| Exact `ReasonCode` enum values (BRD rule 9) | **OPEN** | Section 3.2 references the fixed list in BRD rule 9 (`OTHER` requires a note). Exact list must be extracted from the approved BRD (`docs/private/`). | Nithiya (Client Lead), Diya, Victor, Mentor |
| `StockBalance.cost_value` precision | **OPEN** | Section 3.2 specifies `numeric(18,3)` for `qty` and `numeric(14,4)` for `unit_cost`, but `cost_value` precision/scale (e.g. `numeric(18,4)`) is not yet frozen. | Nithiya, Mentor |
| RLS deployment strategy | **OPEN** | Whether `stockroom_app` + `stockroom_ops` + `auth_lookup(login)` can run across Docker, CI, and Render's single `DATABASE_URL`, or whether we fall back to Layers 1 + 2 (risk K3). | Nithiya, Victor, Diya, Mentor |
| Reservation project and piece tracking | **OPEN** | `project_id` must be validated against the builder's company-owned project. Confirm the project master/FK target. For items tracking both weight and pieces independently, confirm whether reservation lines must store a separate reserved piece count as well as `reserved_qty`, so availability cannot be oversubscribed in either dimension. | Diya, Ledger owner, Mentor |
| Tiles lot/shade tracking in `movement_line` & `stock_balance` (`D-011`) | **OPEN** | Confirm whether Module 3 buckets remain `(company_id, item_id, site_id, location_id, grade, length_mm)` with shade/lot & coverage on Receiving only, or require lot-aware stock buckets. | Nithiya, Victor, Diya, Mentor, Client |
| Exact API request/response contracts (BRD Annexure A.3) | **OPEN** | Endpoint paths are fixed (`README.md`), but exact JSON request/response field shapes where not specified here (e.g. `POST /api/v1/auth/login`, `GET /api/v1/stock?productId=`, `POST /api/v1/movements`) must be confirmed against BRD Annexure A.3. | Nithiya, Victor, Diya, Mentor |
