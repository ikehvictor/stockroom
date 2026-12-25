-- Receiving: purchase orders, their lines, and receipts (design.md section 4, R14 to R17).

-- CreateEnum
CREATE TYPE "PurchaseOrderStatus" AS ENUM ('OPEN', 'CLOSED');

-- CreateTable
CREATE TABLE "purchase_order" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "number" TEXT NOT NULL,
    "supplier_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "status" "PurchaseOrderStatus" NOT NULL DEFAULT 'OPEN',
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "purchase_order_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "po_line" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "po_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "ordered_qty" DECIMAL(18,3) NOT NULL,
    "received_qty" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "unit_cost" DECIMAL(14,4),

    CONSTRAINT "po_line_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipt" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "po_id" TEXT NOT NULL,
    "movement_id" TEXT NOT NULL,
    "slip_no" TEXT,
    "gross_kg" DECIMAL(14,3),
    "tare_kg" DECIMAL(14,3),
    "net_kg" DECIMAL(14,3),
    "invoice_kg" DECIMAL(14,3),
    "weight_flag" BOOLEAN NOT NULL DEFAULT false,
    "created_by" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "receipt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "receipt_line" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "receipt_id" TEXT NOT NULL,
    "po_line_id" TEXT NOT NULL,
    "qty" DECIMAL(18,3) NOT NULL,
    "pieces" INTEGER,

    CONSTRAINT "receipt_line_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "purchase_order_company_id_status_idx" ON "purchase_order"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_order_id_company_id_key" ON "purchase_order"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "purchase_order_company_id_number_key" ON "purchase_order"("company_id", "number");

-- CreateIndex
CREATE INDEX "po_line_company_id_po_id_idx" ON "po_line"("company_id", "po_id");

-- CreateIndex
CREATE UNIQUE INDEX "po_line_id_company_id_key" ON "po_line"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "po_line_po_id_item_id_key" ON "po_line"("po_id", "item_id");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_movement_id_key" ON "receipt"("movement_id");

-- CreateIndex
CREATE INDEX "receipt_company_id_po_id_idx" ON "receipt"("company_id", "po_id");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_id_company_id_key" ON "receipt"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_movement_id_company_id_key" ON "receipt"("movement_id", "company_id");

-- CreateIndex
CREATE INDEX "receipt_line_company_id_po_line_id_idx" ON "receipt_line"("company_id", "po_line_id");

-- CreateIndex
CREATE UNIQUE INDEX "receipt_line_receipt_id_po_line_id_key" ON "receipt_line"("receipt_id", "po_line_id");

-- AddForeignKey
ALTER TABLE "purchase_order" ADD CONSTRAINT "purchase_order_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_order" ADD CONSTRAINT "purchase_order_supplier_id_company_id_fkey" FOREIGN KEY ("supplier_id", "company_id") REFERENCES "supplier"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_order" ADD CONSTRAINT "purchase_order_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "purchase_order" ADD CONSTRAINT "purchase_order_created_by_company_id_fkey" FOREIGN KEY ("created_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "po_line" ADD CONSTRAINT "po_line_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "po_line" ADD CONSTRAINT "po_line_po_id_company_id_fkey" FOREIGN KEY ("po_id", "company_id") REFERENCES "purchase_order"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "po_line" ADD CONSTRAINT "po_line_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_po_id_company_id_fkey" FOREIGN KEY ("po_id", "company_id") REFERENCES "purchase_order"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_movement_id_company_id_fkey" FOREIGN KEY ("movement_id", "company_id") REFERENCES "movement"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt" ADD CONSTRAINT "receipt_created_by_company_id_fkey" FOREIGN KEY ("created_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_line" ADD CONSTRAINT "receipt_line_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_line" ADD CONSTRAINT "receipt_line_receipt_id_company_id_fkey" FOREIGN KEY ("receipt_id", "company_id") REFERENCES "receipt"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "receipt_line" ADD CONSTRAINT "receipt_line_po_line_id_company_id_fkey" FOREIGN KEY ("po_line_id", "company_id") REFERENCES "po_line"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Quantity rules the database itself enforces (acceptance 5). The receipt route also checks
-- them with a conditional UPDATE so it can answer with a clear error, but these make an
-- over-receipt impossible however the row is written.
ALTER TABLE "po_line" ADD CONSTRAINT "po_line_ordered_qty_positive" CHECK ("ordered_qty" > 0);
ALTER TABLE "po_line" ADD CONSTRAINT "po_line_received_qty_range" CHECK ("received_qty" >= 0 AND "received_qty" <= "ordered_qty");
ALTER TABLE "receipt_line" ADD CONSTRAINT "receipt_line_qty_positive" CHECK ("qty" > 0);

-- Row-level security: one company per row, as on every other tenant table (design.md 3.1).
-- RLS is ENABLED, not FORCED, like every tenant table since 20261207120000: the table owner
-- (migrations, the item loader) must not be filtered, and stockroom_app, which does not own
-- the tables, always is.
ALTER TABLE "purchase_order" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_purchase_order" ON "purchase_order"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "po_line" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_po_line" ON "po_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "receipt" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_receipt" ON "receipt"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

ALTER TABLE "receipt_line" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_receipt_line" ON "receipt_line"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

-- The app may only change what receiving changes: an order's status and a line's received
-- quantity. Receipts are written once and never edited. Nothing is deleted (BRD rule 10).
GRANT SELECT, INSERT ON TABLE "purchase_order", "po_line", "receipt", "receipt_line" TO stockroom_app;
GRANT UPDATE ("status") ON TABLE "purchase_order" TO stockroom_app;
GRANT UPDATE ("received_qty") ON TABLE "po_line" TO stockroom_app;
