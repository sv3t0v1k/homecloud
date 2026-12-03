import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { createHash } from "crypto";
import { constants } from "fs";
import { open, readFile } from "fs/promises";
import { dirname, isAbsolute, join } from "path";
import { discoverTestBuild } from "./test-build";
import { readHostTestCandidate } from "./host-test-candidate";
import { isNewerVersion, isVersion } from "./versions";

// Read installed evidence from before and after the repository rename.
const INSTALLED_LOCK_REPOSITORIES = ["sv3t0v1k/homecloud", "sv3t0v1k/https---github.com-sv3t0v1k-homecloud"];
const SIGNED_RECEIPT_MAX_BYTES = 4096;
const SIGNED_UPDATE_FILES = [
  "deploy/user/release-catalog.py", "deploy/user/update-compatibility.py", "deploy/user/update-backup.py",
];
const SHA = /^[a-f0-9]{40}$/;
const HASH = /^[a-f0-9]{64}$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

type Image = { repository: string; digest: string; revision: string; version: string; platform: string; provenance_verification: { index_digest: string; verified: string } };
type Lock = { format: string; repository: string; tag: string; tag_object: string; commit: string; manifest_sha256: string; deployment_status: string; schema_migrations: string[]; ci: { status: string; run_id: string; attempt: string; url: string }; production_qualification: { format: string; status: string; coverage: string; qualification_profile: string; source_commit: string; ci: { run_id: string; attempt: string } }; images: { backend: Image; frontend: Image }; source_files?: unknown };
type UpdateChannel = "test" | "release";
type SignedCandidate = {
  version: string;
  gitSha: string;
  manifestSha256: string;
  backendDigest: string;
  frontendDigest: string;
  compatibility: "exact-migrations" | "append-only-migrations";
  changes: string;
};
type SignedCheck = { status: "available"; available: SignedCandidate } |
  { status: "current" | "check_unavailable"; available: null };
type Installed = { version: string; gitSha: string; schemaMigrations: string[] };

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${asciiJson(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return asciiJson(value);
}

function asciiJson(value: unknown): string {
  const json = JSON.stringify(value);
  let ascii = "";
  for (let i = 0; i < json.length; i++) {
    const code = json.charCodeAt(i);
    ascii += code > 127 ? `\\u${code.toString(16).padStart(4, "0")}` : json[i];
  }
  return ascii;
}


function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function validDigest(value: unknown): value is string {
  return typeof value === "string" && DIGEST.test(value);
}

function validQualificationV3(lock: Lock): boolean {
  const q: unknown = lock.production_qualification;

  if (!record(q) || !exactKeys(q, [
    "format", "qualification_profile", "source_commit", "ci",
    "status", "coverage", "policy", "production", "errors",
    "runtime", "build",
  ])) return false;

  if (q.format !== "homecloud-production-qualification-v3" ||
      q.policy !== "OWNER_APPROVED_RUNTIME_ARTIFACTS_V3_NO_CVE_EXCEPTIONS" ||
      q.production !== "NO_GO" ||
      !Array.isArray(q.errors) || q.errors.length !== 0 ||
      !record(q.ci) || !exactKeys(q.ci, ["run_id", "attempt"]) ||
      typeof q.ci.run_id !== "string" ||
      typeof q.ci.attempt !== "string" ||
      !/^[1-9][0-9]*$/.test(q.ci.run_id) ||
      !/^[1-9][0-9]*$/.test(q.ci.attempt)) return false;

  const groups = [
    [q.runtime, ["backend", "frontend", "postgres", "ingress"]],
    [q.build, ["buildkit"]],
  ] as const;

  for (const [artifacts, roles] of groups) {
    if (!record(artifacts) || !exactKeys(artifacts, roles)) return false;

    for (const role of roles) {
      const item = artifacts[role];

      if (!record(item) ||
          item.format !== "homecloud-qualified-artifact-v1" ||
          item.role !== role ||
          item.source_commit !== lock.commit ||
          item.platform !== "linux/amd64" ||
          item.production !== "NO_GO" ||
          item.binding !== "ARCHIVE_MANIFEST_CONFIG_SCAN_VERIFIED" ||
          item.gate !== "PASS" ||
          !["archive_sha256", "platform_digest", "config_digest", "scan_sha256"]
            .every((key) => validDigest(item[key]))) return false;

      const findings = item.findings;

      if (!record(findings) ||
          !Object.entries(findings).every(([severity, count]) =>
            ["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"].includes(severity) &&
            typeof count === "number" && Number.isSafeInteger(count) && count >= 0
          ) ||
          (findings.HIGH ?? 0) !== 0 ||
          (findings.CRITICAL ?? 0) !== 0) return false;

      if (role === "backend" || role === "frontend") {
        const proof: unknown = lock.images[role].provenance_verification;

        if (!record(proof) ||
            !validDigest(proof.platform_digest) ||
            proof.platform_digest !== item.platform_digest ||
            !validDigest(proof.statement_digest) ||
            proof.commit !== lock.commit ||
            proof.version !== lock.tag ||
            proof.repository !== lock.images[role].repository ||
            proof.signature !== "UNSIGNED") return false;
      }
    }
  }

  return true;
}

export function verifiedLock(value: unknown): Lock | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const lock = value as Lock;
  try {
    if (lock.format !== "homecloud-ci-candidate-v1" || !INSTALLED_LOCK_REPOSITORIES.includes(lock.repository) ||
        !isVersion(lock.tag) || !SHA.test(lock.commit) || !SHA.test(lock.tag_object) || lock.deployment_status !== "NOT_DEPLOYED" ||
        lock.ci.status !== "success" || !/^\d+$/.test(lock.ci.run_id) || !/^\d+$/.test(lock.ci.attempt) ||
        lock.ci.url !== `https://github.com/${lock.repository}/actions/runs/${lock.ci.run_id}` ||
        !["homecloud-production-qualification-v2", "homecloud-production-qualification-v3"]
          .includes(lock.production_qualification.format) ||
        lock.production_qualification.status !== "PASS" || lock.production_qualification.coverage !== "COVERED" ||
        lock.production_qualification.qualification_profile !== "release" ||
        lock.production_qualification.source_commit !== lock.commit ||
        lock.production_qualification.ci.run_id !== lock.ci.run_id ||
        lock.production_qualification.ci.attempt !== lock.ci.attempt ||
        !Array.isArray(lock.schema_migrations) || !lock.schema_migrations.length ||
        new Set(lock.schema_migrations).size !== lock.schema_migrations.length ||
        lock.schema_migrations.some((item) => typeof item !== "string" || !/^[A-Za-z0-9]+$/.test(item))) return null;
    for (const role of ["backend", "frontend"] as const) {
      const image = lock.images[role];
      if (image.repository !== `ghcr.io/${lock.repository}/${role}` || !DIGEST.test(image.digest) ||
          image.revision !== lock.commit || image.version !== lock.tag || image.platform !== "linux/amd64" ||
          image.provenance_verification.index_digest !== image.digest ||
          image.provenance_verification.verified !== "DIGEST_SUBJECT_VCS_DOCKERFILE_ARGS_BASE_MATERIALS") return null;
    }
    if (lock.production_qualification.format === "homecloud-production-qualification-v3" &&
        !validQualificationV3(lock)) return null;

    const { manifest_sha256, ...body } = lock;
    if (manifest_sha256 !== createHash("sha256").update(canonical(body)).digest("hex")) return null;
    return lock;
  } catch { return null; }
}

type InstalledLock = Pick<
  Lock,
  "format" | "repository" | "tag" | "commit" |
  "manifest_sha256" | "schema_migrations" | "source_files"
>;

function verifiedTestLock(value: unknown): InstalledLock | null {
  if (!record(value) || !exactKeys(value, [
    "format", "channel", "tag", "commit", "repository",
    "platform", "images", "runtime", "source_files",
    "schema_migrations", "ci", "test_manifest_sha256",
    "deployment_status", "manifest_sha256",
  ])) return null;

  if (
    value.format !== "homecloud-test-bundle-v1" ||
    value.channel !== "test" ||
    value.repository !== "sv3t0v1k/homecloud" ||
    value.platform !== "linux/amd64" ||
    value.deployment_status !== "NOT_DEPLOYED" ||
    typeof value.commit !== "string" ||
    !SHA.test(value.commit) ||
    value.tag !== `test-${value.commit}` ||
    typeof value.manifest_sha256 !== "string" ||
    !HASH.test(value.manifest_sha256) ||
    typeof value.test_manifest_sha256 !== "string" ||
    !HASH.test(value.test_manifest_sha256) ||
    !Array.isArray(value.schema_migrations) ||
    value.schema_migrations.length === 0 ||
    new Set(value.schema_migrations).size !== value.schema_migrations.length ||
    value.schema_migrations.some(
      (name) => typeof name !== "string" || !/^[A-Za-z0-9]+$/.test(name)
    )
  ) return null;

  if (!record(value.ci) ||
      !exactKeys(value.ci, ["run_id", "attempt", "workflow"]) ||
      value.ci.workflow !== "ci-v2-fast.yml" ||
      !["run_id", "attempt"].every(
        (key) => typeof value.ci === "object" &&
          value.ci !== null &&
          typeof (value.ci as Record<string, unknown>)[key] === "string" &&
          /^[1-9][0-9]*$/.test(
            String((value.ci as Record<string, unknown>)[key])
          )
      )) return null;

  if (!record(value.source_files) ||
      !Object.values(value.source_files).every(
        (hash) => typeof hash === "string" && HASH.test(hash)
      )) return null;

  const sources = value.source_files;

  if (![...SIGNED_UPDATE_FILES, "deploy/user/update-db-checkpoint.py"]
      .every((path) => typeof sources[path] === "string" &&
        HASH.test(sources[path] as string))) return null;

  if (!record(value.images) ||
      !exactKeys(value.images, ["backend", "frontend"]) ||
      !record(value.runtime) ||
      !exactKeys(value.runtime, [
        "backend", "frontend", "postgres", "ingress",
      ])) return null;

  for (const role of ["backend", "frontend"] as const) {
    const image = value.images[role];
    const artifact = value.runtime[role];

    if (!record(image) || !record(artifact) ||
        image.repository !== `ghcr.io/${value.repository}/${role}` ||
        image.revision !== value.commit ||
        image.version !== value.tag ||
        !validDigest(image.digest) ||
        !validDigest(image.platform_digest) ||
        !validDigest(image.statement_digest) ||
        artifact.reference !== `${image.repository}@${image.digest}` ||
        artifact.platform_digest !== image.platform_digest ||
        !validDigest(artifact.config_digest)) return null;
  }

  for (const role of ["postgres", "ingress"] as const) {
    const artifact = value.runtime[role];

    if (!record(artifact) ||
        !validDigest(artifact.platform_digest) ||
        !validDigest(artifact.config_digest) ||
        typeof artifact.reference !== "string" ||
        !/^ghcr\.io\/sv3t0v1k\/[a-z0-9/_-]+@sha256:[a-f0-9]{64}$/
          .test(artifact.reference) ||
        !artifact.reference.endsWith(`@${artifact.platform_digest}`)) return null;
  }

  const { manifest_sha256, ...body } = value;

  if (manifest_sha256 !== createHash("sha256")
      .update(canonical(body)).digest("hex")) return null;

  return {
    format: value.format,
    repository: value.repository,
    tag: value.tag as string,
    commit: value.commit,
    manifest_sha256,
    schema_migrations: value.schema_migrations as string[],
    source_files: value.source_files,
  };
}

function supportsSignedUpdates(lock: InstalledLock): boolean {
  const files = lock.source_files;
  return record(files) && SIGNED_UPDATE_FILES.every((path) => {
    const digest = files[path];
    return typeof digest === "string" && HASH.test(digest);
  });
}

function parseSignedCandidate(receipt: unknown, installed: InstalledLock, channel: UpdateChannel): SignedCheck {
  if (!record(receipt) || !exactKeys(receipt, [
    "format", "channel", "installedManifestSha256", "expiresAt", "status", "available",
  ]) || receipt.format !== "homecloud-release-candidate-v1" || receipt.channel !== channel ||
      receipt.installedManifestSha256 !== installed.manifest_sha256 ||
      typeof receipt.expiresAt !== "number" || !Number.isSafeInteger(receipt.expiresAt) ||
      receipt.expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new Error("Invalid or stale signed update receipt");
  }

  if ((receipt.status === "current" || receipt.status === "check_unavailable") && receipt.available === null) {
    return { status: receipt.status, available: null };
  }

  const item = receipt.available;
  if (receipt.status !== "available" || !record(item) || !exactKeys(item, [
    "version", "gitSha", "manifestSha256", "backendDigest", "frontendDigest", "compatibility", "changes",
  ]) ||
      typeof item.version !== "string" ||
      (channel === "test"
        ? item.version !== `test-${item.gitSha}`
        : !isNewerVersion(item.version, installed.tag)) ||
      typeof item.gitSha !== "string" || !SHA.test(item.gitSha) || item.gitSha === installed.commit ||
      typeof item.manifestSha256 !== "string" || !HASH.test(item.manifestSha256) ||
      item.manifestSha256 === installed.manifest_sha256 ||
      !validDigest(item.backendDigest) || !validDigest(item.frontendDigest) ||
      (item.compatibility !== "exact-migrations" && item.compatibility !== "append-only-migrations") ||
      typeof item.changes !== "string" || item.changes.length > 500) {
    throw new Error("Invalid signed update candidate");
  }

  const { version, gitSha, manifestSha256, backendDigest, frontendDigest, compatibility, changes } = item;
  return { status: "available", available: {
    version, gitSha, manifestSha256, backendDigest, frontendDigest, compatibility, changes,
  } };
}

async function readSignedCandidate(installedPath: string, installed: InstalledLock, channel: UpdateChannel): Promise<SignedCheck> {
  if (!isAbsolute(installedPath)) throw new Error("Invalid installed lock path");
  const path = join(dirname(installedPath), "release-candidate.json");
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.uid !== 0 || info.gid !== 65533 || info.nlink !== 1 ||
        (info.mode & 0o7777) !== 0o640 || info.size < 1 || info.size > SIGNED_RECEIPT_MAX_BYTES) {
      throw new Error("Unsafe signed update receipt");
    }

    const bytes = await handle.readFile();
    if (bytes.length > SIGNED_RECEIPT_MAX_BYTES) throw new Error("Oversized signed update receipt");
    return parseSignedCandidate(JSON.parse(bytes.toString("utf8")), installed, channel);
  } finally {
    await handle.close();
  }
}

@Injectable()
export class UpdatesService {
  constructor(private readonly config: ConfigService) {}

  isAdmin(userId: number): boolean {
    const id = this.config.get<string>("UPDATE_ADMIN_USER_ID");
    return !!id && /^[1-9]\d*$/.test(id) && Number(id) === userId;
  }

  async check() {
    const path = this.config.get<string>("UPDATE_INSTALLED_LOCK_PATH");
    let installed: Installed | null = null;
    const channel: UpdateChannel =
      this.config.get<string>("UPDATE_CHANNEL") === "test"
        ? "test" : "release";

    let installedLock: InstalledLock | null = null;

    try {
      const raw = path ? JSON.parse(await readFile(path, "utf8")) : null;
      const lock = channel === "test"
        ? verifiedTestLock(raw)
        : verifiedLock(raw);
      if (lock) {
        installedLock = lock;
        installed = { version: lock.tag, gitSha: lock.commit, schemaMigrations: lock.schema_migrations };
      }
    } catch { /* Missing deployment evidence remains unknown. */ }
    try {
      const metadataPath = this.config.get<string>("UPDATE_INSTALLED_METADATA_PATH");
      if (!installed && !path && metadataPath) {
        const value = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
        if (value.format === "homecloud-installed-test-v1" && typeof value.gitSha === "string" && SHA.test(value.gitSha) &&
            value.version === value.gitSha.slice(0, 7) && Array.isArray(value.schemaMigrations) && value.schemaMigrations.length > 0 &&
            value.schemaMigrations.every((item) => typeof item === "string" && /^[A-Za-z0-9]+$/.test(item)) &&
            new Set(value.schemaMigrations).size === value.schemaMigrations.length) {
          installed = value as Installed;
        }
      }
    } catch { /* Missing deployment evidence remains unknown. */ }
    const base = { channel, installed: installed ? { version: installed.version, gitSha: installed.gitSha } : null };
    if (!installed) return { ...base, available: null, status: "installed_unknown" };
    try {
      if (channel === "test" && !path) {
        const token = this.config.get<string>("UPDATE_GITHUB_TOKEN") || "";
        const candidatePath = this.config.get<string>("UPDATE_TEST_CANDIDATE_PATH");
        const available = candidatePath
          ? await readHostTestCandidate(candidatePath, installed)
          : await discoverTestBuild(installed, token, this.config.get<string>("UPDATE_GITHUB_USER") || "");
        return { ...base, available, status: available ? "available" : "current" };
      }
      if (!path || !installedLock || (channel === "test" && !supportsSignedUpdates(installedLock))) {
        return { ...base, available: null, status: "check_unavailable" };
      }
      return { ...base, ...await readSignedCandidate(path, installedLock, channel) };
    } catch {
      return { ...base, available: null, status: "check_unavailable" };
    }
  }
}
