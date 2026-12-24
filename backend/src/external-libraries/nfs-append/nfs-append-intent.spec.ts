import { createHash } from "node:crypto";
import { parseNfsAppendProfile } from "./nfs-append-profile";
import {
  reserveAppend,
  prepareAppend,
  createAppendPublishIntent,
  parseAppendPublishIntent,
  decideAppendRecovery,
  type AppendFileEvidence,
} from "./nfs-append-intent";

const profile = parseNfsAppendProfile({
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
  uploadDirectory: "Входящие",
  uploadHandleSha256: "5".repeat(64),
});
const digest = createHash("sha256").update("abc").digest("hex");
const request = {
  operationId: "00b571a9-db2d-42ea-b962-8b7b4abcf187",
  ownerId: "17",
  finalName: "Отчёт.txt",
  sha256: digest,
  size: "3",
};
const fh = "6".repeat(64);
const observed = (
  handleSha256 = fh,
  nlink = 1,
  sha256 = digest,
  size = "3",
): AppendFileEvidence => ({ kind: "file", handleSha256, nlink, sha256, size });
const absent = { kind: "absent" } as const;
const unavailable = { kind: "unavailable" } as const;
const reservation = () => reserveAppend(profile, request);
const prepared = () => prepareAppend(profile, reservation(), observed());
const intent = () =>
  createAppendPublishIntent(profile, prepared(), {
    authorizationId: "bab362c8-1959-448e-8b75-1c742c3647b2",
    accessRevision: "17",
  });
describe("append publication intent, yet no filesystem or database side effects", () => {
  it("binds immutable operation, stage name, authority, content, and admission; rejects tampering on deserialize", () => {
    const r = reservation();
    expect(r.stageName).toBe("hc-" + request.operationId.replace(/-/g, ""));
    expect(Object.isFrozen(r)).toBe(true);
    const i = intent();
    expect(Object.isFrozen(i)).toBe(true);
    expect(
      parseAppendPublishIntent(profile, JSON.parse(JSON.stringify(i))),
    ).toEqual(i);
    const tampered = JSON.parse(JSON.stringify(i));
    tampered.prepared.reservation.finalName = "other.txt";
    expect(() => parseAppendPublishIntent(profile, tampered)).toThrow();
    const {
      root: _root,
      identity: _identity,
      readRoot: _readRoot,
      ...raw
    } = profile;
    expect(() =>
      parseAppendPublishIntent(
        parseNfsAppendProfile({ ...raw, uploadHandleSha256: "8".repeat(64) }),
        i,
      ),
    ).toThrow();
  });
  it.each([
    { finalName: "../outside" },
    { finalName: ".homecloud-nfs-staging" },
    { finalName: ".homecloud-nfs-source" },
    { operationId: "not-a-uuid" },
    { size: "-1" },
    { size: "0003" },
    { sha256: "bogus" },
    { ownerId: "false" },
    { ownerId: "0" },
    { ownerId: "017" },
    { ownerId: "2147483648" },
    { ownerId: 17 },
    { ownerId: "171ab0b9-6278-4a02-ac40-0a690f26cd08" },
  ])("rejects malformed or reserved input %j", (patch) => {
    expect(() => reserveAppend(profile, { ...request, ...patch })).toThrow();
  });
  it("cannot prepare on wrong bytes, unknown stage, alias FH, or multiple links", () => {
    for (const evidence of [
      absent,
      unavailable,
      observed(fh, 2),
      observed("1".repeat(64)),
      observed(fh, 1, "7".repeat(64)),
      observed(fh, 1, digest, "4"),
    ])
      expect(() => prepareAppend(profile, reservation(), evidence)).toThrow();
  });
  it("classifies verified foreign FH without requiring unrelated content hashing", () => {
    const i = intent();
    const evidence = {
      intentDigest: i.intentDigest,
      sourceIdentity: profile.identity,
      mountId: "42",
      stage: observed(),
      final: { kind: "foreign", handleSha256: "8".repeat(64) },
    };
    expect(decideAppendRecovery(profile, i, "42", evidence)).toBe(
      "conflict-keep-stage",
    );
    expect(
      decideAppendRecovery(profile, i, "42", {
        ...evidence,
        final: { kind: "foreign", handleSha256: fh },
      }),
    ).toBe("uncertain");
  });
  it.each([
    [observed(), absent, "retry-exact-intent"],
    [observed(fh, 2), observed(fh, 2), "clean-own-stage"],
    [absent, observed(), "verify-final"],
    [observed(), observed("8".repeat(64)), "conflict-keep-stage"],
    [absent, absent, "uncertain"],
    [observed(), unavailable, "uncertain"],
    [unavailable, observed(), "uncertain"],
    [observed(), observed(), "uncertain"],
    [observed(fh, 2), observed(fh, 2, "8".repeat(64)), "uncertain"],
    [observed(fh, 3), observed(fh, 3), "uncertain"],
    [absent, observed("8".repeat(64)), "uncertain"],
    [observed("8".repeat(64)), observed(), "uncertain"],
  ] as const)(
    "classifies only verified exact positive evidence %j %j => %s",
    (stage, final, expected) => {
      const i = intent();
      const evidence = {
        intentDigest: i.intentDigest,
        sourceIdentity: profile.identity,
        mountId: "42",
        stage,
        final,
      };
      expect(decideAppendRecovery(profile, i, "42", evidence)).toBe(expected);
      expect(decideAppendRecovery(profile, i, "43", evidence)).toBe(
        "uncertain",
      );
      expect(
        decideAppendRecovery(profile, i, "42", {
          ...evidence,
          intentDigest: "0".repeat(64),
        }),
      ).toBe("uncertain");
    },
  );
});
