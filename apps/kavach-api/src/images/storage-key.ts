// Image storage key and its at-rest protection (LLD FR-006 AM-006-2 / AM-006-3, replacing the D-6.9 key format;
// AMB-20; LLD FR-015 WP-9). The storage key is a random UUID v4 per upload — never derived from sha256 or the upload
// time — and the MinIO object is `images/<uuid>`. The DB column holds encryptField(uuid) bound with the AAD
// `image_upload:storage_key:<image_id>`, so a value copied to another row does not decrypt.
import { randomUUID } from "node:crypto";
import { decryptField, encryptField, fieldAad } from "@puda/api-core";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export const newStorageKey = (): string => randomUUID();
export const imageObjectKey = (storageKey: string): string => {
  if (!UUID_V4.test(storageKey)) throw new Error("storage key invalid");
  return `images/${storageKey}`;
};
const aadFor = (imageId: string) => fieldAad("image_upload", "storage_key", imageId);
export const protectStorageKey = (storageKey: string, imageId: string): string => encryptField(storageKey, aadFor(imageId));
export const revealStorageKey = (stored: string, imageId: string): string => decryptField(stored, aadFor(imageId));
