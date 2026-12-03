// Fixed server texts (LLD FR-005 §4.7). Shown instead of an uncited document answer (D-5.6).
export const SERVER_MESSAGES = {
  "docs.not_found": {
    en: "No relevant passage was found in the document corpus for this question.",
    te: "ఈ ప్రశ్నకు సంబంధించిన భాగం పత్రాల సేకరణలో కనుగొనబడలేదు.",
  },
} as const;

export type ServerMessageKey = keyof typeof SERVER_MESSAGES;

export function serverMessage(key: ServerMessageKey, language: "en" | "te"): string {
  return SERVER_MESSAGES[key][language] ?? SERVER_MESSAGES[key].en;
}
