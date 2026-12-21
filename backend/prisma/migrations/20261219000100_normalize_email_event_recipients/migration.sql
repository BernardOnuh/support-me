-- Normalize historical EmailEvent.recipient values written before
-- application-level normalization (#534), so sendEmail's suppression check can
-- query with plain equality and use the (recipient, createdAt) btree index
-- instead of LOWER()/ILIKE (#672).
UPDATE "EmailEvent"
SET "recipient" = LOWER(BTRIM("recipient", E' \t\n\r'))
WHERE "recipient" <> LOWER(BTRIM("recipient", E' \t\n\r'));
