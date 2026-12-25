import { randomUUID, createHash } from "node:crypto";
import { Readable } from "node:stream";
import { HttpException } from "@nestjs/common";
import type { Request } from "express";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import { reserveAppend } from "./nfs-append-intent";
import {
  uploadView,
  uploadBody,
  reservationInput,
} from "./nfs-append-upload-api";
import type { AppendOperation } from "./nfs-append-operations";
const p = parseNfsAppendProfile({
  version: 3,
  kind: "nfs4-appendonly",
  key: "nas",
  server: "10.77.0.1",
  exportPath: "/",
  filesystemRoot: "/",
  minor: 2,
  security: "sys",
  rootHandleSha256: "1".repeat(64),
  markerHandleSha256: "2".repeat(64),
  markerSha256: "3".repeat(64),
  stagingHandleSha256: "4".repeat(64),
  uploadDirectory: "inbox",
  uploadHandleSha256: "5".repeat(64),
});
const r = reserveAppend(p, {
  operationId: randomUUID(),
  ownerId: "21",
  finalName: "report.txt",
  size: "3",
  sha256: createHash("sha256").update("abc").digest("hex"),
});
function row(patch: Partial<AppendOperation> = {}): AppendOperation {
  return {
    reservation: r,
    phase: "reserved",
    prepared: null,
    intent: null,
    admission: null,
    claim: null,
    revision: "0",
    stageAllowed: true,
    linkAllowed: false,
    holdReason: null,
    recovery: null,
    conflictFinalHandleSha256: null,
    conflictDiscardApproved: false,
    ...patch,
  };
}
function req(
  bytes: Buffer,
  headers: Record<string, string>,
  complete = true,
): Request {
  return Object.assign(Readable.from([bytes]), {
    get: (name: string) => headers[name],
    complete,
    aborted: false,
  }) as unknown as Request;
}
describe("owner-only NFS append API boundary", () => {
  it("returns only an owner's display/status fields, never stage path, source, admission, FH, hash or claim", () => {
    const v = uploadView(row());
    expect(v).toEqual({
      operationId: r.operationId,
      name: r.finalName,
      size: "3",
      revision: "0",
      state: "ready",
    });
    expect(JSON.stringify(v)).not.toContain(r.sha256);
    expect(JSON.stringify(v)).not.toContain(p.identity);
  });
  it("keeps uncertain/live/partial/conflict distinct, never signals ready from a live claim", () => {
    const claim = {
      ...r,
      claimId: randomUUID(),
      generationId: randomUUID(),
      action: "stage",
      revision: "1",
      intentDigest: null,
    } as const;
    expect(uploadView(row({ claim, stageAllowed: false })).state).toBe(
      "waiting",
    );
    expect(
      uploadView(row({ stageAllowed: false, holdReason: "uncertain" })).state,
    ).toBe("inspect");
    expect(
      uploadView(row({ stageAllowed: false, holdReason: "partial-stage" }))
        .state,
    ).toBe("partial");
    expect(
      uploadView(row({ phase: "prepared", stageAllowed: false })).state,
    ).toBe("prepared");
    expect(
      uploadView(
        row({
          phase: "publishing",
          recovery: "retry-exact-intent",
          stageAllowed: false,
        }),
      ).state,
    ).toBe("retry-publish");
    expect(
      uploadView(row({ phase: "publishing", stageAllowed: false })).state,
    ).toBe("reconcile");
    expect(
      uploadView(
        row({
          phase: "publishing",
          holdReason: "conflict",
          stageAllowed: false,
        }),
      ).state,
    ).toBe("conflict");
    expect(uploadView(row({ phase: "done", stageAllowed: false })).state).toBe(
      "done",
    );
  });
  it("distinguishes cancelled tombstone from any writable state and uncertain publish", () => {
    expect(
      uploadView(row({ phase: "cancelled", stageAllowed: false })).state,
    ).toBe("cancelled");
    expect(
      uploadView(
        row({
          phase: "publishing",
          stageAllowed: false,
          holdReason: "uncertain",
        }),
      ).state,
    ).toBe("verify-publish");
  });
  it("conflict disposition requires positive proof and explicit approval; after approved loss never returns generic retry/LINK", () => {
    const positive = {
      phase: "publishing" as const,
      stageAllowed: false,
      holdReason: "conflict" as const,
      recovery: "conflict-keep-stage" as const,
      conflictFinalHandleSha256: "7".repeat(64),
    };
    expect(uploadView(row(positive)).state).toBe("discard-conflict");
    const approved = {
      ...positive,
      conflictDiscardApproved: true,
      holdReason: "uncertain" as const,
      recovery: null,
    };
    expect(uploadView(row(approved)).state).toBe("discard-conflict");
    const claim = {
      ...r,
      claimId: randomUUID(),
      generationId: randomUUID(),
      action: "discard-conflict" as const,
      revision: "1",
      intentDigest: "8".repeat(64),
    };
    expect(uploadView(row({ ...approved, claim })).state).toBe(
      "discard-waiting",
    );
    expect(
      uploadView(row({ ...approved, phase: "cancelled", holdReason: null }))
        .state,
    ).toBe("cancelled-conflict");
  });
  it("rejects forged fields, noncanonical UUID or over-limit size before reserve", () => {
    const x = {
      operationId: r.operationId,
      finalName: r.finalName,
      size: r.size,
      sha256: r.sha256,
    };
    expect(reservationInput(p, "21", x)).toEqual(x);
    for (const input of [
      { ...x, ownerId: "4" },
      { ...x, finalName: "../file" },
      { ...x, size: String(1024 ** 3 + 1) },
      { ...x, operationId: "other" },
    ])
      expect(() => reservationInput(p, "21", input)).toThrow(HttpException);
  });
  it("only exact unencoded original body and complete declared length reach the child", async () => {
    const headers = {
      "content-type": "application/octet-stream",
      "content-length": "3",
    };
    const valid = uploadBody(req(Buffer.from("abc"), headers), r.size);
    let all = "";
    for await (const part of valid) all += part.toString();
    expect(all).toBe("abc");
    for (const h of [
      { ...headers, "content-length": "4" },
      { ...headers, "transfer-encoding": "chunked" },
      { ...headers, "content-encoding": "gzip" },
      { ...headers, "content-type": "application/json" },
    ])
      expect(() => uploadBody(req(Buffer.from("abc"), h), r.size)).toThrow(
        HttpException,
      );
    const broken = uploadBody(req(Buffer.from("ab"), headers, false), r.size);
    await expect(async () => {
      for await (const part of broken) void part;
    }).rejects.toThrow();
  });
});
