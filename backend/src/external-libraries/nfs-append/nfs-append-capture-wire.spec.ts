import { once } from "node:events";
import { randomUUID, createHash } from "node:crypto";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import {
  reserveAppend,
  createAppendPublishIntent,
  createAppendConflictDiscard,
} from "./nfs-append-intent";
import {
  parseCaptureJournal,
  captureClaimDigest,
  capturePublicationDigest,
  type CaptureAction,
} from "./nfs-append-capture-journal";
import {
  checkedCaptureRequest,
  parseCaptureEnrollment,
  enrolledCaptureSources,
  captureBudgetMs,
} from "./nfs-append-capture-wire";
import { checkedRequest } from "./nfs-append-writer-wire";
import { writerCaptureConfiguration } from "./nfs-append-writer-entry";
import { captureEnrollmentForSource } from "./nfs-append-capture-wire";
const raw = {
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
} as const;
const profile = parseNfsAppendProfile(raw);
const reservation = reserveAppend(profile, {
  operationId: randomUUID(),
  ownerId: "18",
  finalName: "report.bin",
  size: "3",
  sha256: createHash("sha256").update("abc").digest("hex"),
});
const part = { offset: "0", bytes: 3, sha256: reservation.sha256 };
const capture = parseCaptureJournal(profile, reservation, {
  stageHandleSha256: "6".repeat(64),
  allocated: true,
  cursor: { size: "3", offset: "0", last: null },
  pendingPart: part,
  cancelRequested: false,
});
const enrollment = {
  protocol: "append-resumable-v1" as const,
  sourceIdentity: profile.identity,
  rootHandleSha256: profile.rootHandleSha256,
  markerHandleSha256: profile.markerHandleSha256,
  markerSha256: profile.markerSha256,
  stagingHandleSha256: profile.stagingHandleSha256,
  uploadHandleSha256: profile.uploadHandleSha256,
};
const claim = (action: CaptureAction, c = capture) => ({
  claimId: randomUUID(),
  operationId: reservation.operationId,
  ownerId: reservation.ownerId,
  sourceIdentity: profile.identity,
  generationId: randomUUID(),
  revision: "1",
  action,
  intentDigest: captureClaimDigest(reservation, c, action),
});
it("enrollment is opt-in and binds the exact separately qualified source, not a path or enable flag", () => {
  const sources = new Map([[profile.identity, { raw, source: profile }]]);
  expect(enrolledCaptureSources(undefined, sources).size).toBe(0);
  expect(parseCaptureEnrollment(profile, enrollment)).toEqual(enrollment);
  expect(
    enrolledCaptureSources(JSON.stringify([enrollment]), sources).get(
      profile.identity,
    ),
  ).toEqual(enrollment);
  expect(() =>
    parseCaptureEnrollment(profile, {
      ...enrollment,
      stagingHandleSha256: "0".repeat(64),
    }),
  ).toThrow();
  expect(() =>
    enrolledCaptureSources(JSON.stringify([enrollment, enrollment]), sources),
  ).toThrow();
  expect(() =>
    enrolledCaptureSources(JSON.stringify([enrollment]), new Map()),
  ).toThrow();
});
it("runtime entrypoint selects a trusted fixed capture child only for an explicitly enrolled source", () => {
  const sources = new Map([[profile.identity, { raw, source: profile }]]);
  expect(writerCaptureConfiguration(sources, undefined)).toBeUndefined();
  const configured = writerCaptureConfiguration(
    sources,
    JSON.stringify([enrollment]),
  );
  expect(configured?.sources.get(profile.identity)).toEqual(enrollment);
  expect(configured?.program.file).toBe(process.execPath);
  expect(configured?.program.args).toEqual([
    expect.stringMatching(/nfs-append-capture-child-entry\.js$/),
  ]);
  expect(() =>
    writerCaptureConfiguration(
      sources,
      JSON.stringify([{ ...enrollment, markerSha256: "0".repeat(64) }]),
    ),
  ).toThrow();
  expect(() =>
    writerCaptureConfiguration(
      sources,
      JSON.stringify([enrollment, enrollment]),
    ),
  ).toThrow();
  expect(captureEnrollmentForSource(profile, undefined)).toBeNull();
  expect(captureEnrollmentForSource(profile, "not-json")).toBeNull();
  expect(
    captureEnrollmentForSource(
      profile,
      JSON.stringify([enrollment, enrollment]),
    ),
  ).toBeNull();
  expect(
    captureEnrollmentForSource(
      profile,
      JSON.stringify([{ ...enrollment, sourceIdentity: "foreign" }]),
    ),
  ).toBeNull();
  expect(
    captureEnrollmentForSource(profile, JSON.stringify([enrollment])),
  ).toEqual(enrollment);
});
it("checked capture chunk binds the exact immutable claim, source and pending part, and cannot use legacy wire", () => {
  const result = checkedCaptureRequest(
    profile,
    enrollment,
    claim("capture-chunk"),
    { reservation, capture },
  );
  expect(result.bytes).toBe(3);
  expect(result.capture).toEqual(capture);
  expect(() =>
    checkedRequest(profile, claim("capture-chunk"), reservation),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(profile, undefined, claim("capture-chunk"), {
      reservation,
      capture,
    }),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(
      profile,
      enrollment,
      { ...claim("capture-chunk"), ownerId: "19" },
      { reservation, capture },
    ),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(profile, enrollment, claim("capture-chunk"), {
      reservation,
      capture: { ...capture, pendingPart: { ...part, sha256: "f".repeat(64) } },
    }),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(profile, enrollment, claim("capture-verify"), {
      reservation,
      capture,
    }),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(profile, enrollment, claim("capture-cancel"), {
      reservation,
      capture,
    }),
  ).toThrow();
});
it("non-chunk capture transitions require exact compatible durable state and zero body bytes", () => {
  const empty = parseCaptureJournal(profile, reservation, {
    ...capture,
    stageHandleSha256: null,
    allocated: false,
    pendingPart: null,
  });
  const created = parseCaptureJournal(profile, reservation, {
    ...empty,
    stageHandleSha256: "6".repeat(64),
  });
  expect(
    checkedCaptureRequest(profile, enrollment, claim("capture-create", empty), {
      reservation,
      capture: empty,
    }).bytes,
  ).toBe(0);
  expect(
    checkedCaptureRequest(
      profile,
      enrollment,
      claim("capture-allocate", created),
      { reservation, capture: created },
    ).bytes,
  ).toBe(0);
  expect(() =>
    checkedCaptureRequest(
      profile,
      enrollment,
      claim("capture-create", created),
      { reservation, capture: created },
    ),
  ).toThrow();
  const cancelled = parseCaptureJournal(profile, reservation, {
    ...capture,
    cancelRequested: true,
  });
  expect(
    checkedCaptureRequest(
      profile,
      enrollment,
      claim("capture-cancel", cancelled),
      { reservation, capture: cancelled },
    ).bytes,
  ).toBe(0);
  expect(() =>
    checkedCaptureRequest(
      profile,
      enrollment,
      claim("capture-chunk", cancelled),
      { reservation, capture: cancelled },
    ),
  ).toThrow();
});

it("large publication is domain separated from legacy and requires a complete uncancelled capture", () => {
  const full = parseCaptureJournal(profile, reservation, {
    ...capture,
    pendingPart: null,
    cursor: { size: "3", offset: "3", last: part },
  });
  const intent = createAppendPublishIntent(
    profile,
    {
      reservation,
      stageHandleSha256: full.stageHandleSha256,
    },
    { authorizationId: randomUUID(), accessRevision: "1" },
  );
  const c = {
    ...claim("capture-verify", full),
    action: "link",
    intentDigest: capturePublicationDigest(
      reservation,
      full,
      "link",
      intent.intentDigest,
    ),
  };
  expect(
    checkedCaptureRequest(profile, enrollment, c, {
      reservation,
      capture: full,
      publication: intent,
    }).bytes,
  ).toBe(0);
  expect(() => checkedRequest(profile, c, intent)).toThrow();
  expect(() =>
    checkedCaptureRequest(
      profile,
      enrollment,
      { ...c, intentDigest: intent.intentDigest },
      { reservation, capture: full, publication: intent },
    ),
  ).toThrow();
  expect(() =>
    checkedCaptureRequest(profile, enrollment, c, {
      reservation,
      capture: { ...full, cancelRequested: true },
      publication: intent,
    }),
  ).toThrow();
  const discard = createAppendConflictDiscard(profile, intent, "7".repeat(64));
  const d = {
    ...c,
    action: "discard-conflict",
    intentDigest: capturePublicationDigest(
      reservation,
      full,
      "discard-conflict",
      discard.discardDigest,
    ),
  };
  expect(
    checkedCaptureRequest(profile, enrollment, d, {
      reservation,
      capture: full,
      publication: discard,
    }).bytes,
  ).toBe(0);
  expect(() => checkedRequest(profile, d, discard)).toThrow();
  expect(captureBudgetMs("capture-chunk", "1099511627776")).toBe(220_000);
  expect(captureBudgetMs("capture-verify", "10737418240")).toBeGreaterThan(
    300_000,
  );
  expect(captureBudgetMs("reconcile", "1099511627776")).toBeGreaterThan(
    captureBudgetMs("reconcile", "10737418240"),
  );
});

it("separate socket admission is denied unless enrolled, binds generation and accepts only exact capture bytes", async () => {
  const { createWriterServer } = await import("./nfs-append-writer-server");
  const {
    openWriterChannel,
    openCaptureWriterChannel,
    observeWriterClose,
    isWriterSocketReap,
  } = await import("./nfs-append-writer-client");
  const endpoint = await import("./nfs-append-writer-endpoint");
  const { Socket } = await import("node:net");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { Readable } = await import("node:stream");
  const dir = mkdtempSync("/tmp/hc-capture-wire-");
  const socket = join(dir, "writer.sock");
  const sources = new Map([[profile.identity, { raw, source: profile }]]);
  const raw2 = {
    ...raw,
    key: "nas-two" as const,
    server: "10.77.0.2" as const,
  };
  const p2 = parseNfsAppendProfile(raw2);
  const enrolledSources2 = new Map<
    string,
    import("./nfs-append-writer-wire").EnrolledWriter
  >(sources);
  enrolledSources2.set(p2.identity, { raw: raw2, source: p2 });
  const program = {
    file: process.execPath,
    args: [
      "-e",
      `const fs=require('fs');const b=fs.readFileSync(0);const n=b.readUInt32BE();const req=JSON.parse(b.subarray(4,4+n));if(req.v!==2||req.enrollment.protocol!=='append-resumable-v1'||b.subarray(4+n).toString()!=='abc')process.exit(2);process.stdout.write('capture-child-ok');`,
    ],
  };
  const caps = enrolledCaptureSources(
    JSON.stringify([enrollment]),
    enrolledSources2,
  );
  const server = createWriterServer(
    enrolledSources2,
    program,
    { handshakeMs: 2000, totalMs: 3000, idleMs: 500 },
    { sources: caps, program },
  );
  server.listen(socket);
  await once(server, "listening");
  const spy = jest
    .spyOn(endpoint, "connectWriterEndpoint")
    .mockImplementation(async () =>
      new Socket({ allowHalfOpen: true }).connect(socket),
    );
  try {
    const admission = {
      operationId: reservation.operationId,
      ownerId: reservation.ownerId,
      sourceIdentity: profile.identity,
      action: "capture-chunk" as const,
    };
    await expect(openWriterChannel(profile, admission)).rejects.toThrow();
    await expect(
      openCaptureWriterChannel(
        p2,
        { ...enrollment, sourceIdentity: p2.identity },
        { ...admission, sourceIdentity: p2.identity },
      ),
    ).rejects.toThrow();
    const channel = await openCaptureWriterChannel(
      profile,
      enrollment,
      admission,
    );
    const c = { ...claim("capture-chunk"), generationId: channel.generationId };
    const result = await channel.dispatch(
      c,
      { reservation, capture },
      Readable.from([Buffer.from("abc")]),
    );
    expect(isWriterSocketReap(result)).toBe(true);
    expect(result.stdout).toBe("capture-child-ok");
    expect((await observeWriterClose(c)).failure).toBe("io");
  } finally {
    spy.mockRestore();
    server.close();
    await once(server, "close");
    rmSync(dir, { recursive: true, force: true });
  }
});
