ALTER TABLE "transfer"
  ADD COLUMN "dispatch_idempotency_key" VARCHAR(200),
  ADD COLUMN "dispatch_payload_hash" CHAR(64);

CREATE UNIQUE INDEX "transfer_company_id_dispatch_idempotency_key_key"
  ON "transfer"("company_id", "dispatch_idempotency_key");
