import { createHash } from "node:crypto";

export const externalUploadMaxBytes = 1024 * 1024 * 1024;
export interface UploadStage {
  append(chunk: Buffer): Promise<void>;
}

export async function collectExternalUpload(
  body: AsyncIterable<unknown>,
  stage: UploadStage,
  declared: number,
  signal?: AbortSignal,
): Promise<{ bytes: number; sha256: string }> {
  if (
    !Number.isSafeInteger(declared) ||
    declared < 0 ||
    declared > externalUploadMaxBytes
  )
    throw new Error("Unsupported external upload length");
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of body) {
    signal?.throwIfAborted();
    if (!Buffer.isBuffer(chunk) || chunk.length > declared - bytes)
      throw new Error("External upload exceeded declared length");
    await stage.append(chunk);
    bytes += chunk.length;
    hash.update(chunk);
  }
  signal?.throwIfAborted();
  if (declared !== bytes) throw new Error("External upload ended early");
  return { bytes, sha256: hash.digest("hex") };
}
