# StockRoom

Stock control system for **Kovai Build Mart** (LogicVeda internship, Web Development, Month 1).
Release 1.0 is due on 25 December 2026.

Every change to stock is recorded as a movement that cannot be edited, and stock on hand is
worked out from those movements. Items can be held in several units (tonnes, bundles, pieces,
kilos, metres). Offcuts from cutting are stock, and damaged goods are graded as seconds or scrap.

## Stack

| Part | Technology |
|---|---|
| Web app (`web/`) | React 18, TypeScript, Vite |
| API (`api/`) | Node.js 22, TypeScript, Express 5 |
| Database | PostgreSQL 17 with Prisma 7 |
| Background jobs | Redis with BullMQ |
| Live updates | Socket.io |
| Tooling | Docker Compose, GitHub Actions, Render |

## Run it locally

You need Node.js 22, Docker Desktop and Git.

```bash
git clone <this-repo-url> stockroom
cd stockroom
nvm use                      # switches to Node 22 from .nvmrc
npm install                  # installs api/ and web/
cp api/.env.example api/.env
docker compose up -d         # starts PostgreSQL and Redis
npx prisma validate --schema api/prisma/schema.prisma
npm run db:migrate -w api    # creates or updates the database tables
```

Then start the API and the web app, each in its own terminal:

```bash
npm run dev:api              # http://localhost:4000
npm run dev:web              # http://localhost:5173
```

Open http://localhost:5173. The "System status" card should show API, Database and Job queue
as up. The health check is also at http://localhost:4000/api/v1/health.

The web app needs no settings locally. When it is deployed separately from the API, set
`VITE_API_URL` to the API's address (see `web/.env.example`).

## Checks

These run on every pull request in GitHub Actions. Run them before you push:

```bash
npm run typecheck
npm run lint
npm test          # API tests need `docker compose up -d` first
npm run build
```

## Try it

Open <https://stockroom-staging-t0cb.onrender.com> and sign in with the view-only test account:

| Login | Password |
|---|---|
| `staging-reviewer` | `review-f2ee8433dfa2` |

It can look at items and stock, and cannot change anything. Search for `ITM-00006` under
**Stock on hand** to see an item with stock. The first page can take up to a minute to open,
because the free server sleeps when unused.

## Staging on Render

Staging runs from [`render.yaml`](render.yaml), a Render Blueprint. It creates:

- `stockroom-staging`: one web service that runs the API and also serves the built web app,
  so the whole system has one address;
- `stockroom-db`: PostgreSQL;
- `stockroom-redis`: Redis (Render Key Value), reachable only from our Render services.

Staging address: <https://stockroom-staging-t0cb.onrender.com> (Render added the `-t0cb`
suffix to each name). The Blueprint and the service both follow the `develop` branch, so
every merge to `develop` deploys automatically. On each start, Render applies any new database
migrations (`prisma migrate deploy`) and then starts the API. Render checks
`/api/v1/health` and only switches to the new version when it answers OK.

On start, staging also creates the client's sites (Gandhipuram, Saibaba Colony and Singanallur
showrooms, Ukkadam and Kalapatti yards, and an in-transit site) and a test login for each role,
named after the bootstrap Administrator's login (for example `staging-yard`). It never changes
anything that already exists.

The free plans sleep when unused, so the first request after a quiet spell can take up to a
minute. Database and Redis addresses are filled in by Render; nothing secret is committed.

### Prisma Schema

The Prisma schema is the source of truth for the application's database models. Define and update
models in [`api/prisma/schema.prisma`](api/prisma/schema.prisma). The schema configures PostgreSQL
as the datasource and generates the Prisma client in `api/src/generated/prisma`.

Validate the schema and apply local migrations with:

```bash
npx prisma validate --schema api/prisma/schema.prisma
npm run db:migrate -w api
```

Migration files are stored in [`api/prisma/migrations/`](api/prisma/migrations/).

To prepare a migration for transfer `CHECK` constraints without applying it yet, create it from
the repository root:

```bash
npm run db:migrate -w api -- --create-only --name add_transfer_checks
```

Add the SQL constraints to the generated `migration.sql` after the `transfer_line` table is
created, then apply the migration with `npm run db:migrate -w api`.

#### Optional: Prisma Studio

With `api/.env` configured and PostgreSQL running, start Prisma Studio from the API directory:

```bash
cd api
npx prisma studio
```

Open the URL printed in the terminal to browse and edit the local database. Stop Prisma Studiog
with `Ctrl+C`.

## Folder structure

```
api/
  prisma/schema.prisma     database schema
  prisma/migrations/       committed migrations
  src/app.ts               Express app (routes are added here)
  src/server.ts            HTTP server and Socket.io
  src/modules/             one folder per area: orgs, items, ledger, receiving, transfers, counts
  src/workers/             BullMQ jobs (for example the item file loader)
  test/                    API tests
web/
  src/components/          React components
  src/lib/api.ts           calls to the API
docs/
  design.md                design document (data model, ledger, data load, targets, risks)
  decisions.md             decision log
  team.md                  roles and module owners
  private/                 confidential client notes (git-ignored)
docker-compose.yml         PostgreSQL and Redis for local development
render.yaml                staging services on Render
.github/workflows/ci.yml   CI
```

## How we work

- Never commit straight to `main` or `develop`. Make a branch for each task from `develop`,
  for example `task/item-master`.
- Open a pull request into `develop` and ask one teammate to review it before merging. Merging
  deploys it to staging.
- `develop` is merged into `main` through a pull request when it is ready to release.
- Commit from your own GitHub account, in small commits with clear messages.
- Never commit passwords or keys. Only `api/.env.example` is committed.
- Record design decisions in `docs/decisions.md`.

## Loading the client item file

The item file loader runs as a BullMQ background job (design section 6). It reads the client's
`.xlsx` export, applies the load rules in `api/src/modules/loader/rules.ts`, saves the items to
the database (`api/src/modules/loader/save.ts`), and writes a row-by-row CSV report: every row is
`LOADED`, `CORRECTED` (with what changed or which quantities were held back) or `SKIPPED` (with
the reason). Loading the same file again creates no new items and gives the same report.
Opening stock is not saved yet (decision D-009).

The API runs the worker in its own process, so on staging an Administrator loads the file by
sending it to `POST /api/v1/imports/item-file` (body: the `.xlsx` file); the answer has the
summary and a link to download the report. Locally you can also use the command line:

```bash
docker compose up -d
npm run dev -w api              # terminal 1: the API, which also runs the worker
npm run load:items -w api -- /path/to/item-file.xlsx <company-id>   # terminal 2
```

Reports go to `reports/<company-id>/` (git-ignored, because they contain client data). The
client file itself is confidential: never commit it.

## Fixed API addresses

The LogicVeda platform tests these automatically (BRD Annexure A.3). Do not rename them.

| Address | Use |
|---|---|
| `POST /api/v1/auth/login` | Sign in |
| `GET /api/v1/products?search=` | Item search |
| `GET /api/v1/stock?productId=` | Stock by site, with in-transit |
| `POST /api/v1/receipts` | Receive against a PO line |
| `POST /api/v1/transfers` | Dispatch |
| `POST /api/v1/transfers/{id}/receive` | Receive a transfer |
| `POST /api/v1/counts`, `POST /api/v1/counts/{id}/approve` | Counts |
| `GET /api/v1/health` | Health check (done) |

## Team

Team No 2: Nithiya Sri K, Diya Anna Varghese and Victor Ikeh Chibundum. Mentor: Shaurya Pandey.
Who owns which module, and each member's role, is in [docs/team.md](docs/team.md).
