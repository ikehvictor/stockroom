-- AlterTable
ALTER TABLE "transfer_line" ADD COLUMN     "from_location_id" TEXT;

-- CreateIndex
CREATE INDEX "transfer_status_reservationExpiresAt_idx" ON "transfer"("status", "reservationExpiresAt");

-- CreateIndex
CREATE INDEX "transfer_line_item_id_from_location_id_idx" ON "transfer_line"("item_id", "from_location_id");

-- AddForeignKey
ALTER TABLE "transfer_line" ADD CONSTRAINT "transfer_line_from_location_id_company_id_fkey" FOREIGN KEY ("from_location_id", "company_id") REFERENCES "location"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;
