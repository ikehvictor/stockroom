-- A transfer shortfall can be recorded in weight, pieces, or both. Preserve
-- those independent ledger deltas for tracked items.
ALTER TABLE "movement_line"
  DROP CONSTRAINT "movement_line_qty_nonzero_chk";

ALTER TABLE "movement_line"
  ADD CONSTRAINT "movement_line_qty_or_pieces_nonzero_chk"
  CHECK ("qty" <> 0 OR COALESCE("pieces", 0) <> 0);

ALTER TABLE "stock_balance"
  DROP CONSTRAINT "stock_balance_tracks_pieces_chk";
