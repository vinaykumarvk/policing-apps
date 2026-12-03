// Image object key and its at-rest protection (LLD FR-006 D-6.9; AMB-20; LLD FR-015 WP-9). The key is
// images/<yyyy>/<mm>/<sha256>.<ext> (UTC upload month; same bytes → same object). The DB column holds
// encryptField(key) (AES-256-GCM, PII_ENCRYPTION_KEY); reads use decryptField, which throws on tampering.
import { decryptField, encryptField } from "@puda/api-core";
import type { ImageExt } from "./sniff";

export function imageObjectKey(sha256: string, ext: ImageExt, at: Date): string {
  const yyyy = String(at.getUTCFullYear()).padStart(4, "0");
  const mm = String(at.getUTCMonth() + 1).padStart(2, "0");
  return `images/${yyyy}/${mm}/${sha256}.${ext}`;
}

export const protectStorageKey = (key: string): string => encryptField(key);
export const revealStorageKey = (stored: string): string => decryptField(stored);
