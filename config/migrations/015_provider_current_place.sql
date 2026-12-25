-- Where a provider is working right now (R-018). When a provider goes online the app asks which of his coverage
-- areas he is in and, optionally, his point on the map (the phone's location, which he can move by hand). He can
-- change both while online. Going offline keeps the last place, so the owner still sees where he last was.
--
--   current_area_id   one of the provider's coverage areas (provider_areas); cleared when that area leaves his coverage
--   current_lat/lng   the optional point on the map: both set or both empty
--   current_place_at  when the place was last set
--
-- Information for the owner only: case assignment does not read these columns.

ALTER TABLE service_providers ADD COLUMN IF NOT EXISTS current_area_id UUID REFERENCES areas(id) ON DELETE SET NULL;
ALTER TABLE service_providers ADD COLUMN IF NOT EXISTS current_lat DOUBLE PRECISION;
ALTER TABLE service_providers ADD COLUMN IF NOT EXISTS current_lng DOUBLE PRECISION;
ALTER TABLE service_providers ADD COLUMN IF NOT EXISTS current_place_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'service_providers_current_point_chk') THEN
    ALTER TABLE service_providers ADD CONSTRAINT service_providers_current_point_chk
      CHECK ((current_lat IS NULL AND current_lng IS NULL)
          OR (current_lat BETWEEN -90 AND 90 AND current_lng BETWEEN -180 AND 180));
  END IF;
END
$$;
