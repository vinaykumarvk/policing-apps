// UX handoff §12 analytics events (EVT-003 trace_opened, EVT-004 citation_opened, EVT-005 image_analysed). kavach-ui has
// no analytics transport yet: events are dispatched as a `kavach:analytics` DOM event (window) so a collector can be
// attached later without touching the screens. Payloads carry ids, counts and codes only — never question text, answer
// text, excerpts or image content.
export type AnalyticsEvent =
  | { name: "trace_opened"; query_id: string; from: "button" | "citation" }
  | { name: "citation_opened"; query_id: string; n: number }
  | {
      name: "image_analysed";
      mime: string;
      size_bucket: "<1MB" | "1-5MB" | ">5MB";
      outcome: string;
      reject_reason: string | null;
      latency_ms: number;
    };

export function track(event: AnalyticsEvent): void {
  try {
    window.dispatchEvent(new CustomEvent("kavach:analytics", { detail: event }));
  } catch {
    /* analytics never breaks a screen */
  }
}
