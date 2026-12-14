-- Module 1 - Stage 3B: PostgreSQL Role Isolation, Row-Level Security (RLS), and Auth Lookup
-- Strategy A: Separate DATABASE_URL (admin/migrations) and APP_DATABASE_URL (stockroom_app).
-- No credentials are stored in migration SQL; LOGIN + password for stockroom_app are provisioned out-of-band.

-- 1. Restricted non-superuser, NOBYPASSRLS application role
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOINHERIT
      NOBYPASSRLS;
  END IF;
END
$$;

-- 2. Minimum schema, table, and sequence privileges for stockroom_app
-- Note: _prisma_migrations intentionally has no grants to stockroom_app.
GRANT USAGE ON SCHEMA public TO stockroom_app;

-- Shared global lookup table (read-only for application role)
GRANT SELECT ON TABLE "unit" TO stockroom_app;

-- Append-only stock movement ledger tables (SELECT + INSERT only; no UPDATE/DELETE)
GRANT SELECT, INSERT ON TABLE "movement", "movement_line" TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE "movement_seq_seq" TO stockroom_app;

-- Tenant-owned operational and master tables
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE
  "Company",
  "site",
  "location",
  "app_user",
  "user_site",
  "category",
  "brand",
  "supplier",
  "item",
  "item_source_key",
  "item_unit",
  "stock_balance"
TO stockroom_app;

-- 3. Enable and force Row-Level Security on all 14 tenant-owned tables
-- All tenant IDs in the shared schema are TEXT (never cast to ::uuid).
-- Empty or unset app.company_id resolves via NULLIF(..., '') to NULL so all tenant predicates evaluate UNKNOWN (deny).

ALTER TABLE "Company" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "Company" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_company" ON "Company"
  FOR ALL
  USING ("id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "site" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "site" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_site" ON "site"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "location" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "location" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_location" ON "location"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "app_user" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "app_user" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_app_user" ON "app_user"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "user_site" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "user_site" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_user_site" ON "user_site"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "category" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "category" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_category" ON "category"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "brand" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "brand" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_brand" ON "brand"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "supplier" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "supplier" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_supplier" ON "supplier"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "item" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "item" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_item" ON "item"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "item_source_key" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "item_source_key" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_item_source_key" ON "item_source_key"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "item_unit" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "item_unit" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_item_unit" ON "item_unit"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "movement" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "movement" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_movement" ON "movement"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "movement_line" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "movement_line" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_movement_line" ON "movement_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "stock_balance" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "stock_balance" FORCE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_stock_balance" ON "stock_balance"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

-- 4. Minimal SECURITY DEFINER login lookup function callable pre-authentication by stockroom_app
CREATE OR REPLACE FUNCTION public.auth_lookup(p_login TEXT)
RETURNS TABLE (
  user_id TEXT,
  company_id TEXT,
  password_hash TEXT,
  user_active BOOLEAN,
  company_active BOOLEAN,
  role "UserRole"
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
  SELECT
    u."id" AS user_id,
    u."company_id" AS company_id,
    u."password_hash" AS password_hash,
    u."active" AS user_active,
    c."active" AS company_active,
    u."role" AS role
  FROM public."app_user" u
  INNER JOIN public."Company" c ON c."id" = u."company_id"
  WHERE u."login" = p_login
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.auth_lookup(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_lookup(TEXT) TO stockroom_app;
