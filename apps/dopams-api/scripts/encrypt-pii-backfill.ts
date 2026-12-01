/**
 * One-time (idempotent) backfill: encrypts Aadhaar, PAN and bank account numbers that
 * were stored before PII_ENCRYPTION_KEY was configured. Safe to re-run; rows already
 * encrypted are skipped.
 *
 * Run (from apps/dopams-api, with DATABASE_URL and PII_ENCRYPTION_KEY set):
 *   npx tsx scripts/encrypt-pii-backfill.ts            # apply
 *   npx tsx scripts/encrypt-pii-backfill.ts --dry-run  # count only
 *
 * Run migration 065_pii_field_encryption.sql first (the API runs migrations on start).
 */
import { pool } from "../src/db";
import {
  ENC_PREFIX,
  encryptBankDetails,
  encryptIdentifiers,
  encryptValue,
  isPiiEncryptionEnabled,
  protectBankAccount,
  protectExtractedEntity,
  protectIdentityDoc,
} from "../src/services/pii-field";
import { normalizeIdentityDoc } from "../src/services/entity-normalizer";

const DRY_RUN = process.argv.includes("--dry-run");
type Row = Record<string, any>;

const counts: Record<string, number> = {};
const bump = (k: string, n = 1) => { counts[k] = (counts[k] ?? 0) + n; };

async function withSavepoint<T>(client: any, fn: () => Promise<T>): Promise<T | "conflict"> {
  await client.query("SAVEPOINT pii_row");
  try {
    const out = await fn();
    await client.query("RELEASE SAVEPOINT pii_row");
    return out;
  } catch (err: any) {
    await client.query("ROLLBACK TO SAVEPOINT pii_row");
    if (err?.code === "23505") return "conflict"; // unique violation
    throw err;
  }
}

async function identityDocuments(client: any): Promise<void> {
  const rows = (await client.query(
    `SELECT document_pk, document_type, document_value FROM identity_document
      WHERE document_type IN ('AADHAAR', 'PAN') AND document_value NOT LIKE $1`, [`${ENC_PREFIX}%`],
  )).rows as Row[];
  bump("identity_document.pending", rows.length);
  if (DRY_RUN) return;
  for (const r of rows) {
    const stored = protectIdentityDoc(r.document_type, r.document_value, normalizeIdentityDoc(r.document_type, r.document_value));
    const res = await withSavepoint(client, () => client.query(
      `UPDATE identity_document SET document_value = $2, normalized_value = $3, value_last4 = $4 WHERE document_pk = $1`,
      [r.document_pk, stored.documentValue, stored.normalizedValue, stored.valueLast4],
    ));
    if (res !== "conflict") { bump("identity_document.encrypted"); continue; }
    // An encrypted row for the same document already exists (created after the key was
    // enabled): move this row's subject links onto it, then drop the plaintext duplicate.
    const target = (await client.query(
      `SELECT document_pk FROM identity_document WHERE document_type = $1 AND normalized_value = $2`,
      [r.document_type, stored.normalizedValue],
    )).rows[0];
    await client.query(
      `INSERT INTO subject_identity_link (subject_id, document_pk, confidence, source_system)
       SELECT l.subject_id, $2, l.confidence, l.source_system FROM subject_identity_link l
        WHERE l.document_pk = $1
          AND NOT EXISTS (SELECT 1 FROM subject_identity_link x WHERE x.subject_id = l.subject_id AND x.document_pk = $2)`,
      [r.document_pk, target.document_pk],
    );
    await client.query(`DELETE FROM subject_identity_link WHERE document_pk = $1`, [r.document_pk]);
    await client.query(`DELETE FROM network_node WHERE node_type = 'IDENTITY_DOC' AND entity_id = $1`, [r.document_pk]);
    await client.query(`DELETE FROM identity_document WHERE document_pk = $1`, [r.document_pk]);
    bump("identity_document.merged_into_existing");
  }
}

async function bankAccounts(client: any): Promise<void> {
  const rows = (await client.query(
    `SELECT account_id, account_number, normalized_key FROM bank_account
      WHERE account_number IS NOT NULL AND account_number NOT LIKE $1`, [`${ENC_PREFIX}%`],
  )).rows as Row[];
  bump("bank_account.pending", rows.length);
  if (DRY_RUN) return;
  for (const r of rows) {
    // normalized_key still holds the plaintext dedup key (account[@IFSC]) for these rows.
    const stored = protectBankAccount(r.account_number, r.normalized_key);
    const res = await withSavepoint(client, () => client.query(
      `UPDATE bank_account SET account_number = $2, normalized_key = $3, account_last4 = $4 WHERE account_id = $1`,
      [r.account_id, stored.accountNumber, stored.normalizedKey, stored.accountLast4],
    ));
    if (res === "conflict") {
      // Transactions reference account_id, so duplicates are left for manual review.
      bump("bank_account.CONFLICT_left_plaintext");
      console.warn(`[backfill] bank_account ${r.account_id}: an encrypted duplicate exists; left unchanged for manual merge`);
    } else {
      bump("bank_account.encrypted");
    }
  }
}

async function subjectProfiles(client: any): Promise<void> {
  const rows = (await client.query(
    `SELECT subject_id, identifiers, bank_account_details, aadhaar_hash, pan_number FROM subject_profile`,
  )).rows as Row[];
  for (const r of rows) {
    const identifiers = encryptIdentifiers(r.identifiers);
    const bank = encryptBankDetails(r.bank_account_details);
    const aadhaar = r.aadhaar_hash ? encryptValue(r.aadhaar_hash) : r.aadhaar_hash;
    const pan = r.pan_number ? encryptValue(r.pan_number) : r.pan_number;
    const changed =
      JSON.stringify(identifiers) !== JSON.stringify(r.identifiers) ||
      JSON.stringify(bank) !== JSON.stringify(r.bank_account_details) ||
      aadhaar !== r.aadhaar_hash || pan !== r.pan_number;
    if (!changed) continue;
    bump("subject_profile.pending");
    if (DRY_RUN) continue;
    await client.query(
      `UPDATE subject_profile SET identifiers = $2, bank_account_details = $3, aadhaar_hash = $4, pan_number = $5 WHERE subject_id = $1`,
      [r.subject_id, identifiers == null ? null : JSON.stringify(identifiers), bank == null ? null : JSON.stringify(bank), aadhaar, pan],
    );
    bump("subject_profile.encrypted");
  }
}

async function extractedEntities(client: any): Promise<void> {
  const rows = (await client.query(
    `SELECT extracted_id, entity_type, entity_value, normalized_value, metadata FROM extracted_entity
      WHERE entity_type IN ('AADHAAR', 'PAN') AND NOT (COALESCE(metadata, '{}'::jsonb) ? 'value_enc')`,
  )).rows as Row[];
  bump("extracted_entity.pending", rows.length);
  if (DRY_RUN) return;
  for (const r of rows) {
    const safe = protectExtractedEntity(r.entity_type, r.entity_value, r.normalized_value ?? r.entity_value);
    await client.query(
      `UPDATE extracted_entity SET entity_value = $2, normalized_value = $3, metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb
        WHERE extracted_id = $1`,
      [r.extracted_id, safe.entityValue, safe.normalizedValue, JSON.stringify(safe.metadata)],
    );
    bump("extracted_entity.encrypted");
  }
}

async function graphLabels(client: any): Promise<void> {
  if (DRY_RUN) return;
  const docs = await client.query(
    `UPDATE network_node n SET label = d.document_type || ':XXXX' || COALESCE(d.value_last4, ''), updated_at = NOW()
       FROM identity_document d
      WHERE n.node_type = 'IDENTITY_DOC' AND n.entity_id = d.document_pk AND d.document_type IN ('AADHAAR', 'PAN')`,
  );
  const accts = await client.query(
    `UPDATE network_node n SET label = COALESCE(b.bank_name, 'Account') || ' *' || COALESCE(b.account_last4, '????'), updated_at = NOW()
       FROM bank_account b
      WHERE n.node_type = 'BANK_ACCOUNT' AND n.entity_id = b.account_id`,
  );
  // Nodes inserted directly (e.g. by seed SQL) can carry a full PAN/Aadhaar in the label
  // without a linked identity_document row: mask the numbers by pattern.
  const loose = await client.query(
    `UPDATE network_node SET
        label = regexp_replace(
                  regexp_replace(label, '([A-Z]{5}[0-9])([0-9]{3}[A-Z])', 'XXXXXX\\2', 'g'),
                  '[0-9]{4}[ -]?[0-9]{4}[ -]?([0-9]{4})', 'XXXX-XXXX-\\1', 'g'),
        updated_at = NOW()
      WHERE node_type = 'IDENTITY_DOC'
        AND (label ~ '[A-Z]{5}[0-9]{4}[A-Z]' OR label ~ '[0-9]{4}[ -]?[0-9]{4}[ -]?[0-9]{4}')`,
  );
  bump("network_node.relabelled", (docs.rowCount ?? 0) + (accts.rowCount ?? 0) + (loose.rowCount ?? 0));
}

async function main(): Promise<void> {
  if (!isPiiEncryptionEnabled()) {
    console.error("PII_ENCRYPTION_KEY is not set; nothing to do.");
    process.exit(1);
  }
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await identityDocuments(client);
    await bankAccounts(client);
    await subjectProfiles(client);
    await extractedEntities(client);
    await graphLabels(client);
    if (DRY_RUN) await client.query("ROLLBACK");
    else await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
  console.log(`[backfill] ${DRY_RUN ? "DRY RUN — " : ""}${JSON.stringify(counts, null, 2)}`);
}

main().catch((err) => {
  console.error("[backfill] failed:", err);
  process.exit(1);
});
