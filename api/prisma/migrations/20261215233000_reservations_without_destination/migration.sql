-- A reservation has a source yard but no destination or transit location yet.
-- Both fields become required again when the reservation is dispatched.
ALTER TABLE "transfer"
  ALTER COLUMN "to_site_id" DROP NOT NULL,
  ALTER COLUMN "transit_location_id" DROP NOT NULL;
