-- CreateEnum
CREATE TYPE "CountStatus" AS ENUM ('OPEN', 'SUBMITTED', 'APPROVED', 'REJECTED', 'POSTED');

-- CreateEnum
CREATE TYPE "CountScope" AS ENUM ('LOCATION', 'CATEGORY');

-- CreateTable
CREATE TABLE "count" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "site_id" TEXT NOT NULL,
    "scope" "CountScope" NOT NULL,
    "status" "CountStatus" NOT NULL DEFAULT 'OPEN',
    "counted_by" TEXT NOT NULL,
    "approved_by" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "submitted_at" TIMESTAMP(3),
    "approved_at" TIMESTAMP(3),
    "posted_at" TIMESTAMP(3),

    CONSTRAINT "count_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "count_line" (
    "id" TEXT NOT NULL,
    "company_id" TEXT NOT NULL,
    "count_id" TEXT NOT NULL,
    "item_id" TEXT NOT NULL,
    "location_id" TEXT NOT NULL,
    "length_mm" DECIMAL(10,2),
    "expected_qty" DECIMAL(18,3) NOT NULL,
    "counted_qty" DECIMAL(18,3),
    "expected_pieces" INTEGER,
    "counted_pieces" INTEGER,
    "counted_at" TIMESTAMP(3),

    CONSTRAINT "count_line_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "count_company_id_site_id_status_idx" ON "count"("company_id", "site_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "count_id_company_id_key" ON "count"("id", "company_id");

-- CreateIndex
CREATE INDEX "count_line_company_id_count_id_idx" ON "count_line"("company_id", "count_id");

-- CreateIndex
CREATE INDEX "count_line_item_id_location_id_idx" ON "count_line"("item_id", "location_id");

-- AddForeignKey
ALTER TABLE "count" ADD CONSTRAINT "count_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count" ADD CONSTRAINT "count_site_id_company_id_fkey" FOREIGN KEY ("site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count" ADD CONSTRAINT "count_counted_by_company_id_fkey" FOREIGN KEY ("counted_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count" ADD CONSTRAINT "count_approved_by_company_id_fkey" FOREIGN KEY ("approved_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count_line" ADD CONSTRAINT "count_line_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count_line" ADD CONSTRAINT "count_line_count_id_company_id_fkey" FOREIGN KEY ("count_id", "company_id") REFERENCES "count"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count_line" ADD CONSTRAINT "count_line_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "count_line" ADD CONSTRAINT "count_line_location_id_company_id_fkey" FOREIGN KEY ("location_id", "company_id") REFERENCES "location"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;
