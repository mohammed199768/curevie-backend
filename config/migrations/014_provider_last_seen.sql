-- Hiring system sync (R-016): when a provider's app last had a live connection. Stamped by utils/socket.js each time
-- a provider's socket connects and each time it disconnects; read by GET /integrations/hiring/online-providers.
-- NULL = never seen since this column was added.

ALTER TABLE service_providers ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
