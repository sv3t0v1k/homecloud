import { createHash } from "crypto";
import { constants } from "fs";
import { mkdtemp, open, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { ConfigService } from "@nestjs/config";
import { UpdatesService, verifiedLock } from "./updates.service";
import * as hostCandidate from "./host-test-candidate";

const repo = "sv3t0v1k/https---github.com-sv3t0v1k-homecloud";
const oldSha = "a".repeat(40);
const newSha = "b".repeat(40);
const digest = `sha256:${"c".repeat(64)}`;

jest.mock("fs/promises", () => ({
  ...jest.requireActual("fs/promises"),
  __esModule: true,
  open: jest.fn(),
}));

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function lock(commit: string, tag: string, repository = repo) {
  const image = (role: string) => ({ repository: `ghcr.io/${repository}/${role}`, digest, revision: commit, version: tag,
    platform: "linux/amd64", provenance_verification: { index_digest: digest, verified: "DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS" } });
  const body = { format: "homecloud-ci-candidate-v1", repository, tag, tag_object: "d".repeat(40), commit,
    deployment_status: "NOT_DEPLOYED", schema_migrations: ["MigrationOne"],
    ci: { status: "success", run_id: "123", attempt: "1", url: `https://github.com/${repository}/actions/runs/123` },
    production_qualification: { format: "homecloud-production-qualification-v2", status: "PASS", coverage: "COVERED",
      qualification_profile: "release", source_commit: commit, ci: { run_id: "123", attempt: "1" } },
    images: { backend: image("backend"), frontend: image("frontend") } };
  return { ...body, manifest_sha256: createHash("sha256").update(canonical(body)).digest("hex") };
}


function rehash<T extends { manifest_sha256: string }>(value: T): T {
  const body: Record<string, unknown> = { ...value };
  delete body.manifest_sha256;
  value.manifest_sha256 = createHash("sha256")
    .update(canonical(body)).digest("hex");
  return value;
}

function lockV3(commit: string, tag: string, repository = repo) {
  const original = lock(commit, tag, repository);

  const artifact = (role: string) => ({
    format: "homecloud-qualified-artifact-v1",
    role,
    source_commit: commit,
    platform: "linux/amd64",
    production: "NO_GO",
    binding: "ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED",
    gate: "PASS",
    archive_sha256: digest,
    platform_digest: digest,
    config_digest: digest,
    scan_sha256: digest,
    findings: { LOW: 2 } as Record<string, number>,
  });

  const image = (role: "backend" | "frontend") => ({
    ...original.images[role],
    provenance_verification: {
      ...original.images[role].provenance_verification,
      platform_digest: digest,
      statement_digest: digest,
      commit,
      version: tag,
      repository: original.images[role].repository,
      signature: "UNSIGNED",
    },
  });

  return rehash({
    ...original,
    production_qualification: {
      ...original.production_qualification,
      format: "homecloud-production-qualification-v3",
      policy: "OWNER_APPROVED_RUNTIME_ARTIFACTS_V3_NO_CVE_EXCEPTIONS",
      production: "NO_GO",
      errors: [] as string[],
      runtime: {
        backend: artifact("backend"),
        frontend: artifact("frontend"),
        postgres: artifact("postgres"),
        ingress: artifact("ingress"),
      },
      build: { buildkit: artifact("buildkit") },
    },
    images: {
      backend: image("backend"),
      frontend: image("frontend"),
    },
  });
}

describe("RELEASE qualification compatibility", () => {
  it("accepts retained v2 and complete v3 contracts", () => {
    expect(verifiedLock(lock(newSha, "v0.9.1-beta.1"))).not.toBeNull();
    expect(verifiedLock(lockV3(newSha, "v0.9.1-beta.1"))).not.toBeNull();
    expect(verifiedLock(lock(newSha, "v0.9.1", "sv3t0v1k/homecloud"))).not.toBeNull();
  });

  const mutations: Array<[string, (value: ReturnType<typeof lockV3>) => void]> = [
    ["unknown format", (v) => { v.production_qualification.format = "unknown"; }],
    ["blocked qualification", (v) => { v.production_qualification.status = "BLOCKED"; }],
    ["wrong policy", (v) => { v.production_qualification.policy = "unknown"; }],
    ["missing evidence", (v) => { v.production_qualification.errors.push("missing"); }],
    ["wrong source", (v) => { v.production_qualification.source_commit = oldSha; }],
    ["wrong attempt", (v) => { v.production_qualification.ci.attempt = "2"; }],
    ["wrong runtime role", (v) => { v.production_qualification.runtime.backend.role = "frontend"; }],
    ["blocked buildkit", (v) => { v.production_qualification.build.buildkit.gate = "BLOCKED"; }],
    ["HIGH finding", (v) => { v.production_qualification.runtime.backend.findings.HIGH = 1; }],
    ["CRITICAL finding", (v) => { v.production_qualification.runtime.postgres.findings.CRITICAL = 1; }],
    ["negative count", (v) => { v.production_qualification.runtime.backend.findings.HIGH = -1; }],
    ["wrong archive", (v) => { v.production_qualification.runtime.ingress.archive_sha256 = "bad"; }],
    ["wrong image platform", (v) => { v.production_qualification.runtime.backend.platform_digest = "sha256:" + "f".repeat(64); }],
    ["wrong provenance source", (v) => { v.images.backend.provenance_verification.commit = oldSha; }],
    ["wrong provenance statement", (v) => { v.images.frontend.provenance_verification.statement_digest = "bad"; }],
  ];

  it.each(mutations)("rejects %s even with recomputed manifest identity", (_name, mutate) => {
    const value = lockV3(newSha, "v0.9.1-beta.1");
    mutate(value);
    expect(verifiedLock(rehash(value))).toBeNull();
  });

  it("rejects missing runtime evidence", () => {
    const value = lockV3(newSha, "v0.9.1-beta.1");
    Reflect.deleteProperty(value.production_qualification.runtime, "postgres");
    expect(verifiedLock(rehash(value))).toBeNull();
  });

  it("rejects missing buildkit evidence", () => {
    const value = lockV3(newSha, "v0.9.1-beta.1");
    Reflect.deleteProperty(value.production_qualification.build, "buildkit");
    expect(verifiedLock(rehash(value))).toBeNull();
  });
});

describe("updates discovery", () => {
  let directory: string;
  let originalFetch: typeof fetch;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "homecloud-updates-"));
    originalFetch = global.fetch;
    jest.mocked(open).mockReset();
  });
  afterEach(async () => { jest.restoreAllMocks(); global.fetch = originalFetch; await rm(directory, { recursive: true, force: true }); });

  it("rejects a changed digest and incomplete qualification", () => {
    const value = lock(newSha, "v0.9.1-beta.1");
    value.images.backend.digest = `sha256:${"e".repeat(64)}`;
    expect(verifiedLock(value)).toBeNull();
    const weak = lock(newSha, "v0.9.1-beta.1");
    weak.production_qualification.status = "FAIL";
    expect(verifiedLock(weak)).toBeNull();
  });

  it("shows an operator snapshot without claiming RELEASE eligibility", async () => {
    await writeFile(join(directory, "snapshot.json"), JSON.stringify({
      format: "homecloud-installed-test-v1", version: oldSha.slice(0, 7), gitSha: oldSha,
      schemaMigrations: ["MigrationOne"],
    }));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_METADATA_PATH" ? join(directory, "snapshot.json") : "" } as ConfigService);
    global.fetch = jest.fn(async () => Response.json([])) as typeof fetch;
    expect(await service.check()).toMatchObject({
      channel: "release", installed: { version: oldSha.slice(0, 7), gitSha: oldSha },
      status: "check_unavailable", available: null,
    });
  });

  it("uses TEST Actions discovery only for the configured test channel", async () => {
    await writeFile(join(directory, "snapshot.json"), JSON.stringify({
      format: "homecloud-installed-test-v1", version: oldSha.slice(0, 7), gitSha: oldSha,
      schemaMigrations: ["MigrationOne"],
    }));
    const config = { get: (key: string) => key === "UPDATE_CHANNEL" ? "test" :
      key === "UPDATE_INSTALLED_METADATA_PATH" ? join(directory, "snapshot.json") : "" } as ConfigService;
    global.fetch = jest.fn(async (url: string) => {
      expect(url).toContain("/branches/test");
      return Response.json({ protected: true, commit: { sha: oldSha } });
    }) as typeof fetch;
    const result = await new UpdatesService(config).check();
    expect(result).toMatchObject({ channel: "test", installed: { gitSha: oldSha }, available: null, status: "current" });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it("uses the root-owned TEST hint without external backend access", async () => {
    await writeFile(join(directory, "snapshot.json"), JSON.stringify({
      format: "homecloud-installed-test-v1", version: oldSha.slice(0, 7), gitSha: oldSha,
      schemaMigrations: ["MigrationOne"],
    }));
    const candidate = { version: `test-${newSha.slice(0, 7)}`, gitSha: newSha,
      backendDigest: digest, frontendDigest: digest, manifestSha256: "f".repeat(64),
      compatibility: "exact-migrations" as const, changes: "" };
    jest.spyOn(hostCandidate, "readHostTestCandidate").mockResolvedValue(candidate);
    global.fetch = jest.fn(async () => { throw new Error("backend has no egress"); }) as typeof fetch;
    const config = { get: (key: string) => key === "UPDATE_CHANNEL" ? "test" :
      key === "UPDATE_INSTALLED_METADATA_PATH" ? join(directory, "snapshot.json") :
      key === "UPDATE_TEST_CANDIDATE_PATH" ? "/run/homecloud-update/status/available.json" : "" } as ConfigService;
    expect(await new UpdatesService(config).check()).toMatchObject({ status: "available", available: candidate });
    expect(hostCandidate.readHostTestCandidate).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  function releaseService(channel = "release") {
    global.fetch = jest.fn(async () => { throw new Error("backend has no egress"); }) as typeof fetch;
    return new UpdatesService({ get: (key: string) => ({
      UPDATE_INSTALLED_LOCK_PATH: join(directory, "installed-lock.json"),
      UPDATE_ADMIN_USER_ID: "7",
      UPDATE_CHANNEL: channel,
    })[key] } as ConfigService);
  }

  const installed = lock(oldSha, "v0.9.0-beta.5");
  const testImages = Object.fromEntries(
    ["backend", "frontend"].map((role) => [role, {
      repository: `ghcr.io/sv3t0v1k/homecloud/${role}`,
      digest,
      platform_digest: digest,
      statement_digest: digest,
      revision: oldSha,
      version: `test-${oldSha}`,
    }])
  );

  const signedTest = rehash({
    format: "homecloud-test-bundle-v1",
    channel: "test",
    repository: "sv3t0v1k/homecloud",
    tag: `test-${oldSha}`,
    commit: oldSha,
    platform: "linux/amd64",
    deployment_status: "NOT_DEPLOYED",
    ci: { run_id: "123", attempt: "1", workflow: "ci-v2-fast.yml" },
    schema_migrations: ["MigrationOne1746825000000"],
    test_manifest_sha256: "e".repeat(64),
    manifest_sha256: "",
    images: testImages,
    runtime: Object.fromEntries(
      ["backend", "frontend", "postgres", "ingress"].map((role) => [
        role, {
          reference: `ghcr.io/sv3t0v1k/homecloud/${role}@${digest}`,
          platform_digest: digest,
          config_digest: digest,
        },
      ])
    ),
    source_files: {
      "deploy/user/release-catalog.py": "a".repeat(64),
      "deploy/user/update-compatibility.py": "b".repeat(64),
      "deploy/user/update-backup.py": "c".repeat(64),
      "deploy/user/update-db-checkpoint.py": "d".repeat(64),
      "backend/src/migrations/1746825000000-MigrationOne.ts": "f".repeat(64),
    },
  });
  const release = lock(newSha, "v0.9.0", "sv3t0v1k/homecloud");
  const available = {
    version: release.tag, gitSha: release.commit, manifestSha256: release.manifest_sha256,
    backendDigest: digest, frontendDigest: digest,
    compatibility: "append-only-migrations", changes: "Подписанное обновление HomeCloud.",
  };

  function receipt() {
    return {
      format: "homecloud-release-candidate-v1", channel: "release",
      installedManifestSha256: installed.manifest_sha256,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
      status: "available", available,
    };
  }

  function mockReceipt(value: unknown, ownership = { uid: 0, gid: 65533 }) {
    const bytes = Buffer.from(JSON.stringify(value));
    const close = jest.fn().mockResolvedValue(undefined);
    jest.mocked(open).mockResolvedValue({
      stat: jest.fn().mockResolvedValue({
        isFile: () => true, ...ownership, mode: 0o640, nlink: 1, size: bytes.length,
      }),
      readFile: jest.fn().mockResolvedValue(bytes),
      close,
    } as never);
    return close;
  }

  async function writeInstalled() {
    await writeFile(join(directory, "installed-lock.json"), JSON.stringify(installed));
  }

  it.each(["exact-migrations", "append-only-migrations"])(
    "offers a newer RELEASE with %s from the trusted host without making network calls",
    async (compatibility) => {
      await writeInstalled();
      const service = releaseService();
      const candidate = { ...available, compatibility };
      const close = mockReceipt({ ...receipt(), available: candidate });
      expect(service.isAdmin(7)).toBe(true);
      expect(service.isAdmin(8)).toBe(false);
      expect(await service.check()).toEqual({
        channel: "release", installed: { version: installed.tag, gitSha: oldSha },
        available: candidate, status: "available",
      });
      expect(open).toHaveBeenCalledWith(
        join(directory, "release-candidate.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      expect(close).toHaveBeenCalledTimes(1);
      expect(global.fetch).not.toHaveBeenCalled();
    },
  );

  it.each(["current", "check_unavailable"])("preserves the host outcome %s", async (status) => {
    await writeInstalled();
    const service = releaseService();
    mockReceipt({ ...receipt(), status, available: null });
    expect(await service.check()).toMatchObject({ channel: "release", status, available: null });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("uses the matching signed TEST host hint without making network calls", async () => {
    await writeFile(join(directory, "installed-lock.json"), JSON.stringify(signedTest));
    const service = releaseService("test");
    const testCandidate = { ...available, version: `test-${newSha}` };
    mockReceipt({
      ...receipt(), channel: "test", installedManifestSha256: signedTest.manifest_sha256,
      available: testCandidate,
    });
    expect(await service.check()).toEqual({
      channel: "test", installed: { version: signedTest.tag, gitSha: oldSha },
      status: "available", available: testCandidate,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects RELEASE versions offered to a signed TEST installation", async () => {
    await writeFile(
      join(directory, "installed-lock.json"),
      JSON.stringify(signedTest),
    );

    const service = releaseService("test");

    mockReceipt({
      ...receipt(),
      channel: "test",
      installedManifestSha256: signedTest.manifest_sha256,
      available,
    });

    expect(await service.check()).toMatchObject({
      channel: "test",
      status: "check_unavailable",
      available: null,
    });

    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects a TEST manifest in a RELEASE installation", async () => {
    await writeFile(
      join(directory, "installed-lock.json"),
      JSON.stringify(signedTest),
    );

    const service = releaseService("release");

    expect(await service.check()).toMatchObject({
      channel: "release",
      status: "installed_unknown",
      available: null,
    });

    expect(open).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("rejects a TEST candidate whose version is not bound to its commit", async () => {
    await writeFile(
      join(directory, "installed-lock.json"),
      JSON.stringify(signedTest),
    );

    const service = releaseService("test");

    mockReceipt({
      ...receipt(),
      channel: "test",
      installedManifestSha256: signedTest.manifest_sha256,
      available: {
        ...available,
        version: `test-${"f".repeat(40)}`,
      },
    });

    expect(await service.check()).toMatchObject({
      channel: "test",
      status: "check_unavailable",
      available: null,
    });
  });

  it("keeps the signed TEST channel when the host receipt is missing or belongs to RELEASE", async () => {
    await writeFile(join(directory, "installed-lock.json"), JSON.stringify(signedTest));
    const service = releaseService("test");
    jest.mocked(open).mockRejectedValue({ code: "ENOENT" });
    expect(await service.check()).toMatchObject({
      channel: "test", status: "check_unavailable", available: null,
    });
    mockReceipt({ ...receipt(), installedManifestSha256: signedTest.manifest_sha256 });
    expect(await service.check()).toMatchObject({
      channel: "test", status: "check_unavailable", available: null,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not offer signed TEST for a legacy RELEASE lock without the helper files", async () => {
    await writeInstalled();
    const service = releaseService("test");
    mockReceipt({ ...receipt(), channel: "test" });
    expect(await service.check()).toMatchObject({
      channel: "test", status: "installed_unknown", available: null,
    });
    expect(open).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["expired receipt", () => ({ ...receipt(), expiresAt: Math.floor(Date.now() / 1000) })],
    ["invalid expiry type", () => ({ ...receipt(), expiresAt: String(receipt().expiresAt) })],
    ["old installed identity", () => ({ ...receipt(), installedManifestSha256: "f".repeat(64) })],
    ["TEST channel", () => ({ ...receipt(), channel: "test" })],
    ["extra receipt key", () => ({ ...receipt(), signature: null })],
    ["wrong status shape", () => ({ ...receipt(), status: "current" })],
    ["unsupported compatibility", () => ({ ...receipt(), available: { ...available, compatibility: "incompatible" } })],
    ["older version", () => ({ ...receipt(), available: { ...available, version: "v0.9.0-beta.4" } })],
    ["same installed commit", () => ({ ...receipt(), available: { ...available, gitSha: oldSha } })],
    ["same manifest identity", () => ({ ...receipt(), available: { ...available, manifestSha256: installed.manifest_sha256 } })],
    ["malformed image digest", () => ({ ...receipt(), available: { ...available, backendDigest: "latest" } })],
    ["extra asset URL", () => ({ ...receipt(), available: { ...available, url: "https://example.test/asset" } })],
    ["overlong changes", () => ({ ...receipt(), available: { ...available, changes: "a".repeat(501) } })],
  ])("rejects a host hint with %s", async (_, value) => {
    await writeInstalled();
    const service = releaseService();
    mockReceipt(value());
    expect(await service.check()).toMatchObject({
      channel: "release", installed: { gitSha: oldSha }, status: "check_unavailable", available: null,
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("fails closed for missing or untrusted deployment evidence", async () => {
    const service = releaseService();
    const close = mockReceipt(receipt(), { uid: 1001, gid: 65533 });
    expect(await service.check()).toMatchObject({ channel: "release", status: "installed_unknown", available: null });
    expect(open).not.toHaveBeenCalled();
    await writeInstalled();
    expect(await service.check()).toMatchObject({ channel: "release", status: "check_unavailable", available: null });
    expect(close).toHaveBeenCalledTimes(1);
    jest.mocked(open).mockRejectedValue({ code: "ENOENT" });
    expect(await service.check()).toMatchObject({ channel: "release", status: "check_unavailable", available: null });
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
