import { createHash } from "node:crypto";
import { openSync, readSync, closeSync } from "node:fs";
import { NotFoundException, ServiceUnavailableException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import type { UserInfo } from "../../auth/jwt.strategy";
import { hasActiveAuthFamily } from "../../auth/auth-family";
import { libraryPathKey } from "../library-store";
import type { LibraryScan } from "../library-index";
import { parseNfsReadOnlyProfile } from "./nfs-profile";
import {
  parseNfsAppendProfile,
  type NfsAppendSource,
} from "../nfs-append/nfs-append-profile";
import type { AppendOperationRepository } from "../nfs-append/nfs-append-operations";
import {
  NFS_APPEND_PENDING_READ_LIMIT,
  visibleNfsAppendEntry,
} from "../nfs-append/nfs-append-read-policy";
import {
  type NfsReaderSource,
  readerRoot,
  readerRootIdentity,
  readerParts,
  verifyReaderMount,
  validReaderIdentity,
  appendHandleFromIdentity,
} from "./nfs-reader-profile";
import { NfsReadOnlyWorkerClient } from "./nfs-worker-client";
import { NfsWorkerError } from "./nfs-supervisor";

export const isNfsSourceIdentity = (identity: string) =>
  identity.startsWith("nfs-v1:") || identity.startsWith("nfs-append-v1:");
export const isNfsAppendSourceIdentity = (identity: string) =>
  identity.startsWith("nfs-append-v1:");
const unavailable = () =>
  new ServiceUnavailableException("External NFS library unavailable");
export function readLocalMountInfo(): string {
  // procfs only, no stat/open/read on the NFS mount in the API process.
  const fd = openSync("/proc/self/mountinfo", "r");
  try {
    const data = Buffer.alloc(256 * 1024 + 1);
    let at = 0;
    while (at < data.length) {
      const n = readSync(fd, data, at, data.length - at, null);
      if (!n) break;
      at += n;
    }
    if (at >= data.length) throw unavailable();
    return data.subarray(0, at).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export interface RegisteredNfsLibrary {
  key: string;
  identity: string;
  source: NfsReaderSource;
  client?: NfsReadOnlyWorkerClient;
}
export class NfsLibraryRegistry {
  readonly sources = new Map<string, RegisteredNfsLibrary>();
  private readonly streams = new Map<string, number>();
  private totalStreams = 0;
  constructor(
    input: unknown,
    localKeys: ReadonlySet<string>,
    mountInfo = readLocalMountInfo,
    appendInput?: unknown,
    private readonly operations?: Pick<
      AppendOperationRepository,
      "pendingVisibility"
    >,
  ) {
    function decode(input: unknown): unknown[] {
      if (input === undefined || input === "") return [];
      if (typeof input !== "string" || Buffer.byteLength(input) > 16 * 1024)
        throw Error("Invalid NFS library enrollment");
      let raws: unknown;
      try {
        raws = JSON.parse(input);
      } catch {
        throw Error("Invalid NFS library enrollment");
      }
      if (!Array.isArray(raws)) throw Error("Invalid NFS library enrollment");
      return raws;
    }
    const v2 = decode(input).map((raw) => ({
      raw,
      source: parseNfsReadOnlyProfile(raw),
    }));
    const v3 = decode(appendInput).map((raw) => ({
      raw,
      source: parseNfsAppendProfile(raw),
    }));
    const raws = [...v2, ...v3];
    if (raws.length + localKeys.size > 16 || v3.length > 1)
      throw Error("Invalid NFS library enrollment");
    for (const { source } of v3)
      if (
        v2.some(
          (previous) =>
            previous.source.server === source.server ||
            previous.source.rootHandleSha256 === source.rootHandleSha256 ||
            previous.source.markerSha256 === source.markerSha256,
        )
      )
        throw Error("NFS append projection overlaps read-only source");
    if (!raws.length) return;
    let mount = "";
    try {
      mount = mountInfo();
    } catch {
      /* Offline at startup remains offline. */
    }
    for (const { raw, source } of raws) {
      if (localKeys.has(source.key) || this.sources.has(source.key))
        throw new Error("Duplicate external library source");
      let client: NfsReadOnlyWorkerClient | undefined;
      try {
        const ids = mount
          .split("\n")
          .filter((line) => line.split(" ")[4] === readerRoot(source))
          .map((line) => line.split(" ")[0]);
        if (ids.length !== 1) throw unavailable();
        verifyReaderMount(source, mount, ids[0]);
        // Pin only the exact container mount ID observed at startup. Never
        // adopt a remount or an underlay merely because a path now exists.
        client = new NfsReadOnlyWorkerClient(raw, ids[0]);
      } catch {
        /* valid signed profile, currently offline */
      }
      this.sources.set(
        source.key,
        Object.freeze({
          key: source.key,
          identity: source.identity,
          source,
          client,
        }),
      );
    }
  }
  registered(identity: string) {
    return [...this.sources.values()].find((s) => s.identity === identity);
  }
  client(identity: string): NfsReadOnlyWorkerClient {
    const client = this.registered(identity)?.client;
    if (!client) throw unavailable();
    return client;
  }
  rootIdentity(identity: string) {
    const registered = this.registered(identity);
    if (!registered) throw unavailable();
    return readerRootIdentity(registered.source);
  }
  source(identity: string): NfsReaderSource {
    const source = this.registered(identity)?.source;
    if (!source) throw unavailable();
    return source;
  }
  async visibility(
    identity: string,
    manager: EntityManager,
  ): Promise<AppendVisibilityCut | undefined> {
    const source = this.source(identity);
    if (source.version !== 3) return undefined;
    if (!this.operations) throw unavailable();
    let evidence: Awaited<
      ReturnType<AppendOperationRepository["pendingVisibility"]>
    >;
    try {
      evidence = await this.operations.pendingVisibility(source, manager);
    } catch {
      throw unavailable();
    }
    if (
      evidence.sourceIdentity !== identity ||
      evidence.complete !== true ||
      !Array.isArray(evidence.handles) ||
      evidence.handles.length > NFS_APPEND_PENDING_READ_LIMIT ||
      !evidence.handles.every(
        (h) => typeof h === "string" && /^[a-f0-9]{64}$/.test(h),
      )
    )
      throw unavailable();
    const handles = new Set(evidence.handles);
    if (handles.size !== evidence.handles.length) throw unavailable();
    return { sourceIdentity: identity, handles };
  }
  visibleNode(
    identity: string,
    path: readonly string[],
    nodeIdentity: string,
    ancestors: readonly string[],
    kind: "file" | "folder",
    cut: AppendVisibilityCut | undefined,
  ): boolean {
    const source = this.source(identity);
    if (source.version === 2) return true;
    if (!cut || cut.sourceIdentity !== identity) throw unavailable();
    if (!path.length)
      return (
        kind === "folder" &&
        (nodeIdentity === identity ||
          nodeIdentity === readerRootIdentity(source)) &&
        !ancestors.length &&
        !cut.handles.has(source.rootHandleSha256)
      );
    return visibleAppendNode(source, path, nodeIdentity, ancestors, kind, cut);
  }
  async assertVisible(
    manager: EntityManager,
    binding: NfsNodeBinding,
    cut?: AppendVisibilityCut,
  ): Promise<void> {
    if (!isNfsAppendSourceIdentity(binding.library.source_identity)) return;
    if (
      !this.visibleNode(
        binding.library.source_identity,
        binding.path,
        binding.identity,
        binding.ancestors,
        binding.kind,
        cut ??
          (await this.visibility(binding.library.source_identity, manager)),
      )
    )
      throw new NotFoundException();
  }
  async assertSnapshotVisible(
    manager: EntityManager,
    identity: string,
    entries: import("../library-index").LibrarySnapshot["entries"],
  ): Promise<void> {
    if (!isNfsAppendSourceIdentity(identity)) return;
    const cut = await this.visibility(identity, manager);
    // LibraryIndexer produces parent before child. Cache verified ancestry
    // once per folder rather than re-hashing every path prefix in the SQL txn.
    const folders = new Map<string, readonly string[]>([
      ["[]", [this.rootIdentity(identity)]],
    ]);
    for (const entry of entries) {
      const ancestors = folders.get(JSON.stringify(entry.path.slice(0, -1)));
      if (
        !ancestors ||
        !this.visibleNode(
          identity,
          entry.path,
          entry.identity,
          ancestors,
          entry.kind,
          cut,
        )
      )
        throw unavailable();
      if (entry.kind === "folder")
        folders.set(JSON.stringify(entry.path), [...ancestors, entry.identity]);
    }
  }
  acquire(identity: string): () => void {
    this.client(identity);
    const count = this.streams.get(identity) ?? 0;
    if (this.totalStreams >= 8 || count >= 2) throw unavailable();
    this.totalStreams++;
    this.streams.set(identity, count + 1);
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.totalStreams--;
      const left = this.streams.get(identity)! - 1;
      if (left) this.streams.set(identity, left);
      else this.streams.delete(identity);
    };
  }
}

export interface AppendVisibilityCut {
  readonly sourceIdentity: string;
  readonly handles: ReadonlySet<string>;
}
function visibleAppendNode(
  source: NfsAppendSource,
  path: readonly string[],
  identity: string,
  ancestors: readonly string[],
  kind: "file" | "folder",
  cut: AppendVisibilityCut,
): boolean {
  try {
    const handleSha256 = appendHandleFromIdentity(identity);
    const ancestorHandles = ancestors.map(appendHandleFromIdentity);
    // Evaluate the existing fail-closed policy with the complete cut's
    // relevant handles. This avoids rebuilding a 50k-element set for every
    // file in a 50k-entry scan. Only exact handle intersections can deny.
    const handles = [
      ...new Set(
        [handleSha256, ...ancestorHandles].filter((h) => cut.handles.has(h)),
      ),
    ];
    return visibleNfsAppendEntry(
      source,
      {
        parts: [...path],
        ancestorHandles,
        handleSha256,
        type: kind === "file" ? "file" : "directory",
        nlink: kind === "file" ? 1 : 2,
      },
      { sourceIdentity: cut.sourceIdentity, complete: true, handles },
    );
  } catch {
    return false;
  }
}
/** Short bounded contention retry only. Never retry a failed live identity,
 * timeout, or incomplete read. Worker occupancy survives hard-NFS deadline. */
export async function nfsIo<T>(
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const end = Date.now() + 3000;
  for (;;) {
    signal?.throwIfAborted();
    try {
      return await action();
    } catch (error) {
      if (
        !(error instanceof NfsWorkerError) ||
        error.code !== "NFS_BUSY" ||
        Date.now() + 100 >= end
      )
        throw unavailable();
      await new Promise<void>((resolve, reject) => {
        const done = () => {
          signal?.removeEventListener("abort", aborted);
          resolve();
        };
        const timer = setTimeout(done, 100);
        const aborted = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", aborted);
          reject(unavailable());
        };
        signal?.addEventListener("abort", aborted, { once: true });
        if (signal?.aborted) aborted();
      });
    }
  }
}

export interface NfsLibraryGeneration {
  id: string;
  source_identity: string;
  revision: string;
  generation: string | null;
}
export interface NfsNodeBinding {
  library: NfsLibraryGeneration;
  key: string;
  kind: "file" | "folder";
  path: string[];
  identity: string;
  ancestors: string[];
  size: string | null;
}
export async function assertNfsActor(
  manager: EntityManager,
  actor: UserInfo,
  admin = false,
) {
  // Auth family inspection is protected by the same short owner lock as revoke.
  await manager.query("SET LOCAL lock_timeout='1500ms'");
  await manager.query("SET LOCAL statement_timeout='2500ms'");
  const rows = await manager.query<unknown[]>(
    'SELECT id FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2 AND ($3::boolean OR NOT "legacyAccessRevoked") AND (NOT $4::boolean OR role=\'ADMIN\') FOR SHARE',
    [actor.userId, actor.sessionVersion, Boolean(actor.authFamilyId), admin],
  );
  if (
    !rows.length ||
    (actor.authFamilyId &&
      !(await hasActiveAuthFamily(manager, actor.userId, actor.authFamilyId)))
  )
    throw new NotFoundException();
}
export async function readNfsGeneration(
  manager: EntityManager,
  id: string,
  lock = false,
  allowDisabled = false,
): Promise<NfsLibraryGeneration> {
  const [library] = await manager.query<NfsLibraryGeneration[]>(
    `SELECT id,source_identity,revision,generation FROM external_libraries WHERE id=$1::uuid ${allowDisabled ? "" : "AND enabled AND management_pending IS NULL"} ${lock ? "FOR SHARE" : ""}`,
    [id],
  );
  if (!library || !isNfsSourceIdentity(library.source_identity))
    throw new NotFoundException();
  return library;
}
export function sameNfsGeneration(
  left: NfsLibraryGeneration,
  right: NfsLibraryGeneration,
) {
  return (
    left.id === right.id &&
    left.source_identity === right.source_identity &&
    left.revision === right.revision &&
    left.generation === right.generation
  );
}
export async function readNfsBinding(
  manager: EntityManager,
  registry: NfsLibraryRegistry,
  library: NfsLibraryGeneration,
  key: string,
  expectedKind?: "file" | "folder",
  cut?: AppendVisibilityCut,
): Promise<NfsNodeBinding> {
  if (!library.generation || !/^[a-f0-9]{64}$/.test(key))
    throw new NotFoundException();
  const source = registry.source(library.source_identity);
  const root = registry.rootIdentity(library.source_identity);
  if (key === libraryPathKey([])) {
    if (expectedKind === "file") throw new NotFoundException();
    const binding: NfsNodeBinding = {
      library,
      key,
      kind: "folder",
      path: [],
      identity: library.source_identity,
      ancestors: [],
      size: null,
    };
    await registry.assertVisible(manager, binding, cut);
    return binding;
  }
  const [row] = await manager.query<
    {
      node_path: string[];
      identity: string;
      kind: "file" | "folder";
      bytes: string | null;
      parent_id: string;
    }[]
  >(
    `SELECT node_path,identity,kind,bytes::text,encode(parent_key,'hex') AS parent_id FROM external_library_nodes
     WHERE library_id=$1::uuid AND generation=$2::uuid AND path_key=decode($3,'hex')`,
    [library.id, library.generation, key],
  );
  if (
    !row ||
    (expectedKind && row.kind !== expectedKind) ||
    !validReaderIdentity(source, row.identity)
  )
    throw new NotFoundException();
  const path = readerParts(source, row.node_path);
  if (
    libraryPathKey(path) !== key ||
    row.parent_id !== libraryPathKey(path.slice(0, -1))
  )
    throw new NotFoundException();
  const prefixes = path.slice(0, -1).map((_, i) => path.slice(0, i + 1));
  const keys = prefixes.map(libraryPathKey);
  const rows = keys.length
    ? await manager.query<
        {
          path_key: string;
          parent_key: string;
          node_path: string[];
          identity: string;
        }[]
      >(
        `SELECT encode(path_key,'hex') AS path_key,encode(parent_key,'hex') AS parent_key,node_path,identity
       FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid AND kind='folder' AND path_key=ANY($3::bytea[])`,
        [
          library.id,
          library.generation,
          keys.map((k) => Buffer.from(k, "hex")),
        ],
      )
    : [];
  const byKey = new Map(rows.map((n) => [n.path_key, n]));
  const ancestors = [
    root,
    ...prefixes.map((prefix, i) => {
      const parent = byKey.get(keys[i]);
      if (
        !parent ||
        !validReaderIdentity(source, parent.identity) ||
        JSON.stringify(parent.node_path) !== JSON.stringify(prefix) ||
        parent.parent_key !== (i === 0 ? libraryPathKey([]) : keys[i - 1])
      )
        throw new NotFoundException();
      return parent.identity;
    }),
  ];
  const size = row.kind === "file" ? Number(row.bytes) : null;
  if (
    row.kind === "file" &&
    (!Number.isSafeInteger(size) ||
      size === null ||
      size < 0 ||
      String(size) !== row.bytes)
  )
    throw new NotFoundException();
  const binding: NfsNodeBinding = {
    library,
    key,
    kind: row.kind,
    path,
    identity: row.identity,
    ancestors,
    size: row.bytes,
  };
  await registry.assertVisible(manager, binding, cut);
  return binding;
}

export async function verifyNfsBinding(
  registry: NfsLibraryRegistry,
  binding: NfsNodeBinding,
  signal?: AbortSignal,
) {
  const client = registry.client(binding.library.source_identity);
  if (!binding.path.length) {
    await nfsIo(() => client.probe(signal), signal);
    return;
  }
  const observed = await nfsIo(
    () =>
      client.inspect(
        binding.path,
        binding.kind === "folder" ? "directory" : "file",
        signal,
      ),
    signal,
  );
  if (
    observed.identity !== binding.identity ||
    JSON.stringify(observed.ancestors) !== JSON.stringify(binding.ancestors) ||
    (binding.kind === "file" && observed.size !== binding.size)
  )
    throw unavailable();
}
export function nfsBindingVersion(binding: NfsNodeBinding) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        binding.library.id,
        binding.library.source_identity,
        binding.library.revision,
        binding.library.generation,
        binding.key,
        binding.kind,
        binding.identity,
        binding.ancestors,
        binding.size,
      ]),
    )
    .digest("hex");
}

export class NfsLibraryScan implements LibraryScan {
  private readonly folders = new Map<
    string,
    { identity: string; ancestors: readonly string[] }
  >();
  constructor(
    readonly sourceIdentity: string,
    private readonly client: NfsReadOnlyWorkerClient,
    private readonly signal?: AbortSignal,
    private readonly projection?: {
      registry: NfsLibraryRegistry;
      manager: EntityManager;
    },
  ) {
    this.folders.set("[]", { identity: client.rootIdentity, ancestors: [] });
  }
  async verify() {
    await nfsIo(() => this.client.probe(this.signal), this.signal);
  }
  async *children(
    path: readonly string[],
    signal?: AbortSignal,
  ): ReturnType<LibraryScan["children"]> {
    const key = JSON.stringify(path);
    const folder = this.folders.get(key);
    if (!folder) throw unavailable();
    this.folders.delete(key);
    let offset = 0,
      version: string | null = null;
    do {
      const page = await nfsIo(
        () =>
          this.client.list(
            path,
            folder.identity,
            folder.ancestors,
            offset,
            version,
            signal,
          ),
        signal,
      );
      version = page.directoryVersion;
      // Post-I/O cut; the child never reads PostgreSQL while touching NFS.
      const cut = await this.projection?.registry.visibility(
        this.sourceIdentity,
        this.projection.manager,
      );
      for (const item of page.entries) {
        signal?.throwIfAborted();
        if (
          this.projection &&
          !this.projection.registry.visibleNode(
            this.sourceIdentity,
            [...path, item.name],
            item.identity,
            [...folder.ancestors, folder.identity],
            item.kind === "file" ? "file" : "folder",
            cut,
          )
        )
          continue;
        if (item.kind === "directory") {
          this.folders.set(JSON.stringify([...path, item.name]), {
            identity: item.identity,
            ancestors: [...folder.ancestors, folder.identity],
          });
          yield { name: item.name, kind: "folder", identity: item.identity };
        } else {
          const size = Number(item.size);
          if (
            !Number.isSafeInteger(size) ||
            size < 0 ||
            String(size) !== item.size
          )
            throw unavailable();
          yield {
            name: item.name,
            kind: "file",
            identity: item.identity,
            size,
          };
        }
      }
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    } while (true);
  }
}
