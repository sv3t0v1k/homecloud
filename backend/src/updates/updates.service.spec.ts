import { createHash, generateKeyPairSync, sign } from "crypto";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { ConfigService } from "@nestjs/config";
import { UpdatesService, verifiedLock } from "./updates.service";
import * as hostCandidate from "./host-test-candidate";

const repo = "sv3t0v1k/https---github.com-sv3t0v1k-homecloud";
const oldSha = "a".repeat(40);
const newSha = "b".repeat(40);
const digest = `sha256:${"c".repeat(64)}`;

// Фикстурная пара ключей релизов: backend доверяет только валидной подписи.
const releaseKeys = generateKeyPairSync("ed25519");
const publicKeyB64 = releaseKeys.publicKey.export({ format: "der", type: "spki" }).toString("base64");

function signLock(text: string): string {
  return sign(null, Buffer.from(text, "utf8"), releaseKeys.privateKey).toString("base64");
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

function lock(commit: string, tag: string) {
  const image = (role: string) => ({ repository: `ghcr.io/${repo}/${role}`, digest, revision: commit, version: tag,
    platform: "linux/amd64", provenance_verification: { index_digest: digest, verified: "DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS" } });
  const body = { format: "homecloud-ci-candidate-v1", repository: repo, tag, tag_object: "d".repeat(40), commit,
    deployment_status: "NOT_DEPLOYED", schema_migrations: ["MigrationOne"],
    ci: { status: "success", run_id: "123", attempt: "1", url: `https://github.com/${repo}/actions/runs/123` },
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

function lockV3(commit: string, tag: string) {
  const original = lock(commit, tag);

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
  beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "homecloud-updates-")); originalFetch = global.fetch; });
  afterEach(async () => { jest.restoreAllMocks(); global.fetch = originalFetch; await rm(directory, { recursive: true, force: true }); });

  it("rejects a changed digest and incomplete qualification", () => {
    const value = lock(newSha, "v0.9.1-beta.1");
    value.images.backend.digest = `sha256:${"e".repeat(64)}`;
    expect(verifiedLock(value)).toBeNull();
    const weak = lock(newSha, "v0.9.1-beta.1");
    weak.production_qualification.status = "FAIL";
    expect(verifiedLock(weak)).toBeNull();
  });

  it("shows a configured operator snapshot for a pre-beta test installation", async () => {
    await writeFile(join(directory, "snapshot.json"), JSON.stringify({
      format: "homecloud-installed-test-v1", version: oldSha.slice(0, 7), gitSha: oldSha,
      schemaMigrations: ["MigrationOne"],
    }));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_METADATA_PATH" ? join(directory, "snapshot.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    global.fetch = jest.fn(async () => Response.json([])) as typeof fetch;
    expect(await service.check()).toMatchObject({
      installed: { version: oldSha.slice(0, 7), gitSha: oldSha }, status: "current", available: null,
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

  it("hides releases that are drafts or lack current registry digests", async () => {
    const installed = lock(oldSha, "v0.9.0-beta.1");
    await writeFile(join(directory, "installed.json"), JSON.stringify(installed));
    const config = { get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_ADMIN_USER_ID" ? "7" :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService;
    const service = new UpdatesService(config);
    expect(service.isAdmin(7)).toBe(true);
    expect(service.isAdmin(8)).toBe(false);
    const candidateText = JSON.stringify(lock(newSha, "v0.9.1-beta.1"));
    let draft = true;
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft, prerelease: true, tag_name: "v0.9.1-beta.1", body: "## Изменения\nИсправлена загрузка.", assets: [
        { name: "release-lock.json", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/42` },
        { name: "release-lock.json.sig", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/43` }] }]);
      if (url.includes("/releases/assets/42")) return new Response(candidateText);
      if (url.includes("/releases/assets/43")) return new Response(signLock(candidateText));
      if (url.includes("/compare/")) return Response.json({ status: "ahead" });
      if (url.includes("/actions/runs/123")) return Response.json({ conclusion: "success", head_sha: newSha, event: "workflow_dispatch", path: ".github/workflows/release.yml", run_attempt: 1 });
      if (url.includes("/git/ref/tags/")) return Response.json({ object: { type: "tag", sha: "d".repeat(40) } });
      if (url.includes("/git/tags/")) return Response.json({ object: { type: "commit", sha: newSha } });
      if (url.includes("ghcr.io/token")) return Response.json({ token: "registry-token" });
      if (url.includes("ghcr.io/v2/")) return new Response(null, { status: 404 });
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    expect((await service.check()).available).toBeNull();
    draft = false;
    expect((await service.check()).available).toBeNull();
    expect((await service.check()).status).toBe("current");
  });

  it.each([
    { withChanges: true, v3: false },
    { withChanges: false, v3: false },
    { withChanges: true, v3: true },
    { withChanges: false, v3: true },
  ])("checks generated RELEASE notes: $withChanges, v3: $v3", async ({ withChanges, v3 }) => {
    const workflow = await readFile(join(__dirname, "../../../.github/workflows/release.yml"), "utf8");
    const lines = workflow.split(/\r?\n/);
    const start = lines.findIndex((line) => line.trim() === 'cat > "$RUNNER_TEMP/notes.md" <<NOTES');
    const end = lines.findIndex((line, index) => index > start && line.trim() === "NOTES");
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const notes = lines.slice(start + 1, end)
      .map((line) => line.trimStart()).join("\n")
      .replaceAll("$TAG", "v0.9.1-beta.1")
      .replaceAll("$COMMIT", newSha);
    const body = withChanges ? notes : notes.replace("## Изменения", "## Сводка");
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    const candidate = v3
      ? lockV3(newSha, "v0.9.1-beta.1")
      : lock(newSha, "v0.9.1-beta.1");
    const candidateText = JSON.stringify(candidate);
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft: false, prerelease: true, tag_name: "v0.9.1-beta.1", body, assets: [
        { name: "release-lock.json", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/42` },
        { name: "release-lock.json.sig", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/43` }] }]);
      if (url.includes("/releases/assets/42")) return new Response(candidateText);
      if (url.includes("/releases/assets/43")) return new Response(signLock(candidateText));
      if (url.includes("/compare/")) return Response.json({ status: "ahead" });
      if (url.includes("/actions/runs/123")) return Response.json({ conclusion: "success", head_sha: newSha, event: "workflow_dispatch", path: ".github/workflows/release.yml", run_attempt: 1 });
      if (url.includes("/git/ref/tags/")) return Response.json({ object: { type: "tag", sha: "d".repeat(40) } });
      if (url.includes("/git/tags/")) return Response.json({ object: { type: "commit", sha: newSha } });
      if (url.includes("ghcr.io/token")) return Response.json({ token: "registry-token" });
      if (url.includes("ghcr.io/v2/")) return new Response(null, { status: 200, headers: { "docker-content-digest": digest } });
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    const result = await service.check();
    const expectedStatus = withChanges ? "available" : "current";
    const expectedAvailable = withChanges ? {
      version: "v0.9.1-beta.1",
      gitSha: newSha,
      manifestSha256: candidate.manifest_sha256,
      backendDigest: digest,
      frontendDigest: digest,
      compatibility: "exact-migrations",
      changes: "Подготовлены подписанный манифест и проверенная пара образов HomeCloud v0.9.1-beta.1.",
    } : null;

    expect(result.status).toBe(expectedStatus);
    expect(result.available).toEqual(expectedAvailable);
  });

  it("accepts a signed final release without the prerelease flag", async () => {
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    const candidateText = JSON.stringify(lock(newSha, "v0.9.1"));
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft: false, prerelease: false, tag_name: "v0.9.1", body: "## Изменения\nСтабильный выпуск.", assets: [
        { name: "release-lock.json", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/42` },
        { name: "release-lock.json.sig", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/43` }] }]);
      if (url.includes("/releases/assets/42")) return new Response(candidateText);
      if (url.includes("/releases/assets/43")) return new Response(signLock(candidateText));
      if (url.includes("/compare/")) return Response.json({ status: "ahead" });
      if (url.includes("/actions/runs/123")) return Response.json({ conclusion: "success", head_sha: newSha, event: "workflow_dispatch", path: ".github/workflows/release.yml", run_attempt: 1 });
      if (url.includes("/git/ref/tags/")) return Response.json({ object: { type: "tag", sha: "d".repeat(40) } });
      if (url.includes("/git/tags/")) return Response.json({ object: { type: "commit", sha: newSha } });
      if (url.includes("ghcr.io/token")) return Response.json({ token: "registry-token" });
      if (url.includes("ghcr.io/v2/")) return new Response(null, { status: 200, headers: { "docker-content-digest": digest } });
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    const result = await service.check();
    expect(result.status).toBe("available");
    expect(result.available).toMatchObject({ version: "v0.9.1", gitSha: newSha });
  });

  it("reports unavailable when a published lock signature does not verify", async () => {
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    const candidateText = JSON.stringify(lock(newSha, "v0.9.1-beta.1"));
    const foreignSignature = signLock(JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft: false, prerelease: true, tag_name: "v0.9.1-beta.1", body: "## Изменения\nИсправлена загрузка.", assets: [
        { name: "release-lock.json", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/42` },
        { name: "release-lock.json.sig", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/43` }] }]);
      if (url.includes("/releases/assets/42")) return new Response(candidateText);
      if (url.includes("/releases/assets/43")) return new Response(foreignSignature);
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    const result = await service.check();
    expect(result.status).toBe("check_unavailable");
    expect(result.available).toBeNull();
  });

  it("reports unavailable when a published release lacks its signature asset", async () => {
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    const candidateText = JSON.stringify(lock(newSha, "v0.9.1-beta.1"));
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft: false, prerelease: true, tag_name: "v0.9.1-beta.1", body: "## Изменения\nИсправлена загрузка.", assets: [
        { name: "release-lock.json", url: `https://api.github.com/repos/sv3t0v1k/https---github.com-sv3t0v1k-homecloud/releases/assets/42` }] }]);
      if (url.includes("/releases/assets/42")) return new Response(candidateText);
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    const result = await service.check();
    expect(result.status).toBe("check_unavailable");
    expect(result.available).toBeNull();
  });

  it("reports unavailable for an older published version without signature evidence", async () => {
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") :
      key === "UPDATE_RELEASE_PUBLIC_KEY" ? publicKeyB64 : "" } as ConfigService);
    global.fetch = jest.fn(async (url: string) => {
      if (url.includes("/releases?")) return Response.json([{ draft: false, prerelease: true,
        tag_name: "v0.8.9-beta.1", body: "## Изменения\nСтарый выпуск.", assets: [] }]);
      throw new Error(`Unexpected URL ${url}`);
    }) as typeof fetch;
    const result = await service.check();
    expect(result.status).toBe("check_unavailable");
    expect(result.available).toBeNull();
  });

  it("fails closed when the release public key is not configured", async () => {
    await writeFile(join(directory, "installed.json"), JSON.stringify(lock(oldSha, "v0.9.0-beta.1")));
    const service = new UpdatesService({ get: (key: string) => key === "UPDATE_INSTALLED_LOCK_PATH" ? join(directory, "installed.json") : "" } as ConfigService);
    global.fetch = jest.fn(async () => { throw new Error("fetch must not be called without the key"); }) as typeof fetch;
    const result = await service.check();
    expect(result.status).toBe("check_unavailable");
    expect(result.available).toBeNull();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
