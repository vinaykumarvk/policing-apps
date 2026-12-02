// AP posting roles (LLD FR-008 §5.1). The data lives in packages/authz (shared with kavach-api and the domain apps);
// platform-api re-exports it here.
export {
  AP_POSTING_ROLES,
  HIERARCHY_LEVELS,
  POSTING_ROLE_IDS,
  isHierarchyLevel,
  isPostingRole,
  roleAllowedAtLevel,
  type HierarchyLevel,
  type PostingRole,
  type PostingRoleDef,
} from "../../../../packages/authz/src";

import { AP_POSTING_ROLES, POSTING_ROLE_IDS } from "../../../../packages/authz/src";

/** `posting_roles` of GET /api/v1/platform/admin/users/role-templates (API-PLAT-012, AT-FR008-03). */
export function postingRolesView(): Array<{
  id: string;
  role: string;
  node_levels: string[];
  rank_level: number | null;
  rank_code: string | null;
  label_en: string;
  label_te: string;
}> {
  return POSTING_ROLE_IDS.map((id) => {
    const def = AP_POSTING_ROLES[id];
    return {
      id,
      role: id,
      node_levels: def.nodeLevels === "any" ? ["any"] : [...def.nodeLevels],
      rank_level: def.rankLevel,
      rank_code: def.rankCode,
      label_en: def.labelEn,
      label_te: def.labelTe,
    };
  });
}
