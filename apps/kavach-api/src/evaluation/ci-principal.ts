// svc_ci principal (LLD FR-013 §6.1 "svc_ci principal", D-10; auth-matrix role svc_ci, credential KAVACH_CI_TOKEN).
// `Authorization: Bearer <token>` is accepted as svc_ci ONLY on the routes whose auth-matrix cell allows svc_ci:
// kavachListModelVersions (AUTH-KAV-EVAL-001 v2, A-5), kavachStartEvaluationRun, kavachGetEvaluationRun,
// kavachGetUatReport. Comparison: timingSafeEqual(sha256(token), sha256(KAVACH_CI_TOKEN)). KAVACH_CI_TOKEN unset/empty →
// never matches. On any other route the CI token is no credential (normal 401 from the session hook). The token is
// never logged.
import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyRequest } from "fastify";
import type { AuthPayload } from "@puda/api-core";

export const SVC_CI = "svc_ci";
const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const CI_ROUTES: ReadonlyArray<{ method: string; re: RegExp }> = [
  { method: "GET", re: /^\/api\/v1\/evaluation\/models$/ },
  { method: "POST", re: /^\/api\/v1\/evaluation\/runs$/ },
  { method: "GET", re: new RegExp(`^/api/v1/evaluation/runs/${UUID}$`) },
  { method: "GET", re: new RegExp(`^/api/v1/evaluation/runs/${UUID}/report$`) },
];

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export function isCiRoute(method: string, url: string): boolean {
  const p = url.split("?")[0];
  return CI_ROUTES.some((r) => r.method === method && r.re.test(p));
}

/** The svc_ci principal when the request carries the CI token on a svc_ci route, else null. */
export function ciPrincipalOf(request: FastifyRequest, env: NodeJS.ProcessEnv = process.env): AuthPayload | null {
  const expected = env.KAVACH_CI_TOKEN;
  if (!expected) return null;
  const h = request.headers.authorization;
  if (!h || !h.startsWith("Bearer ")) return null;
  if (!isCiRoute(request.method, request.url)) return null;
  if (!timingSafeEqual(digest(h.slice(7)), digest(expected))) return null;
  return { userId: SVC_CI, userType: "SERVICE", roles: [SVC_CI], jti: "", unitId: null, scopePaths: [], postings: [] } as AuthPayload;
}
