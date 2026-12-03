// Language detection (LLD FR-004 §7.1): `te` when Telugu letters are ≥ 30 % of all letters, else `en`; the request's
// `language` overrides detection. Single implementation shared with the pipeline (api-core detectLanguage).
import { detectLanguage as coreDetect, type NlLanguage } from "@puda/api-core";

export function detectLanguage(question: string): NlLanguage {
  return coreDetect(question);
}

export function resolveLanguage(question: string, requested?: NlLanguage): NlLanguage {
  return requested ?? detectLanguage(question);
}

export function languageName(l: NlLanguage): "English" | "Telugu" {
  return l === "te" ? "Telugu" : "English";
}
