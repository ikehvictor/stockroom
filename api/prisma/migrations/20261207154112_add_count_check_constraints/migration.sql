-- This is an empty migration.
-- Approver cannot be the person who counted
ALTER TABLE "count"
ADD CONSTRAINT count_approver_not_counter
CHECK (
     approved_by <> counted_by
);
-- Expected quantity must be non-negative
ALTER TABLE "count_line"
ADD CONSTRAINT count_line_expected_qty_gte_zero
CHECK (expected_qty >= 0);


-- Counted quantity must be non-negative
ALTER TABLE "count_line"
ADD CONSTRAINT count_line_counted_qty_gte_zero
CHECK (

     counted_qty >= 0
);


-- Expected pieces must be non-negative
ALTER TABLE "count_line"
ADD CONSTRAINT count_line_expected_pieces_gte_zero
CHECK (
     expected_pieces >= 0
);


-- Counted pieces must be non-negative
ALTER TABLE "count_line"
ADD CONSTRAINT count_line_counted_pieces_gte_zero
CHECK (
     counted_pieces >= 0
);


-- Length must be positive when provided
ALTER TABLE "count_line"
ADD CONSTRAINT count_line_length_mm_gt_zero
CHECK (
 length_mm > 0
);