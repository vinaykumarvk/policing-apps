import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  blindIndex,
  decryptDeep,
  decryptSubjectRow,
  decryptValue,
  encryptBankDetails,
  encryptIdentifiers,
  encryptValue,
  identityLookupKey,
  isEncrypted,
  protectBankAccount,
  protectExtractedEntity,
  protectIdentityDoc,
  resetPiiKeysForTest,
} from "../services/pii-field";

const KEY = "test-pii-key-0123456789abcdef0123456789";

function withKey(key: string | undefined): void {
  if (key === undefined) delete process.env.PII_ENCRYPTION_KEY;
  else process.env.PII_ENCRYPTION_KEY = key;
  resetPiiKeysForTest();
}

describe("pii-field with a key", () => {
  beforeEach(() => withKey(KEY));
  afterEach(() => withKey(undefined));

  it("round-trips and uses a fresh IV per call", () => {
    const a = encryptValue("1234 5678 9012");
    const b = encryptValue("1234 5678 9012");
    expect(isEncrypted(a)).toBe(true);
    expect(a).not.toBe(b);
    expect(a).not.toContain("9012");
    expect(decryptValue(a)).toBe("1234 5678 9012");
  });

  it("does not double-encrypt and passes plaintext through on decrypt", () => {
    const once = encryptValue("ABCDE1234F");
    expect(encryptValue(once)).toBe(once);
    expect(decryptValue("legacy plaintext")).toBe("legacy plaintext");
  });

  it("rejects tampered ciphertext", () => {
    const enc = encryptValue("ABCDE1234F");
    const body = enc.slice(-6);
    const flipped = enc.slice(0, -6) + (body[0] === "A" ? "B" : "A") + body.slice(1);
    expect(() => decryptValue(flipped)).toThrow();
  });

  it("rejects ciphertext made with a different key", () => {
    const enc = encryptValue("ABCDE1234F");
    withKey("another-pii-key-0123456789abcdef012345");
    expect(() => decryptValue(enc)).toThrow();
  });

  it("blind index is deterministic, keyed, and separated by kind", () => {
    expect(blindIndex("AADHAAR", "123456789012")).toBe(blindIndex("AADHAAR", "123456789012"));
    expect(blindIndex("AADHAAR", "123456789012")).not.toBe(blindIndex("PAN", "123456789012"));
    expect(blindIndex("AADHAAR", "123456789012")).not.toContain("123456789012");
    const first = blindIndex("PAN", "ABCDE1234F");
    withKey("another-pii-key-0123456789abcdef012345");
    expect(blindIndex("PAN", "ABCDE1234F")).not.toBe(first);
  });

  it("protects only sensitive identity documents, and lookups match what is stored", () => {
    const aadhaar = protectIdentityDoc("AADHAAR", "1234 5678 9012", "123456789012");
    expect(isEncrypted(aadhaar.documentValue)).toBe(true);
    expect(aadhaar.normalizedValue).toBe(identityLookupKey("AADHAAR", "123456789012"));
    expect(aadhaar.valueLast4).toBe("9012");
    const passport = protectIdentityDoc("PASSPORT", "K1234567", "K1234567");
    expect(passport).toEqual({ documentValue: "K1234567", normalizedValue: "K1234567", valueLast4: null });
  });

  it("protects bank accounts with a blind dedup key and clear last four", () => {
    const acc = protectBankAccount("0012-3456-7890", "001234567890@HDFC0001234");
    expect(decryptValue(acc.accountNumber)).toBe("0012-3456-7890");
    expect(acc.normalizedKey).toBe(blindIndex("BANK_ACCOUNT", "001234567890@HDFC0001234"));
    expect(acc.accountLast4).toBe("7890");
  });

  it("masks extracted Aadhaar/PAN and keeps the full value only encrypted", () => {
    const e = protectExtractedEntity("AADHAAR", "1234 5678 9012", "123456789012");
    expect(e.entityValue).toBe("XXXX9012");
    expect(decryptValue(e.metadata.value_enc as string)).toBe("1234 5678 9012");
    expect(protectExtractedEntity("PHONE", "9876543210", "9876543210").entityValue).toBe("9876543210");
  });

  it("encrypts subject identifiers and bank details, and decryptSubjectRow restores them", () => {
    const identifiers = encryptIdentifiers({ aadhaarHash: "1234 5678 9012", panNumber: "ABCDE1234F", voterId: "XYZ1234567", other: "—" });
    expect(isEncrypted(identifiers.aadhaarHash)).toBe(true);
    expect(isEncrypted(identifiers.panNumber)).toBe(true);
    expect(identifiers.voterId).toBe("XYZ1234567");
    expect(identifiers.other).toBe("—");
    const bank = encryptBankDetails([{ bank: "HDFC", account: "001234567890", ifsc: "HDFC0001234" }]);
    expect(isEncrypted(bank[0].account)).toBe(true);
    expect(bank[0].ifsc).toBe("HDFC0001234");

    const row = decryptSubjectRow({ identifiers, bank_account_details: bank, pan_number: encryptValue("ABCDE1234F"), aadhaar_hash: null });
    expect(row.identifiers).toEqual({ aadhaarHash: "1234 5678 9012", panNumber: "ABCDE1234F", voterId: "XYZ1234567", other: "—" });
    expect(row.bank_account_details).toEqual([{ bank: "HDFC", account: "001234567890", ifsc: "HDFC0001234" }]);
    expect(row.pan_number).toBe("ABCDE1234F");
  });

  it("decryptDeep leaves non-string values untouched", () => {
    const date = new Date(0);
    expect(decryptDeep({ n: 1, b: true, d: date, x: null })).toEqual({ n: 1, b: true, d: date, x: null });
  });
});

describe("pii-field without a key", () => {
  beforeEach(() => withKey(undefined));

  it("stores values as before so existing deployments keep working", () => {
    expect(encryptValue("1234 5678 9012")).toBe("1234 5678 9012");
    expect(protectIdentityDoc("AADHAAR", "1234 5678 9012", "123456789012").normalizedValue).toBe("123456789012");
    expect(protectBankAccount("001234567890", "001234567890").normalizedKey).toBe("001234567890");
    expect(protectExtractedEntity("PAN", "ABCDE1234F", "ABCDE1234F").entityValue).toBe("ABCDE1234F");
  });

  it("refuses to decrypt encrypted data without the key", () => {
    withKey(KEY);
    const enc = encryptValue("ABCDE1234F");
    withKey(undefined);
    expect(() => decryptValue(enc)).toThrow(/PII_ENCRYPTION_KEY/);
  });

  it("rejects a short key", () => {
    withKey("too-short");
    expect(() => encryptValue("x")).toThrow(/32 characters/);
  });
});
