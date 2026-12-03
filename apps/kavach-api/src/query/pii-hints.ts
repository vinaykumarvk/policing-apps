// PII column hints for the live data dictionary (LLD FR-004 §6.5). Only transactional tables (isMaster = false) get
// hints; the first matching rule on the lower-cased column name wins. For cctns: t_person.name_en / name_te /
// relative_name → PERSON_NAME, address_text → ADDRESS, mobile_no → PHONE, uid_no → AADHAAR.
import type { PiiKind } from "@puda/api-core";

const RULES: Array<[RegExp, PiiKind]> = [
  [/(^|_)(uid|aadhaar|aadhar)(_|$)/, "AADHAAR"],
  [/(^|_)pan(_no)?($)/, "PAN"],
  [/(mobile|phone|tel)(_|$)/, "PHONE"],
  [/email/, "EMAIL"],
  [/(acct|account)(_no)?$/, "BANK_ACCOUNT"],
  [/ifsc/, "IFSC"],
  [/(veh|vehicle)_?(reg|no|num)/, "VEHICLE_REG"],
  [/addr/, "ADDRESS"],
  [/(^|_)(name|nm)(_en|_te)?$|relative_name/, "PERSON_NAME"],
];

export function piiHintFor(columnName: string, isMaster: boolean): PiiKind | undefined {
  if (isMaster) return undefined;
  const n = columnName.toLowerCase();
  for (const [re, kind] of RULES) if (re.test(n)) return kind;
  return undefined;
}
