-- CreateEnum
CREATE TYPE "MovementType" AS ENUM ('OPENING', 'RECEIPT', 'ISSUE', 'TRANSFER_OUT', 'TRANSFER_IN', 'TRANSFER_SHORT', 'CUT', 'REGRADE', 'DISPOSE', 'COUNT_ADJUST', 'REVERSAL');

-- CreateEnum
CREATE TYPE "StockGrade" AS ENUM ('GOOD', 'SECONDS', 'SCRAP');

-- CreateTable
CREATE TABLE "movement" (
    "id" TEXT NOT NULL,
    "seq" BIGSERIAL NOT NULL,
    "company_id" TEXT NOT NULL,
    "type" "MovementType" NOT NULL,
    "reference" TEXT,
    "idempotency_key" TEXT,
    "reason_code" TEXT,
    "note" TEXT,
    "user_id" TEXT NOT NULL,
    "approved_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reverses_id" TEXT,

    CONSTRAINT "movement_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "movement_line" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "movement_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "grade" "StockGrade" NOT NULL DEFAULT 'GOOD',
    "length_mm" INTEGER NOT NULL DEFAULT 0,
    "qty" DECIMAL(18,3) NOT NULL,
    "pieces" INTEGER,
    "unit_cost" DECIMAL(14,4),

    CONSTRAINT "movement_line_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_balance" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "grade" "StockGrade" NOT NULL DEFAULT 'GOOD',
    "length_mm" INTEGER NOT NULL DEFAULT 0,
    "tracks_pieces" BOOLEAN NOT NULL DEFAULT false,
    "qty" DECIMAL(18,3) NOT NULL DEFAULT 0,
    "pieces" INTEGER NOT NULL DEFAULT 0,
    "version" INTEGER NOT NULL DEFAULT 0,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stock_balance_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "movement_reverses_id_key" ON "movement"("reverses_id");

-- CreateIndex
CREATE INDEX "movement_company_id_created_at_idx" ON "movement"("company_id", "created_at");

-- CreateIndex
CREATE INDEX "movement_company_id_seq_idx" ON "movement"("company_id", "seq");

-- CreateIndex
CREATE INDEX "movement_user_id_idx" ON "movement"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "movement_id_company_id_key" ON "movement"("id", "company_id");

-- CreateIndex
CREATE UNIQUE INDEX "movement_company_id_idempotency_key_key" ON "movement"("company_id", "idempotency_key");

-- CreateIndex
CREATE UNIQUE INDEX "movement_reverses_id_company_id_key" ON "movement"("reverses_id", "company_id");

-- CreateIndex
CREATE INDEX "movement_line_company_id_item_id_site_id_location_id_grade__idx" ON "movement_line"("company_id", "item_id", "site_id", "location_id", "grade", "length_mm");

-- CreateIndex
CREATE INDEX "movement_line_movement_id_idx" ON "movement_line"("movement_id");

-- CreateIndex
CREATE INDEX "movement_line_company_id_item_id_site_id_idx" ON "movement_line"("company_id", "item_id", "site_id");

-- CreateIndex
CREATE INDEX "stock_balance_company_id_item_id_site_id_idx" ON "stock_balance"("company_id", "item_id", "site_id");

-- CreateIndex
CREATE UNIQUE INDEX "stock_balance_company_id_item_id_site_id_location_id_grade__key" ON "stock_balance"("company_id", "item_id", "site_id", "location_id", "grade", "length_mm");

-- AddForeignKey
ALTER TABLE "movement" ADD CONSTRAINT "movement_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement" ADD CONSTRAINT "movement_user_id_company_id_fkey" FOREIGN KEY ("user_id", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement" ADD CONSTRAINT "movement_approved_by_company_id_fkey" FOREIGN KEY ("approved_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement" ADD CONSTRAINT "movement_reverses_id_company_id_fkey" FOREIGN KEY ("reverses_id", "company_id") REFERENCES "movement"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_movement_id_company_id_fkey" FOREIGN KEY ("movement_id", "company_id") REFERENCES "movement"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_location_id_company_id_fkey" FOREIGN KEY ("location_id", "company_id") REFERENCES "location"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_location_id_company_id_fkey" FOREIGN KEY ("location_id", "company_id") REFERENCES "location"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Non-negative stock & piece-tracking invariants (design.md section 3.2, BRD R11)
ALTER TABLE "movement_line" ADD CONSTRAINT "movement_line_qty_nonzero_chk" CHECK ("qty" <> 0);
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_non_negative_chk" CHECK ("qty" >= 0 AND "pieces" >= 0);
ALTER TABLE "stock_balance" ADD CONSTRAINT "stock_balance_tracks_pieces_chk" CHECK (NOT "tracks_pieces" OR ("pieces" = 0) = ("qty" = 0));

-- Append-only ledger protection (design.md section 4.3, BRD R9, R10)
CREATE OR REPLACE FUNCTION prevent_ledger_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'Ledger table "%" is append-only; % is not allowed', TG_TABLE_NAME, TG_OP;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER movement_append_only
BEFORE UPDATE OR DELETE ON "movement"
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();

CREATE TRIGGER movement_line_append_only
BEFORE UPDATE OR DELETE ON "movement_line"
FOR EACH ROW EXECUTE FUNCTION prevent_ledger_mutation();
