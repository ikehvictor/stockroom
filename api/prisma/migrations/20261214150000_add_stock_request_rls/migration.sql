-- Keep stock requests tenant-isolated when accessed by the restricted runtime role.
ALTER TABLE "stock_request" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_stock_request" ON "stock_request"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "stock_request_line" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_stock_request_line" ON "stock_request_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

GRANT SELECT, INSERT, UPDATE ON TABLE "stock_request", "stock_request_line" TO stockroom_app;
GRANT USAGE, SELECT ON SEQUENCE "stock_request_id_seq", "stock_request_line_id_seq" TO stockroom_app;
