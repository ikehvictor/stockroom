-- Row-level security fixes (design.md section 3.1).
--
-- 1. Stop FORCING row-level security on the 14 tenant tables.
--    FORCE also applies RLS to the table owner. On Render (and any host where the
--    owner is not a superuser) that hid every row from the owner, so auth_lookup
--    (SECURITY DEFINER, runs as the owner with no company set) found no users and
--    nobody could sign in. The item file loader, which runs as the owner, was
--    blocked the same way. RLS stays ENABLED, so it still applies to
--    stockroom_app, which does not own the tables: requests remain isolated.

ALTER TABLE "Company" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "site" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "location" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "app_user" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "user_site" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "category" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "brand" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "supplier" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "item" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "item_source_key" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "item_unit" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "movement" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "movement_line" NO FORCE ROW LEVEL SECURITY;
ALTER TABLE "stock_balance" NO FORCE ROW LEVEL SECURITY;

-- 2. Bring the transfer and count tables (added after the RLS migration) under the
--    same rules: RLS enabled, one company per row, and access for stockroom_app.
--    No DELETE: nothing is deleted (BRD rule 10).
ALTER TABLE "transfer" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_transfer" ON "transfer"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "transfer_line" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_transfer_line" ON "transfer_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "count" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_count" ON "count"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "count_line" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_count_line" ON "count_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON TABLE "transfer", "transfer_line", "count", "count_line" TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE "transfer_id_seq", "transfer_line_id_seq" TO stockroom_app;
