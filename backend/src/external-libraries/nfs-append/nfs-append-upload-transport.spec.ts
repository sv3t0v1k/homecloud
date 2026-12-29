import type { Request } from "express";
import { BadRequestException } from "@nestjs/common";
import {
  appendOwnerTransport,
  runAppendHttp,
  APPEND_HTTP_RESPONSE_MS,
} from "./nfs-append-upload-transport";
import { HANDSHAKE_MS, WRITER_TOTAL_MS } from "./nfs-append-writer-wire";

const operation = "26605e17-15b7-4257-9e42-165dbd4a9fb3";
const head = [
  "X-HomeCloud-NFS-Append-Action",
  "stage",
  "X-HomeCloud-NFS-Append-Operation",
  operation,
  "X-HomeCloud-NFS-Append-Revision",
  "2",
];
function request(
  rawHeaders: string[],
  body?: unknown,
  query: Record<string, unknown> = {},
) {
  const headers: Record<string, string> = {};
  for (let i = 0; i < rawHeaders.length; i += 2)
    headers[rawHeaders[i].toLowerCase()] = rawHeaders[i + 1];
  return {
    rawHeaders,
    headers,
    get: (name: string) => headers[name.toLowerCase()],
    body,
    query,
  } as unknown as Request;
}
function stage(extra: string[] = [], override = head) {
  return request([
    ...override,
    "Content-Type",
    "application/octet-stream",
    "Content-Length",
    "3",
    ...extra,
  ]);
}
function metadata(action: string, body: unknown, extra: string[] = []) {
  return request(
    [
      head[0],
      action,
      ...head.slice(2),
      "Content-Type",
      "application/json",
      "Content-Length",
      "24",
      ...extra,
    ],
    body,
  );
}

describe("pinned owner upload v3 transport", () => {
  it("keeps legacy owner upload untouched when every NFS discriminator is absent", () => {
    expect(
      appendOwnerTransport(
        request(["X-Upload-Request", operation, "X-Upload-Name", "legacy.bin"]),
      ),
    ).toBeNull();
  });
  it("admits only strict stage and exact small metadata actions", () => {
    expect(appendOwnerTransport(stage())).toEqual({
      action: "stage",
      operation,
      revision: "2",
    });
    expect(
      appendOwnerTransport(metadata("advance", { revision: "2" })),
    ).toEqual({ action: "advance", operation, revision: "2" });
    expect(appendOwnerTransport(metadata("cancel", { revision: "2" }))).toEqual(
      { action: "cancel", operation, revision: "2", kind: "empty" },
    );
    expect(
      appendOwnerTransport(
        metadata("cancel", { revision: "2", kind: "discard-conflict" }),
      ),
    ).toEqual({
      action: "cancel",
      operation,
      revision: "2",
      kind: "discard-conflict",
    });
  });
  it("refuses partial, mixed, duplicate, foreign actions and metadata before any dispatch", () => {
    const invalid = [
      stage([], head.slice(0, 4)),
      stage(["X-Upload-Request", operation]),
      stage(["X-Upload-Name", "old.bin"]),
      stage([head[2], operation]),
      stage([], [head[0], "publish-anything", ...head.slice(2)]),
      stage([], [...head.slice(0, 3), "other", ...head.slice(4)]),
      stage([], [...head.slice(0, 5), "02"]),
      request(
        [...head, "Content-Type", "application/octet-stream"],
        undefined,
        { revision: "2" },
      ),
      metadata("advance", { revision: "3" }),
      metadata("advance", { revision: "2", kind: "discard-conflict" }),
      metadata("cancel", { revision: "2", kind: "bad" }),
      metadata("cancel", { revision: "2" }, ["Content-Encoding", "gzip"]),
      metadata("cancel", { revision: "2" }, ["Transfer-Encoding", "chunked"]),
      request(
        [
          head[0],
          "advance",
          ...head.slice(2),
          "Content-Type",
          "application/json",
          "Content-Length",
          "16385",
        ],
        { revision: "2" },
      ),
    ];
    for (const req of invalid)
      expect(() => appendOwnerTransport(req)).toThrow(BadRequestException);
  });
  it("accepts only exact capture parts and refuses mixed or ambiguous headers", () => {
    const protocol = ["X-HomeCloud-NFS-Append-Protocol", "append-resumable-v1"];
    const part = [
      "X-HomeCloud-NFS-Append-Offset",
      "0",
      "X-HomeCloud-NFS-Append-Part-SHA256",
      "a".repeat(64),
    ];
    const capture = [head[0], "capture-chunk", ...head.slice(2)];
    expect(
      appendOwnerTransport(stage([...protocol, ...part], capture)),
    ).toEqual({
      action: "capture-chunk",
      operation,
      revision: "2",
      part: { offset: "0", bytes: 3, sha256: "a".repeat(64) },
    });
    expect(
      appendOwnerTransport(
        metadata("capture-advance", { revision: "2" }, protocol),
      ),
    ).toEqual({ action: "capture-advance", operation, revision: "2" });
    expect(
      appendOwnerTransport(
        metadata("capture-cancel", { revision: "2" }, protocol),
      ),
    ).toEqual({
      action: "capture-cancel",
      operation,
      revision: "2",
      kind: "empty",
    });
    for (const req of [
      stage(part, capture),
      stage(protocol, capture),
      stage([...protocol, ...part], head),
      metadata("advance", { revision: "2" }, protocol),
      metadata("capture-advance", { revision: "2" }, [...protocol, ...part]),
      stage([...protocol, ...part, part[0], "0"], capture),
      stage([...protocol, part[0], "1", ...part.slice(2)], capture),
      request([
        ...capture,
        ...protocol,
        ...part,
        "Content-Type",
        "application/octet-stream",
        "Content-Length",
        "8388609",
      ]),
      request(protocol),
    ])
      expect(() => appendOwnerTransport(req)).toThrow(BadRequestException);
  });
  it("bounds only HTTP response, never redispatches or pretends to reap the operation", async () => {
    expect(WRITER_TOTAL_MS + 2 * HANDSHAKE_MS).toBeLessThan(
      APPEND_HTTP_RESPONSE_MS,
    );
    expect(APPEND_HTTP_RESPONSE_MS).toBeLessThan(245_000);
    jest.useFakeTimers();
    try {
      let finish!: (value: string) => void;
      const completed = jest.fn();
      const original = new Promise<string>((resolve) => {
        finish = resolve;
      }).then((value) => {
        completed(value);
        return value;
      });
      const start = jest.fn(() => original);
      const pending = runAppendHttp(start, 10);
      const rejected = pending.catch((e) => e);
      await jest.advanceTimersByTimeAsync(10);
      expect(await rejected).toMatchObject({ status: 503 });
      expect(start).toHaveBeenCalledTimes(1);
      expect(completed).not.toHaveBeenCalled();
      finish("actual-completion");
      await original;
      expect(completed).toHaveBeenCalledWith("actual-completion");
      expect(start).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
