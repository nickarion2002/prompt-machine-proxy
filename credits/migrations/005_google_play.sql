-- Keep only irreversible receipt references except for the encrypted retry queue.
CREATE TABLE play_receipts (
  receipt_id text PRIMARY KEY CHECK (receipt_id ~ '^gp_[A-Za-z0-9_-]{43}$'),
  environment text CHECK (environment IN ('production','sandbox')),
  product_id text CHECK (product_id IN ('prompt_maschine_generations_3','prompt_maschine_generations_5','prompt_maschine_generations_10')),
  order_hash text UNIQUE,
  pending_ack bytea,
  retry_after timestamptz,
  voided_at timestamptz,
  needs_review boolean NOT NULL DEFAULT false,
  CHECK ((pending_ack IS NULL) = (retry_after IS NULL)),
  CHECK (pending_ack IS NULL OR (voided_at IS NULL AND environment IS NOT NULL AND product_id IS NOT NULL))
);
CREATE INDEX play_retry ON play_receipts (retry_after) WHERE pending_ack IS NOT NULL;
CREATE TABLE play_sync (job text PRIMARY KEY CHECK (job = 'voids'), last_success timestamptz, lease_until timestamptz);
INSERT INTO play_sync(job) VALUES ('voids');
