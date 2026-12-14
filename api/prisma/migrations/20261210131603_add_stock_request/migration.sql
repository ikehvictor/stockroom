-- CreateTable
CREATE TABLE "stock_request" (
    "id" SERIAL NOT NULL,
    "company_id" TEXT NOT NULL,
    "from_site_id" TEXT NOT NULL,
    "to_site_id" TEXT NOT NULL,
    "status" TEXT NOT NULL,

    CONSTRAINT "stock_request_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "stock_request_line" (
    "id" SERIAL NOT NULL,
    "company_id" TEXT NOT NULL,
    "request_id" INTEGER NOT NULL,
    "item_id" TEXT NOT NULL,
    "qty" DECIMAL(14,3) NOT NULL,

    CONSTRAINT "stock_request_line_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "stock_request_company_id_status_idx" ON "stock_request"("company_id", "status");

-- CreateIndex
CREATE UNIQUE INDEX "stock_request_id_company_id_key" ON "stock_request"("id", "company_id");

-- CreateIndex
CREATE INDEX "stock_request_line_company_id_request_id_idx" ON "stock_request_line"("company_id", "request_id");

-- CreateIndex
CREATE INDEX "count_company_id_counted_by_status_idx" ON "count"("company_id", "counted_by", "status");

-- AddForeignKey
ALTER TABLE "stock_request" ADD CONSTRAINT "stock_request_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_request" ADD CONSTRAINT "stock_request_from_site_id_company_id_fkey" FOREIGN KEY ("from_site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_request" ADD CONSTRAINT "stock_request_to_site_id_company_id_fkey" FOREIGN KEY ("to_site_id", "company_id") REFERENCES "site"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_request_line" ADD CONSTRAINT "stock_request_line_company_id_fkey" FOREIGN KEY ("company_id") REFERENCES "Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_request_line" ADD CONSTRAINT "stock_request_line_request_id_company_id_fkey" FOREIGN KEY ("request_id", "company_id") REFERENCES "stock_request"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "stock_request_line" ADD CONSTRAINT "stock_request_line_item_id_company_id_fkey" FOREIGN KEY ("item_id", "company_id") REFERENCES "item"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;
