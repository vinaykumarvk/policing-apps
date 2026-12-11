// ADR-006 Phase 5 (D-P5-5) platform-web workspace: Search, Case360, the entity review queue, entity detail with revert,
// the reason dialog, navigation gating by audience and the entity-registry / read-models client.
// Node environment like the other platform-web tests: views render through renderToStaticMarkup with each load state.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ShellHeader } from "../App";
import { Case360Panel } from "../components/workspace/Case360View";
import { EntityDetailPanel } from "../components/workspace/EntityDetailView";
import { CandidateQueue } from "../components/workspace/EntityReviewView";
import { ReasonDialog } from "../components/workspace/ReasonDialog";
import { SearchResults } from "../components/workspace/SearchView";
import { WorkspaceOutlet } from "../components/workspace/WorkspaceOutlet";
import {
  EntityApiError,
  acceptCandidate,
  getCase360,
  getEntity,
  hasAudienceAccess,
  isValidReason,
  listCandidates,
  recordDeepLink,
  rejectCandidate,
  resetAudienceTokens,
  revertMerge,
  searchRecords,
  searchResultLink,
  type Candidate,
  type Case360,
  type EntityDetail,
  type SearchResult,
} from "../entity-api";
import i18n from "../i18n";
import en from "../locales/en";
import te from "../locales/te";
import { parseWorkspaceHash, visibleShellRoutes } from "../routes";

const html = (node: JSX.Element) => renderToStaticMarkup(node);
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/'/g, "&#x27;").replace(/"/g, "&quot;");

const ENTITY_A = "0b0a6a3e-7f1d-4c55-9a51-1f9f3a5d0001";
const ENTITY_B = "0b0a6a3e-7f1d-4c55-9a51-1f9f3a5d0002";
const CANDIDATE = "5c3e1f0a-1111-4c55-9a51-1f9f3a5d0aaa";
const MERGE = "7d4e2a1b-2222-4c55-9a51-1f9f3a5d0bbb";

const candidate: Candidate = {
  candidate_id: CANDIDATE,
  status: "open",
  score: 0.9,
  basis: ["phone", "handle"],
  entity_a: ENTITY_A,
  entity_b: ENTITY_B,
  records_a: [{ service: "case-fir", record_id: "person:77" }],
  records_b: [{ service: "dopams", record_id: "subject:42" }, { service: "social-media", record_id: "actor:9" }],
};

const case360: Case360 = {
  case360_version: "platform.case360.v2",
  case: { case_id: "fir:0412", fir_id: 412, fir_reg_num: "FIR-2026-0412", ps_cd: "PS101", last_change_type: "INSERT", record_version: 3, updated_at: "2026-12-10T10:00:00.000Z" },
  findings: [{ finding_id: "fnd-1", finding_type: "call_pattern", severity: "HIGH", state: "OPEN", case_number: "FC-9", dopams_case_ref: "DC-5" }],
  persons: [
    { source_ref: { service: "case-fir", record_id: "person:77" }, status: "active", entity_id: ENTITY_A, open_candidates: 2, other_records: [{ service: "dopams", record_id: "subject:42" }] },
  ],
  degraded: [],
};

const entity: EntityDetail = {
  entity_id: ENTITY_A,
  entity_type: "person",
  version: 3,
  merged_into: null,
  records: [
    { service: "case-fir", record_id: "person:77", status: "active" },
    { service: "dopams", record_id: "subject:42", status: "active" },
  ],
  merges: [
    { merge_id: MERGE, survivor_entity_id: ENTITY_A, merged_entity_id: ENTITY_B, decided_at: "2026-12-10T10:00:00.000Z", reverted_at: null },
    { merge_id: "old-merge", survivor_entity_id: ENTITY_A, merged_entity_id: ENTITY_B, decided_at: "2026-12-01T10:00:00.000Z", reverted_at: "2026-12-02T10:00:00.000Z" },
  ],
};

const searchHits: SearchResult[] = [
  { kind: "fir", id: "fir:0412", title: "FIR-2026-0412 PS101", case_id: "fir:0412", score: 1 },
  { kind: "finding", id: "fnd-1", title: "call_pattern FC-9", case_id: "fir:0412", score: 0.8 },
  { kind: "entity", id: ENTITY_A, title: ENTITY_A, entity_id: ENTITY_A, score: 0.5 },
];

/** Strings that must never appear on a page (OD-2): hashed identifier field names. */
const FORBIDDEN = /fingerprint|name_key|key_id/i;

beforeEach(() => resetAudienceTokens());
afterEach(async () => {
  vi.restoreAllMocks();
  await i18n.changeLanguage("en");
});

// ---------------------------------------------------------------- client

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("entity-registry / read-models client (D-P5-3, D-P5-4 contracts through the D-P5-5 edge prefixes)", () => {
  it("exchanges the audience token first, then GETs /api/entity-registry/v1/candidates with credentials", async () => {
    const requestToken = vi.fn(async () => ({ expiresAt: "x" }));
    const fetchImpl = vi.fn(async () => json(200, { candidates: [candidate] }));
    const out = await listCandidates({ status: "open", basis: "all", limit: 20 }, { baseUrl: "", fetchImpl, requestToken });
    expect(out.candidates).toHaveLength(1);
    expect(requestToken).toHaveBeenCalledWith("entity-registry", expect.anything());
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/entity-registry/v1/candidates?status=open&basis=all&limit=20");
    expect(init.credentials).toBe("include");
    // A second call within the token lifetime does not exchange again.
    await listCandidates({}, { baseUrl: "", fetchImpl, requestToken });
    expect(requestToken).toHaveBeenCalledTimes(1);
  });

  it("re-exchanges once and retries on 401", async () => {
    const requestToken = vi.fn(async () => ({ expiresAt: "x" }));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(401, { error: { code: "TOKEN_MISSING" } }))
      .mockResolvedValueOnce(json(200, entity));
    await expect(getEntity(ENTITY_A, { baseUrl: "", fetchImpl, requestToken })).resolves.toEqual(entity);
    expect(requestToken).toHaveBeenCalledTimes(2);
    expect(fetchImpl.mock.calls[1][0]).toBe(`/api/entity-registry/v1/entities/${ENTITY_A}`);
  });

  it("POSTs accept / reject / revert with the trimmed reason and throws the API error code", async () => {
    const requestToken = vi.fn(async () => ({ expiresAt: "x" }));
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(200, { merge_id: MERGE, survivor_entity_id: ENTITY_A, merged_entity_id: ENTITY_B, entity_version: 2 }))
      .mockResolvedValueOnce(json(409, { error: { code: "CANDIDATE_NOT_OPEN", message: "x" } }))
      .mockResolvedValueOnce(json(409, { error: { code: "MERGE_ALREADY_REVERTED", message: "x" } }));
    const opts = { baseUrl: "", fetchImpl, requestToken };
    await expect(acceptCandidate(CANDIDATE, "  same phone and handle  ", opts)).resolves.toMatchObject({ merge_id: MERGE });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/entity-registry/v1/candidates/${CANDIDATE}/accept`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ reason: "same phone and handle" });

    await expect(rejectCandidate(CANDIDATE, "different people", opts)).rejects.toMatchObject({ code: "CANDIDATE_NOT_OPEN", status: 409 });
    expect(fetchImpl.mock.calls[1][0]).toBe(`/api/entity-registry/v1/candidates/${CANDIDATE}/reject`);
    await expect(revertMerge(MERGE, "wrong merge", opts)).rejects.toThrow("MERGE_ALREADY_REVERTED");
    expect(fetchImpl.mock.calls[2][0]).toBe(`/api/entity-registry/v1/merges/${MERGE}/revert`);
  });

  it("reads Case360 and Search from /api/read-models/", async () => {
    const requestToken = vi.fn(async () => ({ expiresAt: "x" }));
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, case360)).mockResolvedValueOnce(json(200, { results: searchHits }));
    const opts = { baseUrl: "", fetchImpl, requestToken };
    await getCase360("fir:0412", opts);
    expect(fetchImpl.mock.calls[0][0]).toBe("/api/read-models/v1/case360/fir%3A0412");
    expect(requestToken).toHaveBeenCalledWith("read-models", expect.anything());
    await searchRecords({ q: " 0412 ", kind: "fir" }, opts);
    expect(fetchImpl.mock.calls[1][0]).toBe("/api/read-models/v1/search?q=0412&kind=fir");
  });

  it("a network failure is NETWORK_ERROR (status 0); a refused exchange surfaces its code", async () => {
    const requestToken = vi.fn(async () => ({ expiresAt: "x" }));
    const down = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(getCase360("fir:1", { baseUrl: "", fetchImpl: down, requestToken })).rejects.toMatchObject({ code: "NETWORK_ERROR", status: 0 });
    resetAudienceTokens();
    const refused = vi.fn(async () => {
      throw new Error("AUDIENCE_NOT_ENTITLED");
    });
    await expect(getCase360("fir:1", { baseUrl: "", fetchImpl: down, requestToken: refused })).rejects.toBeInstanceOf(EntityApiError);
  });

  it("hasAudienceAccess: true on a granted exchange, false on 403 AUDIENCE_NOT_ENTITLED", async () => {
    await expect(hasAudienceAccess("read-models", { requestToken: async () => ({ expiresAt: "x" }) })).resolves.toBe(true);
    await expect(
      hasAudienceAccess("entity-registry", {
        requestToken: async () => {
          throw new Error("AUDIENCE_NOT_ENTITLED");
        },
      }),
    ).resolves.toBe(false);
  });

  it("deep links open the owning domain app; case-fir persons have no UI", () => {
    expect(recordDeepLink({ service: "dopams", record_id: "subject:42" })).toBe("/dopams/#/subjects/42");
    expect(recordDeepLink({ service: "forensic", record_id: "finding:f-1" })).toBe("/forensic/#/findings/f-1");
    expect(recordDeepLink({ service: "social-media", record_id: "actor:9" })).toBe("/social/");
    expect(recordDeepLink({ service: "case-fir", record_id: "fir:412" })).toBe("#cases/fir%3A412");
    expect(recordDeepLink({ service: "case-fir", record_id: "person:77" })).toBeNull();
    expect(searchResultLink(searchHits[0])).toBe("#cases/fir%3A0412");
    expect(searchResultLink(searchHits[2])).toBe(`#entities/${ENTITY_A}`);
    expect(searchResultLink({ kind: "finding", id: "fnd-2", title: "t", score: 1 })).toBe("/forensic/#/findings/fnd-2");
  });
});

// ---------------------------------------------------------------- routing and navigation gating

describe("shell routes and navigation gating", () => {
  it("parses #search, #cases/<caseId>, #entities/review and #entities/<id>", () => {
    expect(parseWorkspaceHash("#search")).toEqual({ view: "search" });
    expect(parseWorkspaceHash("#cases/fir%3A0412")).toEqual({ view: "case360", caseId: "fir:0412" });
    expect(parseWorkspaceHash("#entities/review")).toEqual({ view: "entity-review" });
    expect(parseWorkspaceHash(`#entities/${ENTITY_A}`)).toEqual({ view: "entity", entityId: ENTITY_A });
    for (const other of ["", "#apps", "#audit", "#routes", "#cases/", "#entities/"]) expect(parseWorkspaceHash(other), other).toBeNull();
  });

  it("shows Search and Entity review only for audiences the user holds a role on", () => {
    const ids = (a: Parameters<typeof visibleShellRoutes>[0]) => visibleShellRoutes(a).map((r) => r.path);
    expect(ids(null)).toEqual(["#apps", "#routes", "#audit"]);
    expect(ids({ "read-models": true, "entity-registry": false })).toEqual(["#apps", "#routes", "#audit", "#search"]);
    expect(ids({ "read-models": false, "entity-registry": true })).toEqual(["#apps", "#routes", "#audit", "#entities/review"]);

    const user = { username: "officer", display_name: "Officer One", persona: "io" };
    const none = html(<ShellHeader user={user} onSignOut={() => undefined} access={{ "read-models": false, "entity-registry": false }} />);
    expect(none).not.toContain('href="#search"');
    expect(none).not.toContain('href="#entities/review"');
    const both = html(<ShellHeader user={user} onSignOut={() => undefined} access={{ "read-models": true, "entity-registry": true }} />);
    expect(both).toContain('href="#search"');
    expect(both).toContain(en["shell.nav_search"]);
    expect(both).toContain('href="#entities/review"');
    expect(both).toContain(en["shell.nav_entity_review"]);
  });

  it("a typed-in hash without the audience role shows the no-access state; unknown access shows checking", () => {
    expect(html(<WorkspaceOutlet view={{ view: "entity-review" }} access={null} />)).toContain(en["workspace.checking_access"]);
    const denied = html(<WorkspaceOutlet view={{ view: "entity-review" }} access={{ "read-models": true, "entity-registry": false }} />);
    expect(denied).toContain(esc(en["workspace.no_access_title"]));
    expect(denied).not.toContain(en["entity_review.heading"]);
  });
});

// ---------------------------------------------------------------- Search

describe("Search view (#search)", () => {
  it("idle, loading, error, empty and success states", () => {
    expect(html(<SearchResults state={{ status: "idle" }} />)).toContain(en["search.idle_title"]);
    expect(html(<SearchResults state={{ status: "loading" }} />)).toContain(en["search.loading"]);
    const error = html(<SearchResults state={{ status: "error", code: "VALIDATION_ERROR" }} onRetry={() => undefined} />);
    expect(error).toContain('role="alert"');
    expect(error).toContain(en["workspace_errors.validation_error"]);
    expect(error).toContain("VALIDATION_ERROR");
    expect(error).toContain(en["workspace.retry"]);
    expect(html(<SearchResults state={{ status: "ready", data: [] }} />)).toContain(en["search.empty_title"]);

    const ok = html(<SearchResults state={{ status: "ready", data: searchHits }} />);
    expect(ok).toContain('href="#cases/fir%3A0412"');
    expect(ok).toContain(`href="#entities/${ENTITY_A}"`);
    expect(ok).toContain(`data-label="${en["search.col_kind"]}"`);
    expect(ok).toContain(en["search.kind_finding"]);
    expect(ok).not.toMatch(FORBIDDEN);
  });
});

// ---------------------------------------------------------------- Case360

describe("Case360 view (#cases/<caseId>)", () => {
  it("loading, error and not-found states", () => {
    expect(html(<Case360Panel state={{ status: "loading" }} />)).toContain(en["case360.loading"]);
    const err = html(<Case360Panel state={{ status: "error", code: "READ_FORBIDDEN" }} />);
    expect(err).toContain(en["workspace_errors.read_forbidden"]);
    expect(err).toContain("READ_FORBIDDEN");
    expect(html(<Case360Panel state={{ status: "error", code: "CASE_NOT_FOUND" }} />)).toContain(en["case360.not_found_title"]);
  });

  it("empty: a case with no persons and no findings", () => {
    const out = html(<Case360Panel state={{ status: "ready", data: { ...case360, persons: [], findings: [] } }} />);
    expect(out).toContain(en["case360.persons_empty"]);
    expect(out).toContain(en["case360.findings_empty"]);
  });

  it("success: service + record ids with deep links, the entity, other-domain records and findings; never hashed identifiers", () => {
    const out = html(<Case360Panel state={{ status: "ready", data: { ...case360, degraded: ["findings"] } }} />);
    expect(out).toContain("FIR-2026-0412");
    expect(out).toContain("person:77");
    expect(out).toContain(`href="#entities/${ENTITY_A}"`);
    expect(out).toContain('href="/dopams/#/subjects/42"');
    expect(out).toContain('href="/forensic/#/findings/fnd-1"');
    expect(out).toContain('href="/dopams/#/cases/DC-5"');
    expect(out).toContain('href="#entities/review"');
    expect(out).toContain(i18n.t("case360.degraded", { parts: "findings" }));
    expect(out).not.toMatch(FORBIDDEN);
  });
});

// ---------------------------------------------------------------- Entity review queue

describe("Entity review queue (#entities/review)", () => {
  it("loading, error, empty states", () => {
    expect(html(<CandidateQueue state={{ status: "loading" }} />)).toContain(en["entity_review.loading"]);
    const err = html(<CandidateQueue state={{ status: "error", code: "ENTITY_READ_FORBIDDEN" }} />);
    expect(err).toContain(en["workspace_errors.entity_read_forbidden"]);
    expect(html(<CandidateQueue state={{ status: "ready", data: [] }} />)).toContain(en["entity_review.empty_title"]);
  });

  it("success: candidate with both sides, basis kinds, records and accept / reject for open candidates", () => {
    const out = html(<CandidateQueue state={{ status: "ready", data: [candidate] }} onDecide={() => undefined} />);
    expect(out).toContain(CANDIDATE);
    expect(out).toContain(`href="#entities/${ENTITY_A}"`);
    expect(out).toContain(`href="#entities/${ENTITY_B}"`);
    expect(out).toContain('href="/dopams/#/subjects/42"');
    expect(out).toContain('href="/social/"');
    expect(out).toContain(en["entity_review.basis_phone"]);
    expect(out).toContain(en["entity_review.basis_handle"]);
    expect(out).toContain(i18n.t("entity_review.score", { score: 90 }));
    expect(out).toContain(en["entity_review.accept"]);
    expect(out).toContain(en["entity_review.reject"]);
    expect(out).not.toMatch(FORBIDDEN);

    const decided = html(<CandidateQueue state={{ status: "ready", data: [{ ...candidate, status: "accepted" }] }} onDecide={() => undefined} />);
    expect(decided).not.toContain(en["entity_review.accept"]);
    expect(decided).toContain(en["entity_review.status_accepted"]);
  });
});

// ---------------------------------------------------------------- Entity detail

describe("Entity detail (#entities/<id>)", () => {
  it("loading, error, not-found states", () => {
    expect(html(<EntityDetailPanel state={{ status: "loading" }} />)).toContain(en["entity_detail.loading"]);
    expect(html(<EntityDetailPanel state={{ status: "error", code: "NETWORK_ERROR" }} />)).toContain(en["workspace_errors.network_error"]);
    expect(html(<EntityDetailPanel state={{ status: "error", code: "ENTITY_NOT_FOUND" }} />)).toContain(en["entity_detail.not_found_title"]);
  });

  it("empty: no visible records and no merges", () => {
    const out = html(<EntityDetailPanel state={{ status: "ready", data: { ...entity, records: [], merges: [] } }} />);
    expect(out).toContain(en["entity_detail.records_empty"]);
    expect(out).toContain(en["entity_detail.merges_empty"]);
  });

  it("success: records with deep links and merge history with revert on the live merge only", () => {
    const out = html(<EntityDetailPanel state={{ status: "ready", data: entity }} onRevert={() => undefined} />);
    expect(out).toContain("person:77");
    expect(out).toContain('href="/dopams/#/subjects/42"');
    expect(out).toContain(MERGE);
    expect(out.split(en["entity_detail.revert"]).length - 1).toBe(1);
    expect(out).toContain("old-merge");
    expect(out).not.toMatch(FORBIDDEN);

    const merged = html(<EntityDetailPanel state={{ status: "ready", data: { ...entity, merged_into: ENTITY_B } }} />);
    expect(merged).toContain(en["entity_detail.merged_into"]);
    expect(merged).toContain(`href="#entities/${ENTITY_B}"`);
  });
});

// ---------------------------------------------------------------- reason dialog

describe("Reason dialog (accept, reject, revert)", () => {
  it("reason must be 3..500 characters after trimming", () => {
    expect(isValidReason("ab")).toBe(false);
    expect(isValidReason("   ab   ")).toBe(false);
    expect(isValidReason("abc")).toBe(true);
    expect(isValidReason("x".repeat(500))).toBe(true);
    expect(isValidReason("x".repeat(501))).toBe(false);
  });

  it("is a labelled modal with a bounded reason field; confirm starts disabled", () => {
    for (const [action, titleKey, confirmKey] of [
      ["accept", "entity_review.accept_title", "entity_review.accept"],
      ["reject", "entity_review.reject_title", "entity_review.reject"],
      ["revert", "entity_detail.revert_title", "entity_detail.revert"],
    ] as const) {
      const out = html(<ReasonDialog action={action} subject={CANDIDATE} onSubmit={async () => undefined} onCancel={() => undefined} />);
      expect(out).toContain('role="dialog"');
      expect(out).toContain('aria-modal="true"');
      expect(out).toContain(en[titleKey]);
      expect(out).toMatch(/<textarea[^>]*minLength="3"[^>]*maxLength="500"|<textarea[^>]*maxLength="500"[^>]*minLength="3"/i);
      expect(out).toContain(CANDIDATE);
      expect(out).toMatch(new RegExp(`<button type="submit"[^>]*disabled=""[^>]*>${en[confirmKey]}</button>`));
      expect(out).toContain(en["common.cancel"]);
    }
  });

  it("shows the API error code of a refused decision as a message", () => {
    const out = html(
      <ReasonDialog action="revert" subject={MERGE} onSubmit={async () => undefined} onCancel={() => undefined} initialError="MERGE_ALREADY_REVERTED" />,
    );
    expect(out).toContain('role="alert"');
    expect(out).toContain(en["workspace_errors.merge_already_reverted"]);
    expect(out).toContain("MERGE_ALREADY_REVERTED");
    const unknown = html(<ReasonDialog action="accept" subject={CANDIDATE} onSubmit={async () => undefined} onCancel={() => undefined} initialError="SOMETHING_NEW" />);
    expect(unknown).toContain(i18n.t("workspace_errors.generic", { code: "SOMETHING_NEW" }));
  });
});

// ---------------------------------------------------------------- locales

describe("workspace strings in en and te", () => {
  const prefixes = ["workspace.", "workspace_errors.", "search.", "case360.", "entity_review.", "entity_detail.", "shell.nav_search", "shell.nav_entity_review"];
  const keys = Object.keys(en).filter((k) => prefixes.some((p) => k.startsWith(p)));

  it("every workspace key exists in te with a non-empty value", () => {
    expect(keys.length).toBeGreaterThan(100);
    for (const k of keys) expect((te as Record<string, string>)[k], k).toBeTruthy();
    for (const k of Object.keys(te).filter((x) => prefixes.some((p) => x.startsWith(p)))) expect(en[k], k).toBeTruthy();
  });

  it("every view renders in Telugu without missing keys", async () => {
    await i18n.changeLanguage("te");
    const missing: string[] = [];
    const prevFallback = i18n.options.fallbackLng;
    i18n.options.fallbackLng = false;
    i18n.options.saveMissing = true;
    i18n.options.missingKeyHandler = (_l, _n, key) => void missing.push(key);
    try {
      const markup = [
        html(<SearchResults state={{ status: "ready", data: searchHits }} />),
        html(<SearchResults state={{ status: "idle" }} />),
        html(<Case360Panel state={{ status: "ready", data: case360 }} />),
        html(<CandidateQueue state={{ status: "ready", data: [candidate] }} onDecide={() => undefined} />),
        html(<EntityDetailPanel state={{ status: "ready", data: entity }} onRevert={() => undefined} />),
        html(<ReasonDialog action="accept" subject={CANDIDATE} onSubmit={async () => undefined} onCancel={() => undefined} initialError="CANDIDATE_NOT_OPEN" />),
      ].join("\n");
      expect(missing).toEqual([]);
      expect(markup).toContain(te["entity_review.accept"]);
      expect(markup).toContain(te["case360.persons_heading"]);
      expect(markup).not.toContain(en["entity_review.accept"]);
    } finally {
      i18n.options.fallbackLng = prevFallback;
      i18n.options.saveMissing = false;
      i18n.options.missingKeyHandler = undefined;
    }
  });
});
