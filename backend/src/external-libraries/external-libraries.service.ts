import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  OnModuleInit,
  OnModuleDestroy,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DataSource, type EntityManager } from "typeorm";
import type { UserInfo } from "../auth/jwt.strategy";
import {
  externalFavoriteIdentity,
  externalFavoriteVersion,
} from "../favorites/favorite-identity";
import { hasActiveAuthFamily } from "../auth/auth-family";
import {
  parseExternalSources,
  type RegisteredLibrarySource,
} from "./library-catalog";
import { LibraryIndexer, type LibrarySnapshot } from "./library-index";
import { ManagementAdmission } from "./management/management-admission";
import { ManagementCoordinator } from "./management/management-coordinator";
import {
  ManagementProfileRegistry,
  localRegisteredNativeRoot,
} from "./management/management-client";
import {
  externalLibraryId,
  readNavigation,
  readNavigationSnapshot,
} from "./library-navigation";
import {
  DescriptorLibraryScan,
  libraryDescriptorIdentity,
} from "./library-scan";
import { parseWriterKeys, LibraryPublisher } from "./library-publisher";
import { LibrarySource, type ExternalReadLease } from "./library-source";
import {
  NfsLibraryRegistry,
  NfsLibraryScan,
  isNfsSourceIdentity,
  isNfsAppendSourceIdentity,
  assertNfsActor,
  readNfsGeneration,
  readNfsBinding,
  verifyNfsBinding,
  sameNfsGeneration,
  nfsBindingVersion,
  nfsIo,
  type NfsNodeBinding,
  type AppendVisibilityCut,
  type NfsLibraryGeneration,
} from "./nfs/nfs-library-adapter";
import { NFS_READ_LIMIT } from "./nfs/nfs-worker-core";
import { AppendOperationRepository } from "./nfs-append/nfs-append-operations";
import { NfsAppendCatalogue } from "./nfs-append/nfs-append-catalogue";
import { captureEnrollmentForSource } from "./nfs-append/nfs-append-capture-wire";
import { assertActiveNfsAppendGeneration } from "./nfs-append/nfs-append-generation-registry";
import { openWriterChannel } from "./nfs-append/nfs-append-writer-client";
import type { NfsAppendSource } from "./nfs-append/nfs-append-profile";
import type { LibrarySnapshotStore } from "./library-index";
import {
  SqlLibrarySnapshotStore,
  libraryPathKey,
  readLibraryAccess,
} from "./library-store";

type LibraryRow = {
  id: string;
  name: string;
  source_identity: string;
  revision: string;
  generation: string | null;
  enabled?: boolean;
  management_enabled?: boolean;
  management_pending?: string | null;
};

export type LocalLibraryDownload = {
  name: string;
  size: number;
  identity: string;
  lease: ExternalReadLease;
};
export type NfsLibraryDownload = {
  name: string;
  size: number;
  identity: string;
  nfs: {
    version: string;
    read(offset: number, length: number, signal?: AbortSignal): Promise<Buffer>;
    close(): void;
  };
};
export type PreparedLibraryDownload = LocalLibraryDownload | NfsLibraryDownload;

const keyPattern = /^[0-9a-f]{64}$/;
function requireLibraryId(value: string) {
  if (!externalLibraryId.test(value)) throw new NotFoundException();
}
function requireFolderKey(value: string) {
  if (!keyPattern.test(value)) throw new NotFoundException();
}

function assertEnrollmentInput(input: unknown): {
  name: string;
  sourceKey: string;
} {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new BadRequestException();
  const data = input as Record<string, unknown>;
  if (
    Object.keys(data).length !== 2 ||
    !Object.hasOwn(data, "name") ||
    !Object.hasOwn(data, "sourceKey") ||
    typeof data.name !== "string" ||
    typeof data.sourceKey !== "string" ||
    !data.name.trim() ||
    Array.from(data.name.trim()).length > 120 ||
    !/^[a-z0-9][a-z0-9-]{0,62}$/.test(data.sourceKey) ||
    Array.from(data.name).some(
      (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
    )
  ) {
    throw new BadRequestException("Invalid library enrollment");
  }
  return { name: data.name.trim(), sourceKey: data.sourceKey };
}

interface FolderPolicyInput {
  expectedIdentity: string;
  readMode: "closed" | "all" | "users" | null;
  readUsers: number[] | null;
  uploadUsers: number[] | null;
  publishUsers: number[] | null;
}

function parseFolderPolicy(input: unknown): FolderPolicyInput {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new BadRequestException();
  const data = input as Record<string, unknown>;
  if (
    Object.keys(data).length !== 5 ||
    ![
      "expectedIdentity",
      "readMode",
      "readUsers",
      "uploadUsers",
      "publishUsers",
    ].every((key) => Object.hasOwn(data, key)) ||
    typeof data.expectedIdentity !== "string" ||
    !data.expectedIdentity ||
    data.expectedIdentity.length > 240 ||
    (data.readMode !== null &&
      data.readMode !== "closed" &&
      data.readMode !== "all" &&
      data.readMode !== "users")
  ) {
    throw new BadRequestException("Invalid folder policy");
  }
  function ids(value: unknown): number[] | null {
    if (value === null) return null;
    if (
      !Array.isArray(value) ||
      value.length > 1000 ||
      !value.every(
        (id: unknown) =>
          typeof id === "number" &&
          Number.isSafeInteger(id) &&
          id > 0 &&
          id <= 2147483647,
      )
    ) {
      throw new BadRequestException("Invalid user list");
    }
    return [...new Set(value as number[])];
  }
  const readUsers = ids(data.readUsers);
  if ((data.readMode === "users") !== (readUsers !== null))
    throw new BadRequestException("Invalid read policy");
  return {
    expectedIdentity: data.expectedIdentity,
    readMode: data.readMode,
    readUsers,
    uploadUsers: ids(data.uploadUsers),
    publishUsers: ids(data.publishUsers),
  };
}

@Injectable()
export class ExternalLibrariesService implements OnModuleInit, OnModuleDestroy {
  private captureTimer?: ReturnType<typeof setInterval>;
  private captureReaping = false;
  onModuleInit() {
    this.captureTimer = setInterval(() => {
      if (this.captureReaping) return;
      this.captureReaping = true;
      void this.management
        .expireCaptures()
        .catch(() => {})
        .finally(() => {
          this.captureReaping = false;
        });
    }, 60_000);
    this.captureTimer.unref();
  }
  onModuleDestroy() {
    if (this.captureTimer) clearInterval(this.captureTimer);
  }

  private readonly sources: ReadonlyMap<string, RegisteredLibrarySource>;
  private readonly scanning = new Set<string>();
  private readonly nfsRegistry: NfsLibraryRegistry;
  private readonly writeKeys: ReadonlySet<string>;
  private readonly appendCatalogue?: NfsAppendCatalogue;
  private readonly managementProfiles = new ManagementProfileRegistry();
  private readonly managementAdmission: ManagementAdmission;
  private readonly management: ManagementCoordinator;
  private readonly recentNfsProbe = new Map<
    string,
    { at: number; available: boolean }
  >();

  constructor(
    private readonly db: DataSource,
    config: ConfigService,
  ) {
    this.sources = parseExternalSources(
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"),
    );
    this.nfsRegistry = new NfsLibraryRegistry(
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_NFS_SOURCES"),
      new Set(this.sources.keys()),
      undefined,
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_SOURCES"),
      new AppendOperationRepository(this.db),
    );
    // Dormant until the signed v3 deployment explicitly enables owner
    // writes. The v3 reader, all v2 and local routes remain unchanged.
    if (
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED") === "1"
    )
      this.appendCatalogue = new NfsAppendCatalogue(this.db, this.nfsRegistry);
    this.writeKeys = parseWriterKeys(
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_WRITERS"),
    );
    for (const key of this.writeKeys)
      if (!this.sources.has(key))
        throw new Error("Unregistered external writer");
    this.managementAdmission = new ManagementAdmission(this.db);
    this.management = new ManagementCoordinator(
      this.managementAdmission,
      (identity) => this.managementClient(identity),
      (id, operationId, identity) =>
        this.scanManagementPending(id, operationId, identity),
      (identity) => this.verifyManagementReader(identity),
    );
  }

  private managementClient(identity: string) {
    // Overlay only: exact existing reader registration, no legacy local
    // writer or append-v3 source can coexist with exclusive authority.
    let nativeRoot: string | undefined;
    if (isNfsSourceIdentity(identity)) {
      if (this.nfsRegistry.registered(identity)?.source.version !== 2)
        return undefined;
      // NFS server-side authority reconstructs exact enrolled root/export
      // proof. Never equate NFS client inode with a native NAS inode.
    } else {
      const registered = [...this.sources.values()].find(
        (s) => s.identity === identity,
      );
      if (!registered || this.writeKeys.has(registered.key)) return undefined;
      nativeRoot = localRegisteredNativeRoot(registered.binding.rootIdentity);
    }
    const client = this.managementProfiles.find(identity);
    if (!client) return undefined;
    return {
      fingerprint: client.fingerprint,
      execute: client.execute.bind(client),
      replacementSupported: client.replacementSupported.bind(client),
      stageReplacement: client.stageReplacement.bind(client),
      commitReplacement: client.commitReplacement.bind(client),
      capture: client.capture.bind(client),
      commitCapture: client.commitCapture.bind(client),
      inspect: client.inspect.bind(client),
      seal: client.seal.bind(client),
      bind: async (context: Parameters<typeof client.bind>[0]) => {
        const proof = await client.bind(context);
        const root = proof.nativeIdentity([], identity, "folder");
        if (!root || (nativeRoot !== undefined && root !== nativeRoot))
          throw new ServiceUnavailableException("Unproved management root");
        return proof;
      },
    };
  }
  private async verifyManagementReader(identity: string) {
    if (!this.managementClient(identity))
      throw new ServiceUnavailableException("Management authority unavailable");
    if (isNfsSourceIdentity(identity))
      await this.probeNfs(identity, AbortSignal.timeout(8_000));
    else this.checkSource(identity);
  }
  manage(actor: UserInfo, id: string, input: unknown) {
    return this.management.manage(actor, id, input);
  }
  replaceManaged(
    actor: UserInfo,
    id: string,
    input: unknown,
    body: AsyncIterable<unknown>,
  ) {
    return this.management.manage(actor, id, input, body);
  }
  beginReplacementCapture(actor: UserInfo, id: string, input: unknown) {
    return this.management.beginCapture(actor, id, input);
  }
  replacementCaptureAction(
    actor: UserInfo,
    id: string,
    operationId: string,
    action: "status" | "verify" | "cancel" | "chunk" | "resume",
    chunk?: {
      offset: number;
      bytes: number;
      sha256: string;
      body: AsyncIterable<unknown>;
    },
  ) {
    return this.management.captureAction(actor, id, operationId, action, chunk);
  }
  finishReplacementCapture(actor: UserInfo, id: string, operationId: string) {
    return this.management.finishCapture(actor, id, operationId);
  }
  managementStatus(actor: UserInfo, id: string, operationId: string) {
    return this.management.status(actor, id, operationId);
  }
  adminRecoverManagement(actor: UserInfo, id: string, input: unknown) {
    return this.management.adminRecover(actor, id, input);
  }
  managementTrash(actor: UserInfo, id: string, offset = 0) {
    return this.management.trash(actor, id, offset);
  }
  configureManagement(actor: UserInfo, id: string, input: unknown) {
    return this.management.configure(actor, id, input);
  }
  setManagementPolicy(
    actor: UserInfo,
    id: string,
    folder: string,
    input: unknown,
  ) {
    return this.management.policy(actor, id, folder, input);
  }

  /** This is the only pending-aware scan path. Never publish from here.
   * The exact durable operation remains fenced while the separate coordinator
   * validates the native receipt and the entire newly scanned catalogue. */
  private async scanManagementPending(
    id: string,
    operationId: string,
    identity: string,
  ): Promise<LibrarySnapshot> {
    const [row] = await this.db.query<LibraryRow[]>(
      `SELECT l.id,l.source_identity,l.revision,l.generation,l.management_pending
       FROM external_libraries l JOIN external_library_management_operations op
         ON op.library_id=l.id AND op.operation_id=l.management_pending
       WHERE l.id=$1::uuid AND l.source_identity=$2 AND l.management_pending=$3::uuid
         AND l.enabled AND l.management_enabled AND op.source_identity=l.source_identity
         AND op.revision=l.revision AND op.generation=l.generation AND op.phase IN ('reserved','ambiguous')`,
      [id, identity, operationId],
    );
    if (!row || !this.managementClient(identity) || this.scanning.size)
      throw new ServiceUnavailableException(
        "Management reconciliation unavailable",
      );
    this.scanning.add(id);
    try {
      const signal = AbortSignal.timeout(120_000);
      const nfs = isNfsSourceIdentity(identity);
      const source = nfs
        ? new NfsLibraryScan(
            identity,
            this.nfsRegistry.client(identity),
            signal,
          )
        : DescriptorLibraryScan.fromSource(
            identity,
            this.checkSource(identity),
          );
      let snapshot: LibrarySnapshot | undefined;
      const store: LibrarySnapshotStore = {
        publish: async (libraryId, value) => {
          if (libraryId !== id || value.sourceIdentity !== identity || snapshot)
            throw new Error("Unexpected management scan");
          snapshot = value;
        },
      };
      await new LibraryIndexer(store, {
        maxEntries: 50_000,
        maxDepth: 64,
      }).reindex(id, source, signal);
      if (!snapshot) throw new Error("Missing management scan");
      return snapshot;
    } catch {
      throw new ServiceUnavailableException(
        "Management reconciliation scan unavailable",
      );
    } finally {
      this.scanning.delete(id);
    }
  }

  private async confirmManagementRead(
    actor: UserInfo,
    id: string,
    baseline: {
      source_identity: string;
      generation: string | null;
      revision: string;
    },
    admin = false,
  ) {
    await this.db.transaction(async (m) => {
      await assertNfsActor(m, actor, admin);
      const [current] = await m.query<LibraryRow[]>(
        "SELECT id,source_identity,generation,revision,enabled,management_pending FROM external_libraries WHERE id=$1::uuid FOR SHARE",
        [id],
      );
      if (
        !current ||
        (!admin && (!current.enabled || current.management_pending)) ||
        current.source_identity !== baseline.source_identity ||
        current.generation !== baseline.generation ||
        current.revision !== baseline.revision
      )
        throw new NotFoundException();
    });
  }

  private get allSources() {
    return [...this.sources.values(), ...this.nfsRegistry.sources.values()];
  }

  private async probeNfs(identity: string, signal?: AbortSignal) {
    try {
      const client = this.nfsRegistry.client(identity);
      await nfsIo(() => client.probe(signal), signal);
      this.noteNfsDiagnostic(identity, true);
    } catch (error) {
      // Only passive evidence from the existing authorized path. A cancelled
      // request is not evidence that the remote filesystem failed.
      if (!signal?.aborted) this.noteNfsDiagnostic(identity, false);
      throw error;
    }
  }

  private noteNfsDiagnostic(identity: string, available: boolean) {
    try {
      if (this.nfsRegistry.registered(identity))
        this.recentNfsProbe.set(identity, { at: Date.now(), available });
    } catch {
      /* Passive observation must not change library behavior. */
    }
  }

  /** Aggregate configuration and ordinary probe evidence; no NFS call here. */
  storageDiagnostics() {
    const now = Date.now(),
      freshnessSeconds = 120;
    let readOnly = 0,
      appendConfigured = 0,
      available = 0,
      unavailable = 0,
      unknown = 0;
    for (const {
      identity,
      source,
      client,
    } of this.nfsRegistry.sources.values()) {
      if (source.version === 3 && this.appendCatalogue) appendConfigured++;
      else readOnly++;
      const last = this.recentNfsProbe.get(identity);
      if (!client) unavailable++;
      else if (
        !last ||
        now < last.at ||
        now - last.at > freshnessSeconds * 1000
      )
        unknown++;
      else if (last.available) available++;
      else unavailable++;
    }
    return {
      localConfigured: this.sources.size,
      nasConfigured: this.nfsRegistry.sources.size,
      readOnly,
      appendConfigured,
      available,
      unavailable,
      unknown,
      freshnessSeconds,
    };
  }

  // These methods allow Favorites to snapshot within its short transaction,
  // then prove the live mount outside all SQL locks.
  async nfsBinding(
    manager: EntityManager,
    id: string,
    key: string,
    kind?: "file" | "folder",
    cuts?: Map<string, AppendVisibilityCut>,
    allowDisabled = false,
  ) {
    const library = await readNfsGeneration(manager, id, false, allowDisabled);
    let cut = cuts?.get(library.source_identity);
    if (cuts && !cut && isNfsAppendSourceIdentity(library.source_identity)) {
      cut = await this.nfsRegistry.visibility(library.source_identity, manager);
      if (cut) cuts.set(library.source_identity, cut);
    }
    return readNfsBinding(manager, this.nfsRegistry, library, key, kind, cut);
  }

  verifyNfs(binding: NfsNodeBinding, signal?: AbortSignal) {
    return verifyNfsBinding(this.nfsRegistry, binding, signal);
  }

  private async assertNfsGeneration(
    manager: EntityManager,
    baseline: NfsLibraryGeneration,
    allowDisabled = false,
  ) {
    const current = await readNfsGeneration(
      manager,
      baseline.id,
      true,
      allowDisabled,
    );
    if (!sameNfsGeneration(current, baseline))
      throw new NotFoundException("External NFS index changed");
  }

  private async assertNfsFavorite(
    manager: EntityManager,
    actor: UserInfo,
    binding: NfsNodeBinding,
    version?: string,
  ) {
    if (version === undefined) return;
    const pin = externalFavoriteIdentity(
      binding.library.source_identity,
      binding.identity,
    );
    const [row] = await manager.query<{ external_identity: string }[]>(
      "SELECT external_identity FROM user_favorites WHERE user_id=$1 AND target_key=$2",
      [actor.userId, `l-${binding.library.id}-${binding.key}`],
    );
    if (
      !row ||
      row.external_identity !== pin ||
      externalFavoriteVersion(pin) !== version
    )
      throw new NotFoundException();
  }

  async recheckNfs(
    actor: UserInfo,
    binding: NfsNodeBinding,
    favoriteVersion?: string,
  ) {
    await this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor);
      await this.assertNfsGeneration(manager, binding.library);
      await this.assertNfsFavorite(manager, actor, binding, favoriteVersion);
      await this.nfsRegistry.assertVisible(manager, binding);
    });
  }

  async resolveAppendUploadTarget(actor: UserInfo, id: string, key: string) {
    if (!this.appendCatalogue) throw new NotFoundException();
    return this.appendCatalogue.resolve(actor, id, key);
  }
  async resolveAppendCancellationTarget(
    actor: UserInfo,
    id: string,
    key: string,
  ) {
    if (!this.appendCatalogue) throw new NotFoundException();
    return this.appendCatalogue.cancellationTarget(actor, id, key);
  }
  async knownAppendName(
    actor: UserInfo,
    id: string,
    key: string,
    p: NfsAppendSource,
    name: string,
  ) {
    if (!this.appendCatalogue) throw new NotFoundException();
    return this.appendCatalogue.knownExisting(actor, id, key, p, name);
  }
  async assertAppendWriterReady(
    actor: UserInfo,
    p: NfsAppendSource,
    operationId: string,
  ) {
    if (
      !this.appendCatalogue ||
      this.nfsRegistry.registered(p.identity)?.source.version !== 3
    )
      throw new NotFoundException();
    const ch = await openWriterChannel(p, {
      operationId,
      ownerId: String(actor.userId),
      sourceIdentity: p.identity,
      action: "stage",
    });
    try {
      await assertActiveNfsAppendGeneration(p, ch.generationId);
    } finally {
      ch.close();
    }
  }
  async refreshAfterNfsAppend(
    actor: UserInfo,
    id: string,
    key: string,
    operationId: string,
    protocol: "append-v3" | "append-resumable-v1" = "append-v3",
  ) {
    return (
      this.appendCatalogue?.refreshAfterDone(
        actor,
        id,
        key,
        operationId,
        protocol,
      ) ?? false
    );
  }
  async isNfsLibrary(id: string) {
    requireLibraryId(id);
    const [row] = await this.db.query<{ source_identity: string }[]>(
      "SELECT source_identity FROM external_libraries WHERE id=$1::uuid",
      [id],
    );
    return Boolean(row && isNfsSourceIdentity(row.source_identity));
  }

  private async requireAdmin(actor: UserInfo): Promise<void> {
    const rows = await this.db.query<unknown[]>(
      'SELECT 1 FROM users WHERE id=$1 AND "sessionVersion"=$2 AND "isActive" AND role=$3',
      [actor.userId, actor.sessionVersion, "ADMIN"],
    );
    if (!rows.length) throw new ForbiddenException();
  }

  checkSource(identity: string): LibrarySource {
    const registered = [...this.sources.values()].find(
      (source) => source.identity === identity,
    );
    if (!registered)
      throw new ServiceUnavailableException("External library unavailable");
    try {
      const source = new LibrarySource(registered.binding);
      source.verify();
      return source;
    } catch {
      throw new ServiceUnavailableException("External library unavailable");
    }
  }

  writerEnabled(identity: string): boolean {
    return [...this.sources.values()].some(
      (source) =>
        source.identity === identity && this.writeKeys.has(source.key),
    );
  }

  writer(identity: string): LibraryPublisher {
    const source = [...this.sources.values()].find(
      (item) => item.identity === identity && this.writeKeys.has(item.key),
    );
    if (!source)
      throw new ServiceUnavailableException(
        "External library write mount unavailable",
      );
    return new LibraryPublisher(source);
  }

  async list(actor: UserInfo) {
    if (!this.allSources.length) return [];
    const identities = this.allSources.map(({ identity }) => identity);
    const rows = await this.db.query<LibraryRow[]>(
      "SELECT id,name,source_identity,revision,generation FROM external_libraries WHERE enabled AND management_pending IS NULL AND source_identity = ANY($1::text[]) ORDER BY name,id",
      [identities],
    );
    const result: {
      id: string;
      name: string;
      available: boolean;
      readOnly?: true;
      appendOnly?: true;
    }[] = [];
    const verified = new Map<string, NfsLibraryGeneration>();
    const nfsSignal = AbortSignal.timeout(15_000);
    for (const row of rows) {
      if (isNfsSourceIdentity(row.source_identity)) {
        let baseline: NfsLibraryGeneration;
        try {
          baseline = await this.db.transaction(
            "REPEATABLE READ",
            async (manager) => {
              await assertNfsActor(manager, actor);
              const current = await readNfsGeneration(manager, row.id);
              if (
                current.source_identity !== row.source_identity ||
                !(await readNavigationSnapshot(
                  manager,
                  row.id,
                  String(actor.userId),
                  null,
                  0,
                  1,
                ))
              )
                throw new NotFoundException();
              return current;
            },
          );
        } catch {
          continue;
        }
        let available = true;
        try {
          await this.probeNfs(row.source_identity, nfsSignal);
        } catch {
          available = false;
        }
        try {
          await this.db.transaction(async (manager) => {
            await assertNfsActor(manager, actor);
            await this.assertNfsGeneration(manager, baseline);
          });
        } catch {
          continue;
        }
        verified.set(row.id, baseline);
        result.push({
          id: row.id,
          name: row.name,
          available,
          readOnly: true,
          ...(this.appendCatalogue &&
          this.nfsRegistry.registered(row.source_identity)?.source.version === 3
            ? { appendOnly: true }
            : {}),
        });
        continue;
      }
      const view = await readNavigation(
        this.db,
        row.id,
        String(actor.userId),
        null,
        0,
        1,
      );
      if (!view) continue;
      let available = true;
      try {
        this.checkSource(row.source_identity);
      } catch {
        available = false;
      }
      verified.set(row.id, row);
      result.push({ id: row.id, name: row.name, available });
    }
    if (!result.length) return result;
    // A later probe can outlive an earlier result's ACL. Revalidate ALL
    // candidate shelf rows (including local ones) at one final MVCC cut after
    // remote I/O; no NFS call or local descriptor check in this transaction.
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await assertNfsActor(manager, actor);
      const current = new Map(
        (
          await manager.query<LibraryRow[]>(
            "SELECT id,name,source_identity,revision,generation FROM external_libraries WHERE enabled AND management_pending IS NULL AND id=ANY($1::uuid[])",
            [[...verified.keys()]],
          )
        ).map((row) => [row.id, row]),
      );
      const visible: typeof result = [];
      for (const entry of result) {
        const row = current.get(entry.id);
        if (!row || !sameNfsGeneration(row, verified.get(entry.id)!)) continue;
        if (
          !(await readNavigationSnapshot(
            manager,
            entry.id,
            String(actor.userId),
            null,
            0,
            1,
          ))
        )
          continue;
        visible.push({ ...entry, name: row.name });
      }
      return visible;
    });
  }

  async browse(
    actor: UserInfo,
    id: string,
    parent: string | null,
    offset: number,
  ) {
    const { managementBaseline, ...view } = await this.browseRead(
      actor,
      id,
      parent,
      offset,
    );
    const client = this.managementClient(managementBaseline.source_identity);
    if (!client) return view;
    let context:
      | Awaited<ReturnType<ManagementAdmission["navigationCandidates"]>>
      | undefined;
    try {
      const keys = view.entries.map((e) => e.id);
      context = await this.managementAdmission.navigationCandidates(
        actor,
        id,
        parent,
        keys,
      );
      if (
        context.sourceIdentity !== managementBaseline.source_identity ||
        context.generation !== managementBaseline.generation ||
        context.revision !== managementBaseline.revision
      )
        throw new NotFoundException();
      const replacementAvailable =
        context.managementEnabled && (await client.replacementSupported(true));
      const proof = await client.bind(context);
      if (
        this.managementClient(context.sourceIdentity)?.fingerprint !==
        client.fingerprint
      )
        throw new ServiceUnavailableException();
      const current = await this.managementAdmission.navigationCapabilities(
        actor,
        id,
        parent,
        keys,
        proof,
      );
      const manageable = new Set(current.manageableEntryIds);
      return {
        ...view,
        managementAvailable: true,
        replacementAvailable,
        managementEnabled: current.managementEnabled,
        generation: current.generation,
        revision: current.revision,
        canManage: current.canManage,
        entries: view.entries.map((e) => ({
          ...e,
          canManage: manageable.has(e.id),
        })),
      };
    } catch {
      // The old browse proof predates a potential long network operation.
      // Return it read-only only if its exact auth/index/lifecycle cut survives.
      await this.confirmManagementRead(actor, id, managementBaseline);
      return {
        ...view,
        managementAvailable: false,
        managementEnabled: context?.managementEnabled ?? false,
        canManage: false,
      };
    }
  }

  private async browseRead(
    actor: UserInfo,
    id: string,
    parent: string | null,
    offset: number,
  ) {
    requireLibraryId(id);
    if (!this.allSources.length) throw new NotFoundException();
    if (await this.isNfsLibrary(id)) {
      const { view, baseline, bindings } = await this.db.transaction(
        "REPEATABLE READ",
        async (manager) => {
          await assertNfsActor(manager, actor);
          const baseline = await readNfsGeneration(manager, id);
          const view = await readNavigationSnapshot(
            manager,
            id,
            String(actor.userId),
            parent,
            offset,
          );
          if (!view) throw new NotFoundException();
          const keys =
            parent === null
              ? view.entries.filter((e) => e.kind === "folder").map((e) => e.id)
              : [parent];
          const bindings: NfsNodeBinding[] = [];
          const cut = isNfsAppendSourceIdentity(baseline.source_identity)
            ? await this.nfsRegistry.visibility(
                baseline.source_identity,
                manager,
              )
            : undefined;
          for (const key of keys)
            bindings.push(
              await readNfsBinding(
                manager,
                this.nfsRegistry,
                baseline,
                key,
                "folder",
                cut,
              ),
            );
          return { view, baseline, bindings };
        },
      );
      // One live proof for the opened directory or each independently granted
      // entrypoint. Children are indexed names; opening a child/file rechecks
      // its exact identity and complete ancestry before access to contents.
      const signal = AbortSignal.timeout(15_000);
      if (!bindings.length)
        await this.probeNfs(baseline.source_identity, signal);
      for (const binding of bindings) await this.verifyNfs(binding, signal);
      const currentView = await this.db.transaction(
        isNfsAppendSourceIdentity(baseline.source_identity)
          ? "REPEATABLE READ"
          : "READ COMMITTED",
        async (manager) => {
          await assertNfsActor(manager, actor);
          await this.assertNfsGeneration(manager, baseline);
          if (!isNfsAppendSourceIdentity(baseline.source_identity)) return view;
          // The catalogue is only a cache: after descriptor proof use a single
          // new ACL/generation/pending cut before publishing any indexed names.
          const cut = await this.nfsRegistry.visibility(
            baseline.source_identity,
            manager,
          );
          for (const binding of bindings)
            await this.nfsRegistry.assertVisible(manager, binding, cut);
          const fresh = await readNavigationSnapshot(
            manager,
            id,
            String(actor.userId),
            parent,
            offset,
          );
          if (!fresh) throw new NotFoundException();
          const entries: (typeof fresh.entries)[number][] = [];
          for (const entry of fresh.entries) {
            try {
              await readNfsBinding(
                manager,
                this.nfsRegistry,
                baseline,
                entry.id,
                entry.kind,
                cut,
              );
              entries.push(entry);
            } catch (error) {
              if (!(error instanceof NotFoundException)) throw error;
            }
          }
          // Only bindings actually verified in this request may advertise
          // append permission. A child indexed under a viewed root must be
          // opened before its target capability is shown.
          const allowed = new Set<string>();
          const resumable = new Set<string>();
          if (this.appendCatalogue)
            for (const binding of bindings) {
              if (
                !(await this.appendCatalogue.canAppend(manager, actor, binding))
              )
                continue;
              allowed.add(binding.key);
              const source = this.appendCatalogue.signedTarget(binding);
              if (
                source &&
                captureEnrollmentForSource(
                  source,
                  process.env
                    .HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_CAPTURE_SOURCES,
                )
              )
                resumable.add(binding.key);
            }
          const capabilities = (key: string) => ({
            canAppend: true,
            ...(resumable.has(key) ? { canResumeAppend: true } : {}),
          });
          // Keep the underlying page cursor, even when protected items are omitted.
          return {
            ...fresh,
            ...(parent !== null && allowed.has(parent)
              ? capabilities(parent)
              : {}),
            entries: entries.map((e) =>
              e.kind === "folder" && allowed.has(e.id)
                ? { ...e, ...capabilities(e.id) }
                : e,
            ),
          };
        },
      );
      return {
        ...currentView,
        managementBaseline: baseline,
        readOnly: true,
        canUpload: false,
        canPublish: false,
        entries: currentView.entries.map((entry) =>
          entry.kind === "folder"
            ? { ...entry, canUpload: false, canPublish: false }
            : entry,
        ),
      };
    }
    const view = await readNavigation(
      this.db,
      id,
      String(actor.userId),
      parent,
      offset,
    );
    if (!view) throw new NotFoundException();
    const [library] = await this.db.query<LibraryRow[]>(
      "SELECT source_identity,revision,generation FROM external_libraries WHERE id = $1::uuid AND enabled AND management_pending IS NULL",
      [id],
    );
    if (!library) throw new NotFoundException();
    this.checkSource(library.source_identity);
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await assertNfsActor(manager, actor);
      const [current] = await manager.query<LibraryRow[]>(
        "SELECT id,source_identity,revision,generation FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL FOR SHARE",
        [id],
      );
      if (
        !current ||
        current.revision !== library.revision ||
        current.generation !== library.generation ||
        current.source_identity !== library.source_identity
      )
        throw new NotFoundException();
      const fresh = await readNavigationSnapshot(
        manager,
        id,
        String(actor.userId),
        parent,
        offset,
      );
      if (!fresh) throw new NotFoundException();
      return {
        ...fresh,
        managementBaseline: current,
        canUpload:
          fresh.canUpload && this.writerEnabled(library.source_identity),
      };
    });
  }

  async adminView(actor: UserInfo) {
    await this.requireAdmin(actor);
    let rows = await this.db.query<LibraryRow[]>(
      "SELECT id, name, source_identity, generation, enabled, revision::text, management_enabled, management_pending FROM external_libraries ORDER BY name,id",
    );
    const sources: {
      key: string;
      available: boolean;
      registered: boolean;
      readOnly?: true;
      appendOnly?: true;
    }[] = [];
    const nfsSignal = AbortSignal.timeout(15_000);
    for (const { key, identity } of this.allSources) {
      let available = true;
      const readOnly = isNfsSourceIdentity(identity);
      try {
        if (readOnly) await this.probeNfs(identity, nfsSignal);
        else this.checkSource(identity);
      } catch {
        available = false;
      }
      sources.push({
        key,
        available,
        registered: rows.some((row) => row.source_identity === identity),
        ...(readOnly ? { readOnly: true } : {}),
        ...(this.appendCatalogue &&
        this.nfsRegistry.registered(identity)?.source.version === 3
          ? { appendOnly: true }
          : {}),
      });
    }
    rows = await this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor, true);
      return manager.query<LibraryRow[]>(
        "SELECT id, name, source_identity, generation, enabled, revision::text, management_enabled, management_pending FROM external_libraries ORDER BY name,id",
      );
    });
    const managementAvailable = new Map<
      string,
      { generation: string; revision: string }
    >();
    await Promise.all(
      rows.map(async (row) => {
        const client = this.managementClient(row.source_identity);
        if (
          !client ||
          !row.generation ||
          !sources.find((source) =>
            this.allSources.some(
              (registered) =>
                registered.key === source.key &&
                registered.identity === row.source_identity,
            ),
          )?.available
        )
          return;
        try {
          const context = await this.managementAdmission.adminCandidates(
            actor,
            row.id,
          );
          const proof = await client.bind(context);
          if (
            this.managementClient(context.sourceIdentity)?.fingerprint !==
              client.fingerprint ||
            !proof.nativeIdentity([], context.sourceIdentity, "folder")
          )
            return;
          await this.confirmManagementRead(
            actor,
            row.id,
            {
              source_identity: context.sourceIdentity,
              generation: context.generation,
              revision: context.revision,
            },
            true,
          );
          managementAvailable.set(row.id, {
            generation: context.generation,
            revision: context.revision,
          });
        } catch {
          /* unproved management controls stay unavailable */
        }
      }),
    );
    if (
      managementAvailable.size ||
      rows.some((row) => this.managementClient(row.source_identity))
    ) {
      rows = await this.db.transaction(async (m) => {
        await assertNfsActor(m, actor, true);
        return m.query<LibraryRow[]>(
          "SELECT id,name,source_identity,generation,enabled,revision::text,management_enabled,management_pending FROM external_libraries ORDER BY name,id",
        );
      });
    }
    return {
      sources,
      libraries: rows.map(
        ({
          id,
          name,
          generation,
          source_identity,
          enabled,
          revision,
          management_enabled,
          management_pending,
        }) => ({
          id,
          name,
          enabled: enabled === true,
          managementEnabled: management_enabled === true,
          managementAvailable:
            managementAvailable.get(id)?.generation === generation &&
            managementAvailable.get(id)?.revision === revision &&
            management_pending == null,
          generation,
          managementPending: management_pending != null,
          ...(management_pending
            ? { managementOperationId: management_pending }
            : {}),
          available:
            sources.find((source) =>
              this.allSources.some(
                (registered) =>
                  registered.key === source.key &&
                  registered.identity === source_identity,
              ),
            )?.available ?? false,
          revision,
          indexed: generation !== null,
          scanning: this.scanning.has(id),
          ...(isNfsSourceIdentity(source_identity) ? { readOnly: true } : {}),
          ...(this.appendCatalogue &&
          this.nfsRegistry.registered(source_identity)?.source.version === 3
            ? { appendOnly: true }
            : {}),
        }),
      ),
    };
  }

  async setEnabled(actor: UserInfo, id: string, input: unknown) {
    requireLibraryId(id);
    if (!input || typeof input !== "object" || Array.isArray(input))
      throw new BadRequestException();
    const data = input as Record<string, unknown>;
    if (
      Object.keys(data).length !== 2 ||
      !Object.hasOwn(data, "enabled") ||
      !Object.hasOwn(data, "expectedRevision") ||
      typeof data.enabled !== "boolean" ||
      typeof data.expectedRevision !== "string" ||
      !/^(?:0|[1-9][0-9]{0,18})$/.test(data.expectedRevision) ||
      BigInt(data.expectedRevision) > 9223372036854775807n
    )
      throw new BadRequestException();
    return this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor, true);
      const [row] = await manager.query<LibraryRow[]>(
        "SELECT id,source_identity,enabled,revision::text,management_pending FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
        [id],
      );
      if (!row) throw new NotFoundException();
      if (row.management_pending)
        throw new ConflictException({
          code: "LIBRARY_BUSY",
          message: "Management operation pending",
        });
      if (row.revision !== data.expectedRevision)
        throw new ConflictException({
          code: "LIBRARY_CHANGED",
          message: "External library changed",
        });
      if (row.enabled === data.enabled)
        return { id, enabled: row.enabled, revision: row.revision };
      if (!data.enabled) {
        const [busy] = await manager.query<{ busy: boolean }[]>(
          `SELECT
          EXISTS (SELECT 1 FROM external_library_uploads WHERE library_id=$1::uuid AND state NOT IN ('done','failed'))
          OR EXISTS (SELECT 1 FROM nfs_append_operations WHERE source_identity=$2 AND (phase NOT IN ('done','cancelled') OR claim IS NOT NULL)) AS busy`,
          [id, row.source_identity],
        );
        if (busy?.busy !== false)
          throw new ConflictException({
            code: "LIBRARY_BUSY",
            message: "External library has unfinished uploads",
          });
      }
      const [changed] = await manager.query<
        { enabled: boolean; revision: string }[]
      >(
        "WITH changed AS (UPDATE external_libraries SET enabled=$2,revision=revision+1 WHERE id=$1::uuid RETURNING id,enabled,revision::text) SELECT * FROM changed",
        [id, data.enabled],
      );
      if (!changed) throw new NotFoundException();
      return { id, ...changed };
    });
  }

  async enroll(actor: UserInfo, input: unknown) {
    await this.requireAdmin(actor);
    const { name, sourceKey } = assertEnrollmentInput(input);
    const registered =
      this.sources.get(sourceKey) ?? this.nfsRegistry.sources.get(sourceKey);
    if (!registered) throw new NotFoundException();
    const nfs = isNfsSourceIdentity(registered.identity);
    if (nfs) await this.probeNfs(registered.identity);
    else this.checkSource(registered.identity);
    const id = randomUUID();
    await this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor, true);
      await manager.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        "external-library:" + registered.identity,
      ]);
      const rows = await manager.query<unknown[]>(
        "SELECT id FROM external_libraries WHERE source_identity = $1 LIMIT 1",
        [registered.identity],
      );
      if (rows.length) throw new ConflictException("Source already enrolled");
      await manager.query(
        "INSERT INTO external_libraries(id, name, source_identity) VALUES ($1::uuid, $2, $3)",
        [id, name, registered.identity],
      );
    });
    return { id, name };
  }

  async reindex(actor: UserInfo, id: string) {
    await this.requireAdmin(actor);
    return this.refreshIndex(id, actor);
  }

  async refreshAfterDeposit(id: string): Promise<boolean> {
    try {
      await this.refreshIndex(id);
      return true;
    } catch {
      return false;
    }
  }

  private async refreshIndex(id: string, actor?: UserInfo) {
    requireLibraryId(id);
    if (!this.allSources.length) throw new NotFoundException();
    if (this.scanning.size)
      throw new ConflictException("A library scan is already running");
    this.scanning.add(id);
    try {
      const [row] = await this.db.query<LibraryRow[]>(
        "SELECT id, source_identity, revision, generation, management_pending FROM external_libraries WHERE id=$1::uuid",
        [id],
      );
      if (!row) throw new NotFoundException();
      if (row.management_pending)
        throw new ConflictException({
          code: "LIBRARY_BUSY",
          message: "Management operation pending",
        });
      const nfs = isNfsSourceIdentity(row.source_identity);
      if (nfs) {
        if (!actor) throw new NotFoundException();
        await this.db.transaction((manager) =>
          assertNfsActor(manager, actor, true),
        );
      }
      const signal = AbortSignal.timeout(120_000);
      const append = isNfsAppendSourceIdentity(row.source_identity);
      const store: LibrarySnapshotStore = {
        publish: (libraryId, snapshot) =>
          new SqlLibrarySnapshotStore(
            this.db,
            row,
            actor
              ? async (manager) => {
                  await assertNfsActor(manager, actor, true);
                  if (append)
                    await this.nfsRegistry.assertSnapshotVisible(
                      manager,
                      row.source_identity,
                      snapshot.entries,
                    );
                }
              : undefined,
          ).publish(libraryId, snapshot),
      };
      const scan = nfs
        ? new NfsLibraryScan(
            row.source_identity,
            this.nfsRegistry.client(row.source_identity),
            signal,
            append
              ? { registry: this.nfsRegistry, manager: this.db.manager }
              : undefined,
          )
        : DescriptorLibraryScan.fromSource(
            row.source_identity,
            this.checkSource(row.source_identity),
          );
      try {
        await new LibraryIndexer(store, {
          maxEntries: 50_000,
          maxDepth: 64,
        }).reindex(id, scan, signal);
      } catch {
        throw new ServiceUnavailableException(
          "Library scan stopped; previous index retained",
        );
      }
      return { indexed: true };
    } finally {
      this.scanning.delete(id);
    }
  }

  async adminFolders(
    actor: UserInfo,
    id: string,
    offset: number,
    rawParent?: unknown,
    rawQuery?: unknown,
  ) {
    const { managementBaseline, ...view } = await this.adminFoldersRead(
      actor,
      id,
      offset,
      rawParent,
      rawQuery,
    );
    const client = this.managementClient(managementBaseline.source_identity);
    if (client) {
      try {
        const context = await this.managementAdmission.adminCandidates(
          actor,
          id,
        );
        if (
          context.generation !== managementBaseline.generation ||
          context.revision !== managementBaseline.revision ||
          context.sourceIdentity !== managementBaseline.source_identity
        )
          throw new NotFoundException();
        const proof = await client.bind(context);
        if (
          this.managementClient(context.sourceIdentity)?.fingerprint !==
            client.fingerprint ||
          !proof.nativeIdentity([], context.sourceIdentity, "folder")
        )
          throw new ServiceUnavailableException();
        await this.confirmManagementRead(actor, id, managementBaseline, true);
        return {
          ...view,
          managementAvailable: true,
          managementEnabled: managementBaseline.management_enabled === true,
          generation: context.generation,
          revision: context.revision,
          entries:
            managementBaseline.management_enabled === true
              ? view.entries
              : view.entries.map(({ manageUsers, ...entry }) => {
                  void manageUsers;
                  return entry;
                }),
        };
      } catch {
        await this.confirmManagementRead(actor, id, managementBaseline, true);
      }
    }
    return {
      ...view,
      entries: view.entries.map(({ manageUsers, ...entry }) => {
        void manageUsers;
        return entry;
      }),
      managementAvailable: false,
      managementEnabled: managementBaseline.management_enabled === true,
    };
  }

  private async adminFoldersRead(
    actor: UserInfo,
    id: string,
    offset: number,
    rawParent?: unknown,
    rawQuery?: unknown,
  ) {
    if (
      !Number.isInteger(offset) ||
      offset < 0 ||
      offset > 50_000 ||
      (rawParent !== undefined && rawQuery !== undefined)
    )
      throw new BadRequestException();
    if (
      rawParent !== undefined &&
      (typeof rawParent !== "string" ||
        (rawParent !== "root" && !keyPattern.test(rawParent)))
    )
      throw new BadRequestException();
    if (
      rawQuery !== undefined &&
      (typeof rawQuery !== "string" ||
        !rawQuery.trim() ||
        Array.from(rawQuery).length > 120 ||
        Array.from(rawQuery).some(
          (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
        ))
    )
      throw new BadRequestException();
    const parent = typeof rawParent === "string" ? rawParent : null;
    const query = typeof rawQuery === "string" ? rawQuery.trim() : null;
    await this.requireAdmin(actor);
    requireLibraryId(id);
    if (!this.allSources.length) throw new NotFoundException();
    const [library] = await this.db.query<LibraryRow[]>(
      "SELECT id,source_identity,revision,generation FROM external_libraries WHERE id=$1::uuid",
      [id],
    );
    if (!library) throw new NotFoundException();
    const nfs = isNfsSourceIdentity(library.source_identity);
    if (nfs) await this.probeNfs(library.source_identity);
    else this.checkSource(library.source_identity);
    if (parent && parent !== "root") {
      const match = await this.db.query(
        "SELECT id FROM external_libraries WHERE id=$1::uuid AND generation IS NOT NULL AND ($2=$3 OR EXISTS (SELECT 1 FROM external_library_nodes n WHERE n.library_id=external_libraries.id AND n.generation=external_libraries.generation AND n.kind='folder' AND n.path_key=decode($2,'hex'))) AND revision=$4::bigint",
        [id, parent, libraryPathKey([]), library.revision],
      );
      if (!match.length) throw new NotFoundException();
    }
    const folders = await this.db.query<
      {
        id: string;
        path: string[];
        replaced: boolean;
        hasChildren: boolean;
        identity: string;
        readMode: string | null;
        readUsers: number[] | null;
        uploadUsers: number[] | null;
        publishUsers: number[] | null;
        manageUsers: number[] | null;
      }[]
    >(
      `WITH l AS (SELECT * FROM external_libraries WHERE id=$1::uuid AND generation IS NOT NULL),
      d AS (
        SELECT l.id AS library_id, decode($2,'hex') AS path_key, '{}'::text[] AS path, l.source_identity AS identity, NULL::bytea AS parent_key FROM l
        UNION ALL
        SELECT n.library_id,n.path_key,n.node_path,n.identity,n.parent_key FROM external_library_nodes n JOIN l
          ON n.library_id=l.id AND n.generation=l.generation WHERE n.kind='folder'
      )
      SELECT encode(d.path_key,'hex') AS id,d.path,d.identity,
             EXISTS(SELECT 1 FROM d child WHERE child.parent_key=d.path_key) AS "hasChildren",
             (a.folder_identity IS NOT NULL AND a.folder_identity <> d.identity) AS replaced,
             a.read_mode AS "readMode",a.read_users AS "readUsers",a.upload_users AS "uploadUsers",a.publish_users AS "publishUsers",a.manage_users AS "manageUsers"
      FROM d LEFT JOIN external_library_acl a USING(library_id,path_key)
      WHERE ($4::text IS NULL OR ($4='root' AND (d.parent_key=decode($2,'hex') OR d.parent_key IS NULL))
          OR ($4<>'root' AND encode(d.parent_key,'hex')=$4))
        AND ($5::text IS NULL OR strpos(lower(array_to_string(d.path,'/')),lower($5))>0)
      ORDER BY d.path,d.path_key LIMIT 101 OFFSET $3`,
      [id, libraryPathKey([]), offset, parent, query],
    );
    const entries = nfs
      ? await this.db.transaction(
          isNfsAppendSourceIdentity(library.source_identity)
            ? "REPEATABLE READ"
            : "READ COMMITTED",
          async (manager) => {
            await assertNfsActor(manager, actor, true);
            await this.assertNfsGeneration(manager, library, true);
            if (parent && parent !== "root")
              await readNfsBinding(
                manager,
                this.nfsRegistry,
                library,
                parent,
                "folder",
              );
            if (!isNfsAppendSourceIdentity(library.source_identity))
              return folders.slice(0, 100);
            const cut = await this.nfsRegistry.visibility(
              library.source_identity,
              manager,
            );
            const visible: typeof folders = [];
            for (const folder of folders.slice(0, 100)) {
              try {
                const binding = await readNfsBinding(
                  manager,
                  this.nfsRegistry,
                  library,
                  folder.id,
                  "folder",
                  cut,
                );
                if (binding.identity === folder.identity) {
                  visible.push(folder);
                }
              } catch (error) {
                if (!(error instanceof NotFoundException)) throw error;
              }
            }
            return visible;
          },
        )
      : folders.slice(0, 100);
    let appendTarget: string | undefined;
    if (
      this.appendCatalogue &&
      isNfsAppendSourceIdentity(library.source_identity)
    ) {
      const bound = await this.db.transaction(
        "REPEATABLE READ",
        async (manager) => {
          await assertNfsActor(manager, actor, true);
          await this.assertNfsGeneration(manager, library, true);
          const profile = this.nfsRegistry.source(library.source_identity);
          if (profile.version !== 3) return undefined;
          const key = libraryPathKey([profile.uploadDirectory]);
          if (!entries.some((e) => e.id === key)) return undefined;
          const b = await this.nfsBinding(
            manager,
            id,
            key,
            "folder",
            undefined,
            true,
          );
          return this.appendCatalogue?.signedTarget(b) ? b : undefined;
        },
      );
      if (bound) {
        await this.verifyNfs(bound);
        await this.db.transaction(async (manager) => {
          await assertNfsActor(manager, actor, true);
          await this.assertNfsGeneration(manager, bound.library, true);
          await this.nfsRegistry.assertVisible(manager, bound);
        });
        appendTarget = bound.key;
      }
    }
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await assertNfsActor(manager, actor, true);
      const [current] = await manager.query<LibraryRow[]>(
        "SELECT id,source_identity,revision,generation,management_enabled FROM external_libraries WHERE id=$1::uuid FOR SHARE",
        [id],
      );
      if (!current || !sameNfsGeneration(current, library))
        throw new NotFoundException();
      const cut =
        nfs && isNfsAppendSourceIdentity(library.source_identity)
          ? await this.nfsRegistry.visibility(library.source_identity, manager)
          : undefined;
      if (nfs && parent)
        await readNfsBinding(
          manager,
          this.nfsRegistry,
          current,
          parent === "root" ? libraryPathKey([]) : parent,
          "folder",
          cut,
        );
      const final = [];
      for (const e of entries) {
        let visible = e;
        if (cut) {
          try {
            const binding = await readNfsBinding(
              manager,
              this.nfsRegistry,
              library,
              e.id,
              "folder",
              cut,
            );
            // Advertise children only if one is visible under the same pending-handle cut.
            let hasChildren = false;
            if (e.hasChildren) {
              const children = await manager.query<
                { path: string[]; identity: string }[]
              >(
                "SELECT node_path AS path,identity FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid AND kind='folder' AND parent_key=decode($3,'hex')",
                [id, library.generation, e.id],
              );
              const ancestors = binding.path.length
                ? [...binding.ancestors, binding.identity]
                : [this.nfsRegistry.rootIdentity(library.source_identity)];
              hasChildren = children.some(
                (child) =>
                  child.path.length === binding.path.length + 1 &&
                  binding.path.every((part, i) => child.path[i] === part) &&
                  this.nfsRegistry.visibleNode(
                    library.source_identity,
                    child.path,
                    child.identity,
                    ancestors,
                    "folder",
                    cut,
                  ),
              );
            }
            visible = { ...e, hasChildren };
          } catch (error) {
            if (error instanceof NotFoundException) continue;
            throw error;
          }
        }
        final.push(
          e.id === appendTarget ? { ...visible, appendTarget: true } : visible,
        );
      }
      return {
        entries: final,
        managementBaseline: current,
        nextOffset: folders.length > 100 ? offset + 100 : null,
      };
    });
  }

  async writeFolderPolicy(
    actor: UserInfo,
    id: string,
    folder: string,
    input: unknown,
  ) {
    await this.requireAdmin(actor);
    requireLibraryId(id);
    requireFolderKey(folder);
    if (!this.allSources.length) throw new NotFoundException();
    const data = parseFolderPolicy(input);
    let nfsBinding: NfsNodeBinding | undefined;
    if (await this.isNfsLibrary(id)) {
      if (
        data.publishUsers !== null ||
        (data.uploadUsers !== null && !this.appendCatalogue)
      )
        throw new BadRequestException("NFS library is read-only");
      nfsBinding = await this.db.transaction(
        "REPEATABLE READ",
        async (manager) => {
          await assertNfsActor(manager, actor, true);
          const binding = await this.nfsBinding(
            manager,
            id,
            folder,
            "folder",
            undefined,
            true,
          );
          if (binding.identity !== data.expectedIdentity)
            throw new ConflictException("Folder changed; reload its settings");
          if (
            data.uploadUsers !== null &&
            !this.appendCatalogue?.signedTarget(binding)
          )
            throw new BadRequestException("NFS library is read-only");
          return binding;
        },
      );
      await this.verifyNfs(nfsBinding);
    }
    await this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor, true);
      const [library] = await manager.query<LibraryRow[]>(
        "SELECT id,source_identity,revision,generation,management_pending FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
        [id],
      );
      if (!library?.generation) throw new NotFoundException();
      if (library.management_pending)
        throw new ConflictException({
          code: "LIBRARY_BUSY",
          message: "Management operation pending",
        });
      if (isNfsSourceIdentity(library.source_identity)) {
        if (!nfsBinding || !sameNfsGeneration(library, nfsBinding.library))
          throw new ConflictException("Folder changed; reload its settings");
        await this.nfsRegistry.assertVisible(manager, nfsBinding);
        if (
          data.uploadUsers !== null &&
          !this.appendCatalogue?.signedTarget(nfsBinding)
        )
          throw new BadRequestException("NFS library is read-only");
      } else {
        if (nfsBinding)
          throw new ConflictException("Folder changed; reload its settings");
        this.checkSource(library.source_identity);
      }
      const [entry] =
        folder === libraryPathKey([])
          ? [{ identity: library.source_identity }]
          : await manager.query<{ identity: string }[]>(
              "SELECT identity FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid AND path_key=decode($3,'hex') AND kind='folder'",
              [id, library.generation, folder],
            );
      if (!entry || entry.identity !== data.expectedIdentity)
        throw new ConflictException("Folder changed; reload its settings");
      const userIds = [
        ...new Set([
          ...(data.readUsers ?? []),
          ...(data.uploadUsers ?? []),
          ...(data.publishUsers ?? []),
        ]),
      ];
      const activeUsers = await manager.query<unknown[]>(
        'SELECT id FROM users WHERE "isActive" AND id=ANY($1::int[])',
        [userIds],
      );
      if (activeUsers.length !== userIds.length)
        throw new BadRequestException("Unknown library user");
      await manager.query(
        `INSERT INTO external_library_acl(library_id,path_key,folder_identity,read_mode,read_users,upload_users,publish_users)
          VALUES ($1::uuid,decode($2,'hex'),$3,$4,$5::int[],$6::int[],$7::int[])
          ON CONFLICT(library_id,path_key) DO UPDATE SET folder_identity=excluded.folder_identity,
            read_mode=excluded.read_mode,read_users=excluded.read_users,upload_users=excluded.upload_users,publish_users=excluded.publish_users,
            manage_users=CASE WHEN external_library_acl.folder_identity=excluded.folder_identity THEN external_library_acl.manage_users WHEN external_library_acl.manage_users IS NULL THEN NULL ELSE '{}'::integer[] END`,
        [
          id,
          folder,
          entry.identity,
          data.readMode,
          data.readUsers,
          data.uploadUsers,
          data.publishUsers,
        ],
      );
      await manager.query(
        "UPDATE external_libraries SET revision=revision+1 WHERE id=$1::uuid",
        [id],
      );
    });
    return { saved: true };
  }

  async openDownload(
    actor: UserInfo,
    id: string,
    target: string,
    favoriteVersion?: string,
    nfsVersion?: string,
  ): Promise<PreparedLibraryDownload> {
    if (await this.isNfsLibrary(id))
      return this.openNfsDownload(
        actor,
        id,
        target,
        favoriteVersion,
        nfsVersion,
      );
    if (nfsVersion !== undefined) throw new NotFoundException();
    return this.openAuthorizedDownload(target, () => ({
      actor,
      id,
      favoriteVersion,
    }));
  }

  private async openNfsDownload(
    actor: UserInfo,
    id: string,
    target: string,
    favoriteVersion?: string,
    expectedVersion?: string,
  ): Promise<NfsLibraryDownload> {
    requireFolderKey(target);
    const binding = await this.db.transaction(
      "REPEATABLE READ",
      async (manager) => {
        await assertNfsActor(manager, actor);
        const library = await readNfsGeneration(manager, id);
        const binding = await readNfsBinding(
          manager,
          this.nfsRegistry,
          library,
          target,
          "file",
        );
        const access = await readLibraryAccess(manager, id);
        if (
          !access?.canRead(
            libraryPathKey(binding.path.slice(0, -1)),
            String(actor.userId),
          )
        )
          throw new NotFoundException();
        await this.assertNfsFavorite(manager, actor, binding, favoriteVersion);
        if (
          expectedVersion !== undefined &&
          nfsBindingVersion(binding) !== expectedVersion
        )
          throw new NotFoundException();
        return binding;
      },
    );
    await this.verifyNfs(binding);
    await this.recheckNfs(actor, binding, favoriteVersion);
    const size = Number(binding.size),
      identity = binding.library.source_identity;
    const client = this.nfsRegistry.client(identity);
    let closeSlot: (() => void) | undefined;
    let closed = false;
    return {
      name: binding.path.at(-1)!,
      size,
      identity: binding.identity,
      nfs: {
        version: nfsBindingVersion(binding),
        read: async (offset, length, signal) => {
          if (
            closed ||
            !Number.isSafeInteger(offset) ||
            offset < 0 ||
            !Number.isSafeInteger(length) ||
            length < 1 ||
            length > NFS_READ_LIMIT ||
            offset + length > size
          )
            throw new NotFoundException();
          closeSlot ??= this.nfsRegistry.acquire(identity);
          await this.recheckNfs(actor, binding, favoriteVersion);
          signal?.throwIfAborted();
          const bytes = await nfsIo(
            () =>
              client.read(
                binding.path,
                binding.identity,
                binding.ancestors,
                offset,
                length,
                signal,
              ),
            signal,
          );
          // No transaction was held during NFS. Deny these bytes if the exact
          // generation, ACL revision, account session or favorite changed.
          await this.recheckNfs(actor, binding, favoriteVersion);
          signal?.throwIfAborted();
          if (closed || bytes.length !== length) throw new NotFoundException();
          return bytes;
        },
        close: () => {
          closed = true;
          closeSlot?.();
          closeSlot = undefined;
        },
      },
    };
  }

  async openAuthorizedDownload(
    target: string,
    authorize: (manager: EntityManager) =>
      | {
          actor: UserInfo;
          id: string;
          scopeRoot?: string;
          favoriteVersion?: string;
        }
      | Promise<{
          actor: UserInfo;
          id: string;
          scopeRoot?: string;
          favoriteVersion?: string;
        }>,
  ): Promise<{
    name: string;
    size: number;
    identity: string;
    lease: ExternalReadLease;
  }> {
    requireFolderKey(target);
    if (!this.allSources.length) throw new NotFoundException();
    let lease: ExternalReadLease | undefined;
    try {
      return await this.db.transaction("REPEATABLE READ", async (manager) => {
        const { actor, id, scopeRoot, favoriteVersion } =
          await authorize(manager);
        requireLibraryId(id);
        const actorRows = await manager.query<unknown[]>(
          favoriteVersion === undefined
            ? 'SELECT id FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2'
            : 'SELECT id FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2 AND ($3::boolean OR NOT "legacyAccessRevoked")',
          favoriteVersion === undefined
            ? [actor.userId, actor.sessionVersion]
            : [actor.userId, actor.sessionVersion, Boolean(actor.authFamilyId)],
        );
        if (
          !actorRows.length ||
          (actor.authFamilyId &&
            !(await hasActiveAuthFamily(
              manager,
              actor.userId,
              actor.authFamilyId,
            )))
        )
          throw new NotFoundException();

        const [file] = await manager.query<
          {
            source_identity: string;
            node_path: string[];
            identity: string;
            parent_id: string;
          }[]
        >(
          `SELECT l.source_identity, n.node_path, n.identity, encode(n.parent_key,'hex') AS parent_id
            FROM external_libraries l JOIN external_library_nodes n
              ON n.library_id=l.id AND n.generation=l.generation
            WHERE l.id=$1::uuid AND l.enabled AND l.management_pending IS NULL AND n.path_key=decode($2,'hex') AND n.kind='file' FOR SHARE OF l`,
          [id, target],
        );
        if (file && isNfsSourceIdentity(file.source_identity))
          throw new NotFoundException();
        const access = file && (await readLibraryAccess(manager, id));
        if (!file || !access?.canRead(file.parent_id, String(actor.userId)))
          throw new NotFoundException();
        if (favoriteVersion !== undefined) {
          const identity = externalFavoriteIdentity(
            file.source_identity,
            file.identity,
          );
          const [favorite] = await manager.query<
            { external_identity: string }[]
          >(
            "SELECT external_identity FROM user_favorites WHERE user_id=$1 AND target_key=$2",
            [actor.userId, `l-${id}-${target}`],
          );
          // Проверяется под тем же снимком ACL/индекса, до открытия FD.
          // Даже явно закреплённая заново замена не совпадёт со старой версией.
          if (
            !favorite ||
            favorite.external_identity !== identity ||
            externalFavoriteVersion(identity) !== favoriteVersion
          )
            throw new NotFoundException();
        }
        if (
          scopeRoot !== undefined &&
          !access.canPublishInside(
            scopeRoot,
            file.parent_id,
            String(actor.userId),
          )
        )
          throw new NotFoundException();
        const folders = file.node_path
          .slice(0, -1)
          .map((_, i) => file.node_path.slice(0, i + 1));
        const keys = folders.map(libraryPathKey);
        const binding = await manager.query<{ id: string; identity: string }[]>(
          `SELECT encode(n.path_key,'hex') AS id, n.identity
            FROM external_libraries l JOIN external_library_nodes n
              ON n.library_id=l.id AND n.generation=l.generation
            WHERE l.id=$1::uuid AND n.kind='folder' AND n.path_key=ANY(
              ARRAY(SELECT decode(k,'hex') FROM unnest($2::text[]) k))`,
          [id, keys],
        );
        const expected = new Map(binding.map((row) => [row.id, row.identity]));
        const source = this.checkSource(file.source_identity);
        const verifyParents = () => {
          folders.forEach((path, i) => {
            const directory = source.open(path, "directory");
            try {
              if (
                libraryDescriptorIdentity(
                  fstatSync(directory.fd, { bigint: true }),
                  "folder",
                ) !== expected.get(keys[i]!)
              ) {
                throw new Error("External folder changed");
              }
            } finally {
              directory.close();
            }
          });
        };
        try {
          verifyParents();
          lease = source.open(file.node_path, "file");
          const stat = fstatSync(lease.fd, { bigint: true });
          if (libraryDescriptorIdentity(stat, "file") !== file.identity) {
            throw new Error("External file changed");
          }
          verifyParents();
        } catch {
          throw new ServiceUnavailableException(
            "External library file changed or unavailable",
          );
        }
        const size = Number(fstatSync(lease.fd, { bigint: true }).size);
        if (!Number.isSafeInteger(size) || size < 0)
          throw new ServiceUnavailableException();
        return {
          name: file.node_path.at(-1)!,
          size,
          identity: file.identity,
          lease,
        };
      });
    } catch (error) {
      lease?.close();
      throw error;
    }
  }
}
