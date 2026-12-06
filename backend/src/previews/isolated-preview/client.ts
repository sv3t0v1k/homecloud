import { createConnection } from "node:net";
import {
  assertPreviewPng, DEADLINE_MS, INPUT_LIMIT, OUTPUT_LIMIT,
  PREVIEW_SOCKET, previewHeader, exactBytes,
} from "./contract";

// Нет fallback на локальный декодер при отказе изоляции.
export async function renderIsolatedPreview(data: Buffer, signal?: AbortSignal): Promise<Buffer> {
  if (signal?.aborted || data.length < 1 || data.length > INPUT_LIMIT) {
    throw new Error("Preview unavailable");
  }
  return new Promise<Buffer>((resolve, reject) => {
    const socket = createConnection(PREVIEW_SOCKET);
    let response = Buffer.alloc(0);
    let settled = false;
    const fail = () => finish();
    const timer = setTimeout(fail, DEADLINE_MS);
    const finish = (output?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fail);
      socket.destroy();
      if (output) resolve(output);
      else reject(new Error("Preview unavailable"));
    };
    socket.on("error", fail);
    socket.on("connect", () => {
      socket.end(Buffer.concat([previewHeader("HCP1", data.length), data]));
    });
    socket.on("data", (chunk: Buffer) => {
      if (response.length + chunk.length > OUTPUT_LIMIT + 8) return fail();
      response = Buffer.concat([response, chunk]);
      if (response.length >= 8 && (
        !exactBytes(response, 0, "HCR1") ||
        response.readUInt32BE(4) < 1 || response.readUInt32BE(4) > OUTPUT_LIMIT ||
        response.length > response.readUInt32BE(4) + 8
      )) fail();
    });
    socket.on("end", () => {
      try {
        if (response.length < 8 || response.length !== response.readUInt32BE(4) + 8) return fail();
        const output = response.subarray(8);
        assertPreviewPng(output);
        finish(output);
      } catch { fail(); }
    });
    socket.on("close", () => { if (!settled) fail(); });
    signal?.addEventListener("abort", fail, { once: true });
    if (signal?.aborted) fail();
  });
}
