import type { ActionHandler, ActionContext } from "@puda/workflow-engine";
import { logInfo } from "@puda/api-core";

export class DopamsAssignTaskHandler implements ActionHandler {
  readonly actionKey = "ASSIGN_TASK";

  async execute(ctx: ActionContext): Promise<void> {
    logInfo("ASSIGN_TASK action executed", {
      entityId: ctx.entityRef.entityId,
      toState: ctx.toStateId,
    });
  }
}

export class DopamsNotifyHandler implements ActionHandler {
  readonly actionKey = "NOTIFY";

  async execute(ctx: ActionContext): Promise<void> {
    logInfo("NOTIFY action executed", {
      entityId: ctx.entityRef.entityId,
      toState: ctx.toStateId,
    });
  }
}
