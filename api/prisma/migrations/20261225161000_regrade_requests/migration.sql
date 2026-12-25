-- Damaged stock: regrade requests, approval controls, and StockBalance.cost_value (BRD R36, rule 7).

-- CreateEnum
CREATE TYPE "RegradeStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterTable
ALTER TABLE "stock_balance" ADD COLUMN     "cost_value" DECIMAL(18,4) NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "regrade_request" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "from_grade" "StockGrade" NOT NULL DEFAULT 'GOOD',
    "to_grade" "StockGrade" NOT NULL,
    "length_mm" INTEGER NOT NULL DEFAULT 0,
    "qty" DECIMAL(18,3) NOT NULL,
    "pieces" INTEGER,
    "reason_code" TEXT NOT NULL,
    "note" TEXT,
    "box_qty" DECIMAL(18,3),
    "kg_qty" DECIMAL(18,3),
    "cost_value" DECIMAL(18,4) NOT NULL DEFAULT 0,
    "status" "RegradeStatus" NOT NULL DEFAULT 'PENDING',
    "requested_by" TEXT NOT NULL,
    "approved_by" TEXT,
    "rejected_by" TEXT,
    "approved_at" TIMESTAMP(3),
    "rejected_at" TIMESTAMP(3),
    "rejection_reason" TEXT,
    "movement_id" TEXT,
    "idempotency_key" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "regrade_request_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "regrade_request_movement_id_key" ON "regrade_request"("movement_id");

-- CreateIndex
CREATE INDEX "regrade_request_company_id_status_created_at_idx" ON "regrade_request"("company_id", "status", "created_at");

-- CreateIndex
CREATE INDEX "regrade_request_company_id_site_id_status_idx" ON "regrade_request"("company_id", "site_id", "status");

-- CreateIndex
CREATE INDEX "regrade_request_company_id_item_id_idx" ON "regrade_request"("company_id", "item_id");

-- CreateIndex
CREATE INDEX "regrade_request_company_id_requested_by_idx" ON "regrade_request"("company_id", "requested_by");

-- CreateIndex
CREATE UNIQUE INDEX "regrade_request_id_company_id_key" ON "regrade_request"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "regrade_request_company_id_idempotency_key_key" ON "regrade_request"("company_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "regrade_request_movement_id_company_id_key" ON "regrade_request"("movement_id", "company_id");

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_location_id_company_id_fkey" FOREIGN KEY ("location_id", "company_id") REFERENCES "location"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_requested_by_company_id_fkey" FOREIGN KEY ("requested_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_approved_by_company_id_fkey" FOREIGN KEY ("approved_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_rejected_by_company_id_fkey" FOREIGN KEY ("rejected_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_movement_id_company_id_fkey" FOREIGN KEY ("movement_id", "company_id") REFERENCES "movement"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Domain and workflow integrity constraints (BRD R36, rules 7 and 9)
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_cost_value_non_negative_chk" CHECK ("cost_value" >= 0);

ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_from_grade_good_chk" CHECK ("from_grade" = 'GOOD'::"StockGrade");
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_to_grade_chk" CHECK ("to_grade" IN ('SECONDS'::"StockGrade", 'SCRAP'::"StockGrade"));
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_qty_positive_chk" CHECK ("qty" > 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_pieces_positive_chk" CHECK ("pieces" IS NULL OR "pieces" > 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_length_mm_non_negative_chk" CHECK ("length_mm" >= 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_box_qty_positive_chk" CHECK ("box_qty" IS NULL OR "box_qty" > 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_kg_qty_positive_chk" CHECK ("kg_qty" IS NULL OR "kg_qty" > 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_cost_value_non_negative_chk" CHECK ("cost_value" >= 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_reason_code_nonempty_chk" CHECK (length(btrim("reason_code")) > 0);
ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_other_note_required_chk" CHECK ("reason_code" <> 'OTHER' OR ("note" IS NOT NULL AND length(btrim("note")) > 0));

ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_pending_state_chk" CHECK (
  "status" <> 'PENDING'::"RegradeStatus"
  OR (
    "approved_by" IS NULL
    AND "approved_at" IS NULL
    AND "rejected_by" IS NULL
    AND "rejected_at" IS NULL
    AND "rejection_reason" IS NULL
    AND "movement_id" IS NULL
  )
);

ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_approved_state_chk" CHECK (
  "status" <> 'APPROVED'::"RegradeStatus"
  OR (
    "approved_by" IS NOT NULL
    AND "approved_at" IS NOT NULL
    AND "rejected_by" IS NULL
    AND "rejected_at" IS NULL
    AND "rejection_reason" IS NULL
    AND "movement_id" IS NOT NULL
  )
);

ALTER TABLE "regrade_request" ADD CONSTRAINT "regrade_request_rejected_state_chk" CHECK (
  "status" <> 'REJECTED'::"RegradeStatus"
  OR (
    "rejected_by" IS NOT NULL
    AND "rejected_at" IS NOT NULL
    AND "rejection_reason" IS NOT NULL
    AND length(btrim("rejection_reason")) > 0
    AND "approved_by" IS NULL
    AND "approved_at" IS NULL
    AND "movement_id" IS NULL
  )
);

-- Row-level security: one company per row (design.md 3.1).
-- Enabled (not forced) so table owner migrations/scripts continue working while stockroom_app is strictly isolated.
ALTER TABLE "regrade_request" ENABLE ROW LEVEL SECURITY;
CREATE POLICY "tenant_isolation_regrade_request" ON "regrade_request"
  FOR ALL
  USING ("company_id" = NULLIF(current_setting('app.company_id', true), ''))
  WITH CHECK ("company_id" = NULLIF(current_setting('app.company_id', true), ''));

-- Restricted application role privileges: SELECT, INSERT, and workflow-transition UPDATE columns only (no DELETE, rule 10).
GRANT SELECT, INSERT ON TABLE "regrade_request" TO stockroom_app;
GRANT UPDATE (
  "status",
  "approved_by",
  "approved_at",
  "rejected_by",
  "rejected_at",
  "rejection_reason",
  "movement_id",
  "updated_at"
) ON TABLE "regrade_request" TO stockroom_app;
