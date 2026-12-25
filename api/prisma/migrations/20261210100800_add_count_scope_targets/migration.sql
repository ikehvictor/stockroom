-- Add optional targets used by location- and category-scoped blind counts.
ALTER TABLE "count"
    ADD COLUMN IF NOT EXISTS "location_id" TEXT,
    ADD COLUMN IF NOT EXISTS "category_id" TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'count_location_id_company_id_fkey'
          AND conrelid = '"count"'::regclass
    ) THEN
        ALTER TABLE "count"
            ADD CONSTRAINT "count_location_id_company_id_fkey"
            FOREIGN KEY ("location_id", "company_id")
            REFERENCES "location"("id", "company_id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'count_category_id_company_id_fkey'
          AND conrelid = '"count"'::regclass
    ) THEN
        ALTER TABLE "count"
            ADD CONSTRAINT "count_category_id_company_id_fkey"
            FOREIGN KEY ("category_id", "company_id")
            REFERENCES "category"("id", "company_id")
            ON DELETE RESTRICT ON UPDATE CASCADE;
    END IF;
END $$;
