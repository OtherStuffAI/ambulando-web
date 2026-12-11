ALTER TABLE lots DROP CONSTRAINT lots_kind_check;
ALTER TABLE lots ADD CONSTRAINT lots_kind_check
  CHECK (kind IN ('monthly_included', 'purchased', 'adopted', 'trial'));
