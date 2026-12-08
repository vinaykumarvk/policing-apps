// GET /api/v1/kavach/config — kavachGetConfig (LLD FR-006 §5.3; AUTH-KAV-CFG-001 SR-NONE; UX Q-004). Lets the image
// screen show the external-API notice naming the model BEFORE any upload and pre-check the restricted policy.
// No secrets: the policy, the vision model id, the size/type limits and the platform launch URL only.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { sendApiError, type LlmProvider } from "@puda/api-core";
import { PLATFORM_ADMIN_ROLE, principalFromSession } from "../auth/principal";
import type { ImagePolicy } from "../images/policy";
import { MAX_IMAGE_BYTES } from "../images/sniff";
import { QUERY_ROLES } from "../query/kavach-nl-deps";

const HUMAN_ROLES = [...QUERY_ROLES, PLATFORM_ADMIN_ROLE];
/** The platform shell used when PLATFORM_LOGIN_URL is unset (local stack). */
export const DEFAULT_PLATFORM_LOGIN_URL = "http://localhost:8088/";

export async function visionModelName(llm: LlmProvider, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (env.LLM_VISION_MODEL) return env.LLM_VISION_MODEL;
  try {
    const a = await llm.getActiveProvider();
    return a.available && a.model ? a.model : "unconfigured";
  } catch {
    return "unconfigured";
  }
}

export async function registerConfigRoutes(app: FastifyInstance, deps: { llm: LlmProvider; policy: ImagePolicy; env?: NodeJS.ProcessEnv }): Promise<void> {
  app.get("/api/v1/kavach/config", async (request: FastifyRequest, reply: FastifyReply) => {
    const p = principalFromSession(request.authUser);
    if (!p) return sendApiError(reply, 401, "AUTHENTICATION_REQUIRED", "Authentication required", { requestId: String(request.id) });
    if (!p.roles.some((r) => HUMAN_ROLES.includes(r))) return sendApiError(reply, 403, "FORBIDDEN", "Your role cannot use KAVACH", { requestId: String(request.id) });
    reply.header("Cache-Control", "private, max-age=300");
    return {
      imagePolicy: deps.policy,
      visionModel: await visionModelName(deps.llm, deps.env),
      visionRoute: "VISION_ANALYSIS",
      maxImageBytes: MAX_IMAGE_BYTES,
      acceptedMimeTypes: ["image/jpeg", "image/png", "image/webp"],
      uploadsAllowed: deps.policy === "testing",
      // LLD FR-008 A-5 (contract KavachClientConfig.platformLaunchUrl): silent re-launch / Return to the platform
      platformLaunchUrl: (deps.env ?? process.env).PLATFORM_LOGIN_URL || DEFAULT_PLATFORM_LOGIN_URL,
    };
  });
}
