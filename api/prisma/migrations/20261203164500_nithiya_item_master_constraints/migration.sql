-- Module 2 / Module 3 Prerequisite Alignment (Nithiya additive migration)
-- Ensures the 5 Item Master CHECK constraints from upstream shared schema exist cleanly
-- whether the preceding shared migration created them (Case B) or omitted them (Case A).
-- Does not alter Diya's shared migration files or checksums.

DO $$
DECLARE
  v_bad_unit_factor BIGINT;
  v_bad_unit_positive BIGINT;
  v_bad_item_length BIGINT;
  v_bad_item_kg BIGINT;
  v_bad_item_offcut BIGINT;

  v_spec RECORD;
  v_oid OID;
  v_contype "char";
  v_convalidated BOOLEAN;
  v_def_false TEXT;
  v_def_true TEXT;
BEGIN
  -- 1. Preflight data compatibility checks (fail loudly without mutating any data)
  SELECT
    COUNT(*) FILTER (WHERE NOT ((base_per_unit IS NOT NULL) <> (pieces_per_unit IS NOT NULL))),
    COUNT(*) FILTER (WHERE NOT (COALESCE(base_per_unit, 1) > 0 AND COALESCE(pieces_per_unit, 1) > 0))
  INTO v_bad_unit_factor, v_bad_unit_positive
  FROM public."item_unit";

  IF v_bad_unit_factor > 0 THEN
    RAISE EXCEPTION 'Cannot add constraint "item_unit_one_factor" on public.item_unit: % violating row(s) found', v_bad_unit_factor;
  END IF;
  IF v_bad_unit_positive > 0 THEN
    RAISE EXCEPTION 'Cannot add constraint "item_unit_positive" on public.item_unit: % violating row(s) found', v_bad_unit_positive;
  END IF;

  SELECT
    COUNT(*) FILTER (WHERE NOT (length_mm IS NULL OR length_mm > 0)),
    COUNT(*) FILTER (WHERE NOT (kg_per_m IS NULL OR kg_per_m > 0)),
    COUNT(*) FILTER (WHERE NOT (min_offcut_mm IS NULL OR min_offcut_mm >= 0))
  INTO v_bad_item_length, v_bad_item_kg, v_bad_item_offcut
  FROM public."item";

  IF v_bad_item_length > 0 THEN
    RAISE EXCEPTION 'Cannot add constraint "item_length_positive" on public.item: % violating row(s) found', v_bad_item_length;
  END IF;
  IF v_bad_item_kg > 0 THEN
    RAISE EXCEPTION 'Cannot add constraint "item_kg_per_m_positive" on public.item: % violating row(s) found', v_bad_item_kg;
  END IF;
  IF v_bad_item_offcut > 0 THEN
    RAISE EXCEPTION 'Cannot add constraint "item_min_offcut_ok" on public.item: % violating row(s) found', v_bad_item_offcut;
  END IF;

  -- 2. Verify or add each expected CHECK constraint by (schema, table, constraint_name)
  FOR v_spec IN
    SELECT *
    FROM (
      VALUES
        (
          'item_unit',
          'item_unit_one_factor',
          'CHECK ((base_per_unit IS NOT NULL) <> (pieces_per_unit IS NOT NULL))',
          'CHECK (((base_per_unit IS NOT NULL) <> (pieces_per_unit IS NOT NULL)))',
          'CHECK ((base_per_unit IS NOT NULL) <> (pieces_per_unit IS NOT NULL))'
        ),
        (
          'item_unit',
          'item_unit_positive',
          'CHECK (COALESCE(base_per_unit, 1) > 0 AND COALESCE(pieces_per_unit, 1) > 0)',
          'CHECK (((COALESCE(base_per_unit, (1)::numeric) > (0)::numeric) AND (COALESCE(pieces_per_unit, 1) > 0)))',
          'CHECK (COALESCE(base_per_unit, 1::numeric) > 0::numeric AND COALESCE(pieces_per_unit, 1) > 0)'
        ),
        (
          'item',
          'item_length_positive',
          'CHECK (length_mm IS NULL OR length_mm > 0)',
          'CHECK (((length_mm IS NULL) OR (length_mm > 0)))',
          'CHECK (length_mm IS NULL OR length_mm > 0)'
        ),
        (
          'item',
          'item_kg_per_m_positive',
          'CHECK (kg_per_m IS NULL OR kg_per_m > 0)',
          'CHECK (((kg_per_m IS NULL) OR (kg_per_m > (0)::numeric)))',
          'CHECK (kg_per_m IS NULL OR kg_per_m > 0::numeric)'
        ),
        (
          'item',
          'item_min_offcut_ok',
          'CHECK (min_offcut_mm IS NULL OR min_offcut_mm >= 0)',
          'CHECK (((min_offcut_mm IS NULL) OR (min_offcut_mm >= 0)))',
          'CHECK (min_offcut_mm IS NULL OR min_offcut_mm >= 0)'
        )
    ) AS specs(table_name, constraint_name, add_sql, expected_def_false, expected_def_true)
  LOOP
    SELECT c.oid, c.contype, c.convalidated
    INTO v_oid, v_contype, v_convalidated
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
    WHERE n.nspname = 'public'
      AND t.relname = v_spec.table_name
      AND c.conname = v_spec.constraint_name;

    IF v_oid IS NULL THEN
      EXECUTE format(
        'ALTER TABLE public.%I ADD CONSTRAINT %I %s',
        v_spec.table_name,
        v_spec.constraint_name,
        v_spec.add_sql
      );
    ELSE
      IF v_contype <> 'c' THEN
        RAISE EXCEPTION 'Constraint "%" on public.% has type "%" instead of CHECK',
          v_spec.constraint_name, v_spec.table_name, v_contype;
      END IF;

      v_def_false := regexp_replace(btrim(pg_get_constraintdef(v_oid, false)), '\s+', ' ', 'g');
      v_def_true := regexp_replace(btrim(pg_get_constraintdef(v_oid, true)), '\s+', ' ', 'g');

      IF v_def_false <> v_spec.expected_def_false AND v_def_true <> v_spec.expected_def_true THEN
        RAISE EXCEPTION 'Constraint "%" on public.% exists with mismatched definition "%" (expected "%")',
          v_spec.constraint_name, v_spec.table_name, v_def_false, v_spec.expected_def_false;
      END IF;

      IF NOT v_convalidated THEN
        RAISE EXCEPTION 'Existing constraint "%" on public.% is not validated',
          v_spec.constraint_name, v_spec.table_name;
      END IF;
    END IF;
  END LOOP;
END
$$;
