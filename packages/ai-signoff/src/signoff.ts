/**
 * signOffAndApply — the ONLY write path into ai_signoff (LLD FR-012 §4.4, D-2..D-8; SU-AI-SIGNOFF v6; Gate C F-002).
 *
 * One transaction per sign-off: set_config(app.user_id) → resolve the output FOR UPDATE (or lazily raise it for a
 * legacy subject) → registry lookup BEFORE any insert → app pre-checks in the trigger order (D-4: pending → not expired
 * → not self → signer posting → rank → MODIFY rules) → INSERT ai_signoff (the triggers re-check every rule and set the
 * output status) → legacy apply(ctx.outputId) → COMMIT. Any error rolls everything back. The database stays
 * authoritative: a race is caught by trg_ai_signoff_validate or the UNIQUE ai_signoff_output_id_key.
 *
 * The signer's identity, rank, designation and node come ONLY from the verified principal (session launch claims or
 * delegation-token claims) — never from a request body (AMB-17, SR-SIGNER). signed_at is the database now().
 */
import type { PoolClient } from "pg";
import { signerFromClaims, type EligibilityError } from "./eligibility";
import { SignoffError, signoffError, toSignoffError } from "./errors";
import { lookupHandler } from "./registry";
import type {
  AiOutput,
  Decision,
  LegacyStateHandler,
  LegacyStateRegistry,
  OutputStatus,
  SignOffArgs,
  SignOffOptions,
  SignOffResult,
  Signoff,
  SignerPosting,
  VerifiedPrincipal,
} from "./types";
import { isUuid, rowToOutput } from "./query";

const DECISIONS: readonly Decision[] = ["CONCUR", "MODIFY", "REJECT"];
const SUBJECT_REF_RE = /^([a-z_]+):(.+)$/;

/** D-2 / AMB-17: only an authenticated human officer's own request creates a sign-off. */
export function assertHumanPrincipal(principal: VerifiedPrincipal | null | undefined): asserts principal is VerifiedPrincipal {
  const ok =
    !!principal &&
    (principal.source === "session" || principal.source === "delegation") &&
    typeof principal.username === "string" &&
    principal.username.trim() !== "" &&
    !/^\s*(svc_|system:)/i.test(principal.username);
  if (!ok) throw signoffError("FORBIDDEN");
}

const ISO_US = (col: string) => `to_char(${col} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const OUTPUT_FOR_UPDATE = `
SELECT o.output_id, o.app, o.output_type, o.subject_ref, o.node_path::text AS node_path, o.payload, o.explanation, o.sources,
       o.model_ref, o.requested_by, ${ISO_US("o.expires_at")} AS expires_at, ${ISO_US("o.created_at")} AS created_at,
       t.min_rank_level, t.informational,
       CASE WHEN o.status = 'PENDING_REVIEW' AND o.expires_at IS NOT NULL AND o.expires_at <= now() THEN 'EXPIRED' ELSE o.status END AS eff_status,
       o.status AS raw_status,
       NULL::uuid AS signoff_id
  FROM ai_output o JOIN ai_output_type t USING (output_type)`;

type LockedOutput = AiOutput & { rawStatus: OutputStatus };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function locked(r: any): LockedOutput {
  return { ...rowToOutput(r), rawStatus: r.raw_status };
}

async function loadById(client: PoolClient, outputId: string): Promise<LockedOutput | null> {
  const r = await client.query(`${OUTPUT_FOR_UPDATE} WHERE o.output_id = $1::uuid FOR UPDATE OF o`, [outputId]);
  return r.rows[0] ? locked(r.rows[0]) : null;
}

async function loadPendingBySubject(client: PoolClient, subjectRef: string): Promise<LockedOutput | null> {
  const r = await client.query(
    `${OUTPUT_FOR_UPDATE} WHERE o.subject_ref = $1 AND o.status = 'PENDING_REVIEW' ORDER BY o.created_at DESC LIMIT 1 FOR UPDATE OF o`,
    [subjectRef],
  );
  return r.rows[0] ? locked(r.rows[0]) : null;
}

function signerOrThrow(principal: VerifiedPrincipal, nodePath: string): SignerPosting {
  try {
    return signerFromClaims(principal, nodePath) as SignerPosting;
  } catch (e) {
    const code = (e as EligibilityError)?.code;
    if (code === "SIGNER_POSTING_REQUIRED" || code === "AI_SIGNOFF_OUT_OF_SCOPE") throw signoffError(code);
    throw e;
  }
}

/**
 * Registry decision for an output (step 2): kavach outputs and outputs without a subject_ref have no legacy state; a
 * kavach subject table must be registered as 'NO_LEGACY_STATE'; a domain subject table must have a handler. Anything
 * else is a server defect → INTERNAL_ERROR before any insert.
 */
function legacyFor(registry: LegacyStateRegistry, app: string, subjectRef: string | null): { handler: LegacyStateHandler | null; pk: string | null } {
  if (subjectRef === null || subjectRef === undefined) return { handler: null, pk: null };
  const m = SUBJECT_REF_RE.exec(subjectRef);
  const table = m ? m[1] : subjectRef.split(":")[0];
  const pk = m ? m[2] : "";
  const entry = lookupHandler(registry, table);
  if (app === "kavach") {
    if (entry !== "NO_LEGACY_STATE") throw signoffError("INTERNAL_ERROR", "sign-off registry has no kavach entry for the subject table");
    return { handler: null, pk };
  }
  if (!entry || entry === "NO_LEGACY_STATE") throw signoffError("INTERNAL_ERROR", "sign-off registry has no handler for the subject table");
  return { handler: entry, pk };
}

/**
 * Module-private step 9: the INSERT. Never exported from the package (index.ts); single-write-path.test.ts asserts that
 * no other file in apps/** or packages/** contains an INSERT into ai_signoff.
 */
async function signOff(
  client: PoolClient,
  outputId: string,
  username: string,
  signer: SignerPosting,
  decision: Decision,
  basis: string,
  modifiedPayload: object | undefined,
): Promise<Signoff> {
  const r = await client.query(
    `INSERT INTO ai_signoff (output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path,
                             decision, modified_payload, basis)
     VALUES ($1::uuid, $2, $3, $4, $5, $6::ltree, $7, $8::jsonb, $9)
     RETURNING signoff_id, output_id, signer_user_id, signer_rank, signer_rank_level, signer_designation, signer_node_path::text AS signer_node_path,
               decision, modified_payload, basis, ${ISO_US("signed_at")} AS signed_at`,
    [
      outputId,
      username,
      signer.rank,
      signer.rankLevel,
      signer.designation,
      signer.nodePath,
      decision,
      modifiedPayload === undefined ? null : JSON.stringify(modifiedPayload),
      basis,
    ],
  );
  const s = r.rows[0];
  return {
    signoffId: s.signoff_id,
    outputId: s.output_id,
    signerUserId: s.signer_user_id,
    signerRank: s.signer_rank,
    signerRankLevel: Number(s.signer_rank_level),
    signerDesignation: s.signer_designation,
    signerNodePath: s.signer_node_path,
    decision: s.decision,
    modifiedPayload: s.modified_payload ?? null,
    basis: s.basis,
    signedAt: s.signed_at,
  };
}

function isPlainObject(v: unknown): v is object {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export async function signOffAndApply(
  client: PoolClient,
  registry: LegacyStateRegistry,
  args: SignOffArgs,
  options: SignOffOptions = {},
): Promise<SignOffResult> {
  // D-2 — before anything is opened
  assertHumanPrincipal(args.principal);
  const principal = args.principal;
  if (!DECISIONS.includes(args.decision)) throw signoffError("VALIDATION_ERROR", "decision must be CONCUR, MODIFY or REJECT");
  if (typeof args.basis !== "string") throw signoffError("VALIDATION_ERROR", "basis is required");
  if ((args.outputId === undefined) === (args.subjectRef === undefined)) {
    throw signoffError("INTERNAL_ERROR", "exactly one of outputId / subjectRef is required");
  }
  if (args.outputId !== undefined && !isUuid(args.outputId)) throw signoffError("NOT_FOUND");
  if (args.modifiedPayload !== undefined && !isPlainObject(args.modifiedPayload)) {
    throw signoffError("VALIDATION_ERROR", "modifiedPayload must be an object");
  }

  let outputId: string | null = args.outputId ?? null;
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.user_id', $1, true)", [principal.username]);

    // 1–3. resolve the target; registry before any insert; lazy raise for an unlinked legacy subject
    let output: LockedOutput | null;
    let legacy: { handler: LegacyStateHandler | null; pk: string | null };
    if (args.outputId !== undefined) {
      output = await loadById(client, args.outputId);
      if (!output) throw signoffError("NOT_FOUND");
      legacy = legacyFor(registry, output.app, output.subjectRef);
    } else {
      const subjectRef = args.subjectRef as string;
      const peek = SUBJECT_REF_RE.exec(subjectRef);
      if (!peek) throw signoffError("NOT_FOUND");
      // the domain app's subject table must have a handler before anything is read or raised
      const entry = lookupHandler(registry, peek[1]);
      if (!entry || entry === "NO_LEGACY_STATE") throw signoffError("INTERNAL_ERROR", "sign-off registry has no handler for the subject table");
      output = await loadPendingBySubject(client, subjectRef);
      if (!output) {
        if (!entry.lazyRaise) throw signoffError("NOT_FOUND");
        const raisedId = await entry.lazyRaise(client, peek[2]);
        output = await loadById(client, raisedId);
        if (!output) throw signoffError("NOT_FOUND");
      }
      legacy = legacyFor(registry, output.app, output.subjectRef ?? subjectRef);
    }
    outputId = output.outputId;

    // 4. status, then expiry (D-6) — in the trigger's order; expiry is judged by the DATABASE clock (eff_status)
    if (output.rawStatus !== "PENDING_REVIEW") throw signoffError("AI_SIGNOFF_NOT_PENDING");
    if (output.status === "EXPIRED") throw signoffError("AI_SIGNOFF_EXPIRED");

    // 5. self (identity, not posting, decides — AMB-13)
    if (principal.username.trim().toLowerCase() === output.requestedBy) throw signoffError("AI_SIGNOFF_SELF");

    // 6–7. signer posting from verified claims; rank
    const signer = signerOrThrow(principal, output.nodePath);
    if (signer.rankLevel < output.minRankLevel) throw signoffError("AI_SIGNOFF_RANK");

    // 8. decision rules (D-5)
    if (args.decision === "MODIFY" && args.modifiedPayload === undefined) throw signoffError("AI_SIGNOFF_MODIFY_PAYLOAD_REQUIRED");
    if (args.decision !== "MODIFY" && args.modifiedPayload !== undefined) {
      throw signoffError("VALIDATION_ERROR", "modifiedPayload only with MODIFY");
    }
    if (args.decision === "MODIFY") {
      if (legacy.handler) {
        if (!legacy.handler.modifyAllowed) throw signoffError("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
      } else {
        const validator = options.modifyValidators?.[output.outputType];
        if (!validator) throw signoffError("AI_SIGNOFF_MODIFY_NOT_ALLOWED");
        await validator(client, output, args.modifiedPayload as object);
      }
    }
    if (legacy.handler?.contentHashCheck && legacy.pk !== null) {
      const same = await legacy.handler.contentHashCheck(client, legacy.pk, output.payload);
      if (!same) throw signoffError("CONFLICT");
    }

    // 9. the insert (triggers re-check and set the status)
    const signoff = await signOff(client, output.outputId, principal.username, signer, args.decision, args.basis, args.modifiedPayload);
    const st = await client.query("SELECT status FROM ai_output WHERE output_id = $1::uuid", [output.outputId]);
    const outputStatus = st.rows[0].status as OutputStatus;

    // 10. legacy apply in the same transaction (companion LLD; P12 registers the handlers)
    let legacyState: object | null = null;
    if (legacy.handler && legacy.pk !== null) {
      legacyState = await legacy.handler.apply(client, legacy.pk, outputStatus as "SIGNED_CONCUR" | "SIGNED_MODIFIED" | "REJECTED", {
        outputId: output.outputId,
        decision: args.decision,
        basis: args.basis,
        ...(args.modifiedPayload !== undefined ? { modifiedPayload: args.modifiedPayload } : {}),
        signer: { ...signer, userId: principal.username },
        ...(args.extra !== undefined ? { extra: args.extra } : {}),
      });
    }

    await client.query("COMMIT");
    return {
      outputId: output.outputId,
      signoffId: signoff.signoffId,
      outputType: output.outputType,
      outputStatus,
      signedAt: signoff.signedAt,
      legacyState,
      signoff,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    const mapped = toSignoffError(err);
    if (mapped.code === "AI_SIGNOFF_EXPIRED" && outputId) {
      // D-6 / T-AO-04: single-row expire after the refused late sign-off (autocommit; zero rows is fine)
      await client
        .query(
          "UPDATE ai_output SET status = 'EXPIRED' WHERE output_id = $1::uuid AND status = 'PENDING_REVIEW' AND expires_at <= now()",
          [outputId],
        )
        .catch(() => undefined);
    }
    if (mapped !== err && !(err instanceof SignoffError)) {
      // keep the original for server logs only (never sent to clients)
      Object.defineProperty(mapped, "cause", { value: err, enumerable: false });
    }
    throw mapped;
  }
}
