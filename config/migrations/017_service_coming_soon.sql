-- "Coming soon" services (R-047): a service the patient site shows with a "coming soon" label but nobody can order
-- yet (first use: physical therapy and occupational therapy). It stays is_active = TRUE so the public lists keep
-- returning it; orders are refused by the server (ITEM_COMING_SOON). Set from the admin panel's service form.

ALTER TABLE services ADD COLUMN IF NOT EXISTS coming_soon BOOLEAN NOT NULL DEFAULT FALSE;
