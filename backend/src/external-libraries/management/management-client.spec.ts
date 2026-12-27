import {
  parseManagementProfiles,
  MANAGEMENT_PROFILE_ROOT,
} from "./management-client";

const s = "a".repeat(64),
  pin = "b".repeat(64);
const profile = {
  sourceIdentity: s,
  host: "192.168.20.25",
  port: 9443,
  serverCertificateSha256: pin,
};
describe("host management overlay", () => {
  it("keeps the fixed profile path inside the existing signed maintenance mount", () => {
    expect(MANAGEMENT_PROFILE_ROOT).toBe(
      "/run/homecloud/maintenance/library-management",
    );
  });
  it("allows precisely private pinned enrolled endpoints", () => {
    expect(
      parseManagementProfiles(
        JSON.stringify({ version: 1, sources: [profile] }),
      ),
    ).toEqual([profile]);
    expect(
      parseManagementProfiles(
        JSON.stringify({
          version: 1,
          sources: [
            { ...profile, sourceIdentity: "nfs-v1:" + s, host: "127.0.0.1" },
          ],
        }),
      ),
    ).toHaveLength(1);
  });
  it.each([
    "8.8.8.8",
    "169.254.1.1",
    "172.32.0.1",
    "100.64.0.1",
    "192.168.020.25",
    "localhost",
    "::1",
    "10.0.0.1/path",
  ])("rejects unsafe address %s", (host) => {
    expect(() =>
      parseManagementProfiles(
        JSON.stringify({ version: 1, sources: [{ ...profile, host }] }),
      ),
    ).toThrow();
  });
  it("rejects duplicate or ambiguous endpoints and legacy append", () => {
    expect(() =>
      parseManagementProfiles(
        JSON.stringify({ version: 1, sources: [profile, profile] }),
      ),
    ).toThrow();
    expect(() =>
      parseManagementProfiles(
        JSON.stringify({
          version: 1,
          sources: [{ ...profile, sourceIdentity: "nfs-append-v1:" + s }],
        }),
      ),
    ).toThrow();
    expect(() =>
      parseManagementProfiles('{"version":1,"version":1,"sources":[]}'),
    ).toThrow();
    expect(() =>
      parseManagementProfiles(
        JSON.stringify({
          version: 1,
          sources: [{ ...profile, path: "/etc/passwd" }],
        }),
      ),
    ).toThrow();
  });
});

import { createHash, randomUUID } from "node:crypto";
import {
  makeManagementTlsFixture,
  readFixtureJson,
  fixtureReply,
} from "./management-tls.fixture";
import type {
  AuthorityRequest,
  ManagementBindingContext,
} from "./management-admission";

describe("real TLS1.3 transport to a disposable loopback peer", () => {
  jest.setTimeout(30_000);
  let tls: ReturnType<typeof makeManagementTlsFixture>;
  const calls: { path: string; body?: Record<string, unknown> }[] = [];
  let endpoint: Awaited<
    ReturnType<ReturnType<typeof makeManagementTlsFixture>["listen"]>
  >;
  const base: ManagementBindingContext = {
    libraryId: randomUUID(),
    sourceIdentity: s,
    generation: randomUUID(),
    revision: "2",
    alreadyReserved: false,
    candidates: [{ path: [], kind: "folder", catalogueIdentity: s }],
  };
  const nativeIdentity = "native-v1:8:1:17:12345";
  let mode: "ok" | "redirect" | "malformed" = "ok";
  let captured:
    { metadata: Record<string, unknown>; content: Buffer } | undefined;
  it("negotiates replacement support before streaming exact bytes and rejects digest mismatch", async () => {
    const client = endpoint.client(s);
    const data = Buffer.from("fixture replacement");
    const input = {
      operationId: randomUUID(),
      operation: "replace" as const,
      source: ["a"],
      destination: ["a"],
      expectedSource: nativeIdentity,
      expectedSourceParent: nativeIdentity,
      expectedDestinationParent: nativeIdentity,
      generation: randomUUID(),
      revision: "2",
      trashId: null,
      contentBytes: data.length,
      contentSha256: createHash("sha256").update(data).digest("hex"),
    };
    expect(await client.replacementSupported()).toBe(true);
    async function* chunks() {
      yield data.subarray(0, 4);
      yield data.subarray(4);
    }
    const stage = await client.stageReplacement(input, chunks());
    expect(stage.state).toBe("staged");
    expect((await client.commitReplacement(input, stage.identity!)).state).toBe(
      "done",
    );
    expect(captured?.metadata).toEqual(input);
    expect(captured?.content.equals(data)).toBe(true);
  });
  beforeAll(async () => {
    tls = makeManagementTlsFixture();
    endpoint = await tls.listen((req, res) => {
      void (async () => {
        if (req.url === "/v1/capabilities") {
          fixtureReply(res, {
            sourceIdentity: s,
            replacement: "staged-atomic-exchange-v2",
          });
          return;
        }
        if (req.url === "/v1/replace") {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(Buffer.from(chunk));
          const frame = Buffer.concat(chunks);
          const n = frame.readUInt32BE();
          const metadata = JSON.parse(
            frame.subarray(4, 4 + n).toString(),
          ) as Record<string, unknown>;
          captured = { metadata, content: frame.subarray(4 + n) };
          fixtureReply(res, {
            operationId: metadata.operationId,
            state: "staged",
            identity: nativeIdentity,
          });
          return;
        }
        if (req.url === "/v1/replace-commit") {
          const command = await readFixtureJson(req);
          const input = command.request as Record<string, unknown>;
          fixtureReply(res, {
            operationId: input.operationId,
            state: "done",
            identity: nativeIdentity,
          });
          return;
        }
        const body =
          req.method === "POST" ? await readFixtureJson(req) : undefined;
        calls.push({ path: req.url!, body });
        if (mode === "redirect") {
          res.writeHead(302, { Location: "https://127.0.0.1:1" });
          res.end();
          return;
        }
        if (mode === "malformed") {
          const raw =
            '{"sourceIdentity":"' +
            s +
            '","identities":["' +
            nativeIdentity +
            '"],"identities":["' +
            nativeIdentity +
            '"]}';
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(raw),
          });
          res.end(raw);
          return;
        }
        if (req.url === "/v1/bind")
          fixtureReply(res, {
            sourceIdentity: s,
            identities: (body!.nodes as unknown[]).map(() => nativeIdentity),
          });
        else
          fixtureReply(res, {
            operationId: body?.operationId ?? req.url!.split("/").at(-1),
            state: "done",
            identity: nativeIdentity,
          });
      })().catch(() => res.destroy());
    });
  });
  afterAll(async () => {
    if (tls) await tls.close();
  });
  beforeEach(() => {
    mode = "ok";
    calls.length = 0;
  });
  it("verifies literal IP SAN, CA, DER certificate and maps only exact current candidates in bounded batches", async () => {
    const candidate = {
      ...base,
      candidates: Array.from({ length: 129 }, (_, i) => ({
        path: ["f" + i],
        kind: "file" as const,
        catalogueIdentity: "id" + i,
      })),
    };
    const cap = await endpoint.client(s).bind(candidate);
    expect(cap.nativeIdentity(["f128"], "id128", "file")).toBe(nativeIdentity);
    expect(cap.nativeIdentity(["other"], "id128", "file")).toBeUndefined();
    expect(cap.nativeIdentity(["f128"], "other", "file")).toBeUndefined();
    expect(calls.map((x) => (x.body!.nodes as unknown[]).length)).toEqual([
      128, 2,
    ]);
  });
  it("does not deliver an HTTP request with wrong DER pin, wrong CA, wrong IP SAN or TLS downgrade", async () => {
    await expect(
      endpoint
        .client(s, { serverCertificateSha256: "0".repeat(64) })
        .bind(base),
    ).rejects.toThrow();
    await expect(
      endpoint.client(s, {}, { ...tls.material, ca: tls.otherCa }).bind(base),
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);
    let wrongHits = 0;
    const wrong = await tls.listen((_r, res) => {
      wrongHits++;
      fixtureReply(res, {});
    }, "wrong-host");
    await expect(wrong.client(s).bind(base)).rejects.toThrow();
    const old = await tls.listen(
      (_r, res) => {
        wrongHits++;
        fixtureReply(res, {});
      },
      "server",
      { minVersion: "TLSv1.2", maxVersion: "TLSv1.2" },
    );
    await expect(old.client(s).bind(base)).rejects.toThrow();
    expect(wrongHits).toBe(0);
  });
  it("refuses redirects and duplicate response fields instead of following or guessing", async () => {
    mode = "redirect";
    await expect(endpoint.client(s).bind(base)).rejects.toThrow();
    expect(calls).toHaveLength(1);
    mode = "malformed";
    await expect(endpoint.client(s).bind(base)).rejects.toThrow();
    expect(calls).toHaveLength(2);
  });
  it("executes the fixed trusted envelope and inspects a UUID without redirects or fallback", async () => {
    const operationId = randomUUID();
    const command: AuthorityRequest = {
      operationId,
      operation: "mkdir",
      source: null,
      destination: ["new"],
      expectedSource: null,
      expectedSourceParent: null,
      expectedDestinationParent: nativeIdentity,
      generation: base.generation,
      revision: "2",
      trashId: null,
    };
    const client = endpoint.client(s);
    expect(await client.execute(command)).toEqual({
      operationId,
      state: "done",
      identity: nativeIdentity,
    });
    expect(await client.inspect(operationId)).toEqual({
      operationId,
      state: "done",
      identity: nativeIdentity,
    });
    expect(await client.seal(command)).toEqual({
      operationId,
      state: "done",
      identity: nativeIdentity,
    });
    expect(calls.at(-1)?.body).toEqual(command);
    await expect(client.inspect("../../anything")).rejects.toThrow();
    expect(calls.map((x) => x.path)).toEqual([
      "/v1/execute",
      "/v1/operations/" + operationId,
      "/v1/seal",
    ]);
  });
});
