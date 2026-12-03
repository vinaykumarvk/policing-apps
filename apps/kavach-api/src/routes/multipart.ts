// Strict multipart reader for the document and image uploads (@fastify/multipart, existing repo package). Exactly one
// file part with the expected name; only the listed text fields; any other part, a second file, a truncated field or
// an exceeded parts/fields/files limit → MultipartError (→ 400 VALIDATION_ERROR). File bytes are read into memory up
// to `limits.fileSize`; a larger file is reported as truncated (never written anywhere).
import type { FastifyInstance, FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";

export class MultipartError extends Error {
  constructor(message: string, readonly field: string) {
    super(message);
    this.name = "MultipartError";
  }
}

export interface MultipartLimits { fileSize: number; files: number; fields: number; fieldSize: number; parts: number }
export interface MultipartFile { bytes: Buffer; truncated: boolean; mimetype: string; filename: string }

/** Registers the multipart parser in an encapsulated route scope (throwFileSizeLimit false: truncation is reported). */
export async function registerMultipart(scope: FastifyInstance, limits: MultipartLimits): Promise<void> {
  await scope.register(multipart, { limits, throwFileSizeLimit: false });
}

export async function readMultipart<F extends string>(
  request: FastifyRequest, opts: { fileField: string; fields: readonly F[]; limits: MultipartLimits },
): Promise<{ file: MultipartFile | null; fields: Partial<Record<F, string>> }> {
  if (!request.isMultipart()) throw new MultipartError("multipart/form-data is required", opts.fileField);
  const fields: Partial<Record<F, string>> = {};
  let file: MultipartFile | null = null;
  try {
    for await (const part of request.parts({ limits: opts.limits })) {
      if (part.type === "file") {
        if (part.fieldname !== opts.fileField) {
          part.file.resume();
          throw new MultipartError(`unexpected file part ${part.fieldname.slice(0, 40)}`, part.fieldname.slice(0, 40));
        }
        if (file) {
          part.file.resume();
          throw new MultipartError("exactly one file is allowed", opts.fileField);
        }
        const bytes = await part.toBuffer();
        file = { bytes, truncated: part.file.truncated === true, mimetype: part.mimetype ?? "", filename: part.filename ?? "" };
      } else {
        const name = part.fieldname as F;
        if (!opts.fields.includes(name)) throw new MultipartError(`unexpected field ${String(part.fieldname).slice(0, 40)}`, String(part.fieldname).slice(0, 40));
        if (part.valueTruncated || part.fieldnameTruncated) throw new MultipartError(`${name} is too long`, name);
        if (fields[name] !== undefined) throw new MultipartError(`${name} given twice`, name);
        fields[name] = typeof part.value === "string" ? part.value : String(part.value ?? "");
      }
    }
  } catch (err) {
    if (err instanceof MultipartError) throw err;
    const code = (err as { code?: string }).code ?? "";
    if (/FST_(FILES|FIELDS|PARTS)_LIMIT/.test(code)) throw new MultipartError("too many parts in the upload", opts.fileField);
    if (/FST_(INVALID_MULTIPART|PROTO_VIOLATION|MULTIPART)/.test(code) || /Unexpected end of form|Malformed|terminated early/i.test((err as Error).message ?? "")) {
      throw new MultipartError("malformed multipart body", opts.fileField);
    }
    throw err;
  }
  return { file, fields };
}
