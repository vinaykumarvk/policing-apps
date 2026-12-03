// Shared helpers for the type renderers (LLD FR-012 §9.1 OutputRenderer). Payload values are data: rendered as text,
// never as HTML or links.
import type { ReactNode } from "react";

export type Payload = Record<string, unknown>;
export interface RendererProps {
  payload: Payload;
}

export function text(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

export function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

export function obj(v: unknown): Payload {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Payload) : {};
}

export function Row({ label, children }: { label: string; children: ReactNode }): JSX.Element {
  return (
    <div className="signoff-kv__row">
      <dt className="signoff-kv__label">{label}</dt>
      <dd className="signoff-kv__value">{children}</dd>
    </div>
  );
}
