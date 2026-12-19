-- Voice assistant knowledge search (R-013): the embedding of every searchable document (a service, a package or a
-- written fact), so the backend embeds each one once and again only when its text changes (modules/assistant/
-- knowledge.js). doc_key is 'S:<service id>', 'P:<package id>' or 'F:<fact key>'; text_hash is of the embedded text.
-- Vectors are unit length; similarity is a dot product done in the backend (a few hundred rows, no extension needed).

CREATE TABLE IF NOT EXISTS assistant_knowledge_vectors (
  doc_key     VARCHAR(80) PRIMARY KEY,
  text_hash   VARCHAR(32) NOT NULL,
  model       VARCHAR(60) NOT NULL,
  vector      REAL[] NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
