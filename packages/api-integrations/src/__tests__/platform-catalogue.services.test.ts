// ADR-006 P0-02 service catalogue: schema (Ajv2020 strict), ids/tiers, origins on disk, unit grouping,
// single-owner invariant (D6) and coverage of the P0-01 inventory (docs/spec/adr006-p0/inventory.json).
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import servicesJson from "../platform-catalogue/services.json";
import servicesSchema from "../platform-catalogue/schemas/services.schema.json";
import {
  catalogueInvariantViolations,
  entityOwners,
  getPlatformService,
  loadServiceCatalogue,
  PLATFORM_SERVICE_IDS,
  serviceOriginRefs,
  validateServiceCatalogue,
  type ServiceCatalogue,
} from "../platform-catalogue";
import * as pkg from "../index";

const REPO = path.resolve(__dirname, "../../../..");
const clone = (): ServiceCatalogue => structuredClone(servicesJson) as ServiceCatalogue;
const EXPECTED_TIERS: Record<string, string> = {
  "identity-postings": "platform", "audit-ledger": "platform", "ai-gateway": "platform", notifications: "platform", "documents-ocr": "platform",
  "case-fir": "core", "entity-registry": "core", evidence: "core", search: "core",
  dopams: "domain", "social-media": "domain", forensic: "domain", kavach: "domain", raise112: "domain", iqw: "domain", knowledge: "domain",
  "read-models": "read",
};
const IN_PLATFORM_BACKEND = /^(apps\/[^/]+-api|apps\/platform-api|domains\/.+)$/;

describe("platform-catalogue services.json", () => {
  it("schema compiles under Ajv2020 strict and services.json validates", () => {
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const v = ajv.compile(servicesSchema);
    expect(v(servicesJson), JSON.stringify(v.errors)).toBe(true);
  });

  it("loader validates and returns exactly the 17 catalogue ids with their tiers", () => {
    const cat = loadServiceCatalogue();
    const ids = cat.services.map((s) => s.id);
    expect(new Set(ids).size).toBe(17);
    expect([...ids].sort()).toEqual([...PLATFORM_SERVICE_IDS].sort());
    expect(Object.keys(EXPECTED_TIERS).sort()).toEqual([...PLATFORM_SERVICE_IDS].sort());
    for (const s of cat.services) expect(s.tier, s.id).toBe(EXPECTED_TIERS[s.id]);
    expect(catalogueInvariantViolations(cat)).toEqual([]);
  });

  it("is exported from the package entry without replacing existing exports", () => {
    expect(pkg.loadServiceCatalogue).toBe(loadServiceCatalogue);
    expect(pkg.FIR_TOPIC).toBe("cctns.fir.v1");
    expect(typeof pkg.validateFirEvent).toBe("function");
  });

  it("repo-path origins exist on disk; external-repo in-repo adapters exist; new origins carry no paths", () => {
    for (const s of loadServiceCatalogue().services) {
      if (s.origin.kind === "repo-path") for (const r of serviceOriginRefs(s)) expect(existsSync(path.join(REPO, r)), `${s.id} ${r}`).toBe(true);
      if (s.origin.kind === "external-repo") {
        expect(s.origin.ref).toMatch(/^[A-Za-z0-9._-]+$/);
        for (const r of s.origin.refs ?? []) expect(existsSync(path.join(REPO, r)), `${s.id} ${r}`).toBe(true);
      }
      if (s.origin.kind === "new") expect(serviceOriginRefs(s)).toEqual([]);
    }
    expect(getPlatformService("iqw").origin).toMatchObject({ kind: "external-repo", ref: "compliant-parser" });
    expect(getPlatformService("knowledge").origin).toMatchObject({ kind: "external-repo", ref: "Generic-RAG-app" });
    expect(getPlatformService("iqw").language).toBe("python");
    expect(getPlatformService("knowledge").language).toBe("ts"); // amendment 1.5.0: TS API (+ Python worker)
  });

  it("groups services into 8..12 declared deployable units, each with a rationale", () => {
    const cat = loadServiceCatalogue();
    const used = new Set(cat.services.map((s) => s.deployable_unit));
    expect(used.size).toBeGreaterThanOrEqual(8);
    expect(used.size).toBeLessThanOrEqual(12);
    expect([...used].sort()).toEqual(cat.deployable_units.map((u) => u.id).sort());
    for (const u of cat.deployable_units) expect(u.rationale.length).toBeGreaterThanOrEqual(10);
  });

  it("single-owner invariant: each entity has exactly one owner; required entities are owned", () => {
    const all = loadServiceCatalogue().services.flatMap((s) => s.owns);
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThanOrEqual(10);
    const owners = entityOwners();
    expect(owners).toMatchObject({
      person: "entity-registry",
      fir: "case-fir",
      evidence: "evidence",
      custody_event: "evidence",
      user: "identity-postings",
      posting: "identity-postings",
      audit_event: "audit-ledger",
    });
  });

  it("every in-platform backend in the P0-01 inventory is mapped to an origin or explicitly excluded", () => {
    const inv = JSON.parse(readFileSync(path.join(REPO, "docs/spec/adr006-p0/inventory.json"), "utf8")) as {
      services: Array<{ path: string; kind: string; repo?: string }>;
    };
    const cat = loadServiceCatalogue();
    const mapped = new Set(cat.services.flatMap(serviceOriginRefs));
    const excluded = new Set(cat.excluded.map((e) => e.path));
    for (const x of inv.services) {
      if (x.kind === "external") {
        expect(cat.services.some((s) => s.origin.kind === "external-repo" && s.origin.ref === x.repo), x.path).toBe(true);
        continue;
      }
      // every non-external inventory entry (backends, sidecars, simulators, UIs) is accounted for
      expect(mapped.has(x.path) || excluded.has(x.path), x.path).toBe(true);
      if (IN_PLATFORM_BACKEND.test(x.path)) expect(mapped.has(x.path), `${x.path} should be mapped`).toBe(true);
    }
    for (const e of cat.excluded) {
      expect(e.reason.length).toBeGreaterThanOrEqual(10);
      expect(existsSync(path.join(REPO, e.path)), e.path).toBe(true);
    }
  });

  it("is deterministic: sorted owns/refs/units/exclusions, no timestamps or absolute paths", () => {
    const raw = readFileSync(path.join(REPO, "packages/api-integrations/src/platform-catalogue/services.json"), "utf8");
    expect(raw).not.toMatch(/\/Users\/|\/home\/|[A-Z]:\\\\/);
    expect(raw).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    const sorted = (a: string[]) => [...a].sort();
    const cat = loadServiceCatalogue();
    for (const s of cat.services) {
      expect(s.owns).toEqual(sorted(s.owns));
      if (s.origin.refs) expect(s.origin.refs).toEqual(sorted(s.origin.refs));
    }
    expect(cat.deployable_units.map((u) => u.id)).toEqual(sorted(cat.deployable_units.map((u) => u.id)));
    expect(cat.excluded.map((e) => e.path)).toEqual(sorted(cat.excluded.map((e) => e.path)));
  });

  it("rejects catalogues that break the schema or the invariants", () => {
    const badTier = clone();
    (badTier.services[0] as { tier: string }).tier = "edge";
    expect(validateServiceCatalogue(badTier).ok).toBe(false);

    const dupOwner = clone();
    dupOwner.services[1].owns.push("person");
    const r1 = validateServiceCatalogue(dupOwner);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.errors).toMatch(/entity person owned by/);

    const tooFewUnits = clone();
    for (const s of tooFewUnits.services) s.deployable_unit = "core-records";
    const r2 = validateServiceCatalogue(tooFewUnits);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.errors).toMatch(/outside 8\.\.12/);

    const missingFrom = clone();
    const ns = missingFrom.services.find((s) => s.origin.kind === "new")!;
    delete ns.origin.from;
    expect(validateServiceCatalogue(missingFrom).ok).toBe(false);

    const unknownField = clone() as unknown as { services: Array<Record<string, unknown>> };
    unknownField.services[0].owner_team = "x";
    expect(validateServiceCatalogue(unknownField).ok).toBe(false);
  });
});
