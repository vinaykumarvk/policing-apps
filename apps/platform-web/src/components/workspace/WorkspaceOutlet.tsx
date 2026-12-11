// Renders the workspace view for the current hash (D-P5-5) once the user's audience access is known. A user without a
// role on the view's audience (token exchange 403) sees no navigation entry and, on a typed-in hash, a no-access note.
import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { WorkspaceAccess } from "../../entity-api";
import { workspaceAudience, type WorkspaceView } from "../../routes";
import { Case360View } from "./Case360View";
import { EntityDetailView } from "./EntityDetailView";
import { EntityReviewView } from "./EntityReviewView";
import { SearchView } from "./SearchView";
import { WorkspaceEmpty, WorkspaceLoading, WorkspacePage } from "./WorkspaceCommon";

export function WorkspaceOutlet({ view, access }: { view: WorkspaceView; access: WorkspaceAccess | null }): JSX.Element {
  const { t } = useTranslation();
  const headingId = useId();
  if (access === null) {
    return (
      <WorkspacePage headingId={headingId} eyebrow={t("workspace.eyebrow")} title={t("workspace.checking_access")}>
        <WorkspaceLoading label={t("workspace.checking_access")} />
      </WorkspacePage>
    );
  }
  if (!access[workspaceAudience(view)]) {
    return (
      <WorkspacePage headingId={headingId} eyebrow={t("workspace.eyebrow")} title={t("workspace.no_access_title")}>
        <WorkspaceEmpty title={t("workspace.no_access_title")} body={t("workspace.no_access_body")} />
      </WorkspacePage>
    );
  }
  switch (view.view) {
    case "search":
      return <SearchView />;
    case "case360":
      return <Case360View caseId={view.caseId} />;
    case "entity-review":
      return <EntityReviewView />;
    case "entity":
      return <EntityDetailView entityId={view.entityId} />;
  }
}
