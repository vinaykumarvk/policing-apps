-- Field-level encryption for Aadhaar, PAN and bank account numbers (src/services/pii-field.ts).
-- Encrypted values ("enc:v1:...") and blind indexes ("bi:<hex>") are longer than the
-- original VARCHAR limits, so widen the columns. Keep the last four characters in
-- clear for labels (graph edges, masked display). Existing rows are encrypted by
-- scripts/encrypt-pii-backfill.ts once PII_ENCRYPTION_KEY is configured.

ALTER TABLE identity_document ALTER COLUMN document_value TYPE TEXT;
ALTER TABLE identity_document ALTER COLUMN normalized_value TYPE TEXT;
ALTER TABLE identity_document ADD COLUMN IF NOT EXISTS value_last4 VARCHAR(4);

ALTER TABLE bank_account ALTER COLUMN account_number TYPE TEXT;
ALTER TABLE bank_account ALTER COLUMN normalized_key TYPE TEXT;
ALTER TABLE bank_account ADD COLUMN IF NOT EXISTS account_last4 VARCHAR(4);

UPDATE identity_document
   SET value_last4 = RIGHT(regexp_replace(document_value, '[^0-9A-Za-z]', '', 'g'), 4)
 WHERE value_last4 IS NULL
   AND document_type IN ('AADHAAR', 'PAN')
   AND document_value NOT LIKE 'enc:%';

UPDATE bank_account
   SET account_last4 = RIGHT(regexp_replace(account_number, '[^0-9A-Za-z]', '', 'g'), 4)
 WHERE account_last4 IS NULL
   AND account_number IS NOT NULL
   AND account_number NOT LIKE 'enc:%';
