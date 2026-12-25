-- The point a patient shared when ordering (R-019): the device's location, or a pin dropped on a map. Optional: an
-- order without it keeps working with its area and typed address. Read by the owner's hiring system to tell how far
-- each provider is from the case; nothing in pricing or assignment uses it.
--
--   location_lat / location_lng   both set or both empty

ALTER TABLE cases ADD COLUMN IF NOT EXISTS location_lat DOUBLE PRECISION;
ALTER TABLE cases ADD COLUMN IF NOT EXISTS location_lng DOUBLE PRECISION;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'cases_location_point_chk') THEN
    ALTER TABLE cases ADD CONSTRAINT cases_location_point_chk
      CHECK ((location_lat IS NULL AND location_lng IS NULL)
          OR (location_lat BETWEEN -90 AND 90 AND location_lng BETWEEN -180 AND 180));
  END IF;
END
$$;
