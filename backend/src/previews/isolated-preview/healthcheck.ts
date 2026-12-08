import { createConnection } from "node:net";
import {
  HEALTH_DEADLINE_MS, PREVIEW_SOCKET, previewHeader,
} from "./contract";

// Активная проверка того же listener без декодирования.
export function checkPreviewHealth(): Promise<void> {
  return new Promise((resolve, reject) => {
    const expected = previewHeader("HCA1", 0);
    const socket = createConnection(PREVIEW_SOCKET);
    let response = Buffer.alloc(0);
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (ok) resolve();
      else reject(new Error("Preview worker unavailable"));
    };

    const timer = setTimeout(
      () => finish(false), HEALTH_DEADLINE_MS,
    );

    socket.on("error", () => finish(false));
    socket.on("close", () => finish(false));
    socket.on("connect", () => {
      socket.end(previewHeader("HCH1", 0));
    });

    socket.on("data", (chunk: Buffer) => {
      if (response.length + chunk.length > expected.length) {
        return finish(false);
      }
      response = Buffer.concat([response, chunk]);
      if (!response.equals(expected.subarray(0, response.length))) {
        finish(false);
      }
    });

    socket.on("end", () => finish(response.equals(expected)));
  });
}

if (require.main === module) {
  void checkPreviewHealth().then(
    () => { process.exitCode = 0; },
    () => { process.exitCode = 1; },
  );
}
