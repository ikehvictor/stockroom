-- Reservation fixes (change request): consistent column names, who reserved and released,
-- the reservation line a dispatched line came from, and a guard on the reserved quantity.
ALTER TABLE "transfer" RENAME COLUMN "projectId" TO "project_id";
ALTER TABLE "transfer" RENAME COLUMN "reservationExpiresAt" TO "reservation_expires_at";
ALTER INDEX "transfer_status_reservationExpiresAt_idx" RENAME TO "transfer_status_reservation_expires_at_idx";

ALTER TABLE "transfer"
  ADD COLUMN "reserved_by" TEXT,
  ADD COLUMN "released_by" TEXT,
  ADD COLUMN "released_at" TIMESTAMP(3);
ALTER TABLE "transfer" ADD CONSTRAINT "transfer_reserved_by_company_id_fkey"
  FOREIGN KEY ("reserved_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "transfer" ADD CONSTRAINT "transfer_released_by_company_id_fkey"
  FOREIGN KEY ("released_by", "company_id") REFERENCES "app_user"("id", "company_id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "transfer_line" ADD COLUMN "reservation_line_id" INTEGER;

ALTER TABLE "transfer_line" ADD CONSTRAINT "transfer_line_reserved_qty_chk"
  CHECK ("reserved_qty" IS NULL OR ("reserved_qty" >= 0 AND "reserved_qty" <= "qty"));
