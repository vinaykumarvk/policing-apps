// GET /api/v1/platform/hierarchy/nodes (API-PLAT-001, AUTH-PLAT-001) and /hierarchy/nodes/{nodeId} (API-PLAT-002,
// AUTH-PLAT-002). Any authenticated platform session (SR-NONE: master data, no personal data; not audited, §14).
// The gateway resolves the session first (401 AUTH_REQUIRED / CLAIMS_DENIED).
import { isHierarchyLevel, NODE_PATH_RE } from "../../../../packages/authz/src";
import type { HierarchyNodeRecord, PostingStore } from "./posting-store";

export const HIERARCHY_NODES_PATH = "/api/v1/platform/hierarchy/nodes";

export function isHierarchyRoute(pathname: string): boolean {
  return pathname === HIERARCHY_NODES_PATH || pathname.startsWith(`${HIERARCHY_NODES_PATH}/`);
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

const bodyInvalid = () => json(400, { error: { code: "ADMIN_BODY_INVALID" } });

export function nodeView(node: HierarchyNodeRecord): HierarchyNodeRecord {
  return { ...node };
}

export async function handleHierarchyRoute(request: Request, store: PostingStore): Promise<Response | null> {
  const url = new URL(request.url);
  if (request.method !== "GET") {
    return null; // read-only resource: other methods fall through (404 from the platform app)
  }

  if (url.pathname === HIERARCHY_NODES_PATH) {
    const params = url.searchParams;
    const rawQ = params.get("q");
    const rawLevel = params.get("level");
    const rawParent = params.get("parentId");
    const rawUnder = params.get("under");
    const rawLimit = params.get("limit");

    let q: string | null = null;
    if (rawQ !== null) {
      q = rawQ.trim().normalize("NFC");
      if ([...q].length < 2 || [...q].length > 100) return bodyInvalid();
    }
    if (rawLevel !== null && !isHierarchyLevel(rawLevel)) return bodyInvalid();
    if (rawParent !== null && (rawParent.trim() === "" || rawParent.length > 128)) return bodyInvalid();
    if (rawUnder !== null && (rawUnder.length > 512 || !NODE_PATH_RE.test(rawUnder))) return bodyInvalid();
    let limit = 50;
    if (rawLimit !== null) {
      if (!/^\d{1,4}$/.test(rawLimit)) return bodyInvalid();
      limit = Number(rawLimit);
      if (limit < 1 || limit > 200) return bodyInvalid();
    }
    if (q === null && rawLevel === null && rawParent === null && rawUnder === null) return bodyInvalid();

    const nodes = await store.searchNodes({
      q,
      level: rawLevel !== null && isHierarchyLevel(rawLevel) ? rawLevel : null,
      parentId: rawParent,
      under: rawUnder,
      limit,
    });
    return json(200, { nodes: nodes.map(nodeView) });
  }

  const segments = url.pathname.slice(HIERARCHY_NODES_PATH.length).split("/").filter(Boolean);
  if (segments.length !== 1) {
    return json(404, { error: { code: "HIERARCHY_NODE_NOT_FOUND" } });
  }
  let nodeId: string;
  try {
    nodeId = decodeURIComponent(segments[0]);
  } catch {
    return json(404, { error: { code: "HIERARCHY_NODE_NOT_FOUND" } });
  }
  const node = await store.getNode(nodeId);
  if (!node) {
    return json(404, { error: { code: "HIERARCHY_NODE_NOT_FOUND" } });
  }
  const ancestors = await store.getAncestors(node.path, node.nodeId);
  return json(200, { node: nodeView(node), ancestors: ancestors.map(nodeView) });
}
