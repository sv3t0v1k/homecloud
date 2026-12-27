import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { DataSource, EntityManager } from "typeorm";
import type { UserInfo } from "../../auth/jwt.strategy";
import {
  requireSsdUpdateAdmission,
  SSD_UPDATE_ADMISSION_LOCK_KEY,
} from "../../uploads/ssd-update-admission";
import { assertNfsActor } from "../nfs/nfs-library-adapter";
import { externalLibraryId } from "../library-navigation";
import {
  libraryPathKey,
  readLibraryAccess,
  SqlLibrarySnapshotStore,
} from "../library-store";
import type { LibrarySnapshot } from "../library-index";

export type Operation = "mkdir" | "move" | "trash" | "restore" | "replace";
export interface ManagementInput {
  operationId: string;
  operation: Operation;
  expectedGeneration: string;
  sourceId?: string;
  destinationFolderId?: string;
  name?: string;
  trashId?: string;
  contentBytes?: number;
  contentSha256?: string;
}
export interface AuthorityRequest {
  operationId: string;
  operation: Operation;
  source: string[] | null;
  destination: string[] | null;
  expectedSource: string | null;
  expectedSourceParent: string | null;
  expectedDestinationParent: string | null;
  generation: string;
  revision: string;
  trashId: string | null;
  contentBytes?: number;
  contentSha256?: string;
}
export interface AuthorityReceipt {
  operationId: string;
  state: "done" | "conflict" | "ambiguous" | "rejected" | "pending";
  identity: string | null;
}
/** Only the trusted host transport, never an HTTP body, constructs a proof.
 * Must use independently verified descriptor mapping at the enrolled source.
 * NFS client inode numbers are NOT native NAS identities. No default mapper.
 */
export interface VerifiedManagementCapability {
  libraryId: string;
  sourceIdentity: string;
  revision: string;
  generation: string;
  verifiedAt: number;
  exclusive: true;
  replacementSupported?: true;
  nativeIdentity(
    path: readonly string[],
    catalogueIdentity: string,
    kind: "file" | "folder",
  ): string | undefined;
}
export interface ManagementBindingCandidate {
  path: string[];
  catalogueIdentity: string;
  kind: "file" | "folder";
}
export interface ManagementBindingContext {
  libraryId: string;
  sourceIdentity: string;
  revision: string;
  generation: string;
  candidates: ManagementBindingCandidate[];
  alreadyReserved: boolean;
}
type Library = {
  id: string;
  source_identity: string;
  generation: string | null;
  revision: string;
  enabled: boolean;
  management_enabled: boolean;
  management_pending: string | null;
};
type Node = {
  path: string[];
  kind: "file" | "folder";
  identity: string;
  bytes: string | null;
  key: string;
  nativeIdentity?: string;
};
export type Capture = {
  operation_id: string;
  library_id: string;
  owner_id: number;
  source_identity: string;
  client_input: ManagementInput;
  request: AuthorityRequest;
  authority_fingerprint: string;
  phase: "active" | "cancelled" | "finished";
};
type Journal = {
  operation_id: string;
  library_id: string;
  source_identity: string;
  owner_id: number;
  generation: string;
  revision: string;
  operation: Operation;
  request: AuthorityRequest;
  client_input: ManagementInput;
  source_catalogue_identity: string | null;
  source_parent_catalogue_identity: string | null;
  source_catalogue_snapshot: Node[] | null;
  phase: "reserved" | "ambiguous" | "reconciled" | "rejected";
  result_identity: string | null;
  receipt: AuthorityReceipt | null;
};
const key = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const native =
  /^native-v1:(?:0|[1-9][0-9]{0,20}):(?:0|[1-9][0-9]{0,20}):[1-9][0-9]{0,20}:[1-9][0-9]{0,24}$/;
const root = libraryPathKey([]);
function denied(): never {
  throw new NotFoundException();
}
function busy(): never {
  throw new ConflictException({
    code: "LIBRARY_BUSY",
    message: "Management or delivery operation unresolved",
  });
}
function changed(): never {
  throw new ConflictException({
    code: "LIBRARY_CHANGED",
    message: "Library generation, policy or identity changed",
  });
}
const samePath = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);
const inside = (path: readonly string[], prefix: readonly string[]) =>
  path.length >= prefix.length && prefix.every((x, i) => x === path[i]);
function validName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) > 0 &&
    Buffer.byteLength(value) <= 255 &&
    value !== "." &&
    value !== ".." &&
    !value.startsWith(".homecloud") &&
    !value.startsWith(".hc-") &&
    Array.from(value).every(
      (c) =>
        c !== "/" &&
        c !== "\\" &&
        c.charCodeAt(0) >= 32 &&
        c.charCodeAt(0) !== 127,
    )
  );
}
function safePath(path: unknown): path is string[] {
  return (
    Array.isArray(path) &&
    path.length <= 64 &&
    path.every(validName) &&
    Buffer.byteLength(JSON.stringify(path)) <= 16384
  );
}
function parse(input: unknown): ManagementInput {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new BadRequestException();
  const o = input as Record<string, unknown>,
    op = o.operation;
  const fields: Record<Operation, string[]> = {
    mkdir: ["destinationFolderId", "name"],
    move: ["sourceId", "destinationFolderId", "name"],
    trash: ["sourceId"],
    restore: ["trashId", "destinationFolderId", "name"],
    replace: ["sourceId", "contentBytes", "contentSha256"],
  };
  if (typeof op !== "string" || !Object.hasOwn(fields, op))
    throw new BadRequestException();
  const allowed = [
    "operationId",
    "operation",
    "expectedGeneration",
    ...fields[op as Operation],
  ];
  if (
    Object.keys(o).length !== allowed.length ||
    allowed.some((k) => !Object.hasOwn(o, k)) ||
    typeof o.operationId !== "string" ||
    !uuid.test(o.operationId) ||
    typeof o.expectedGeneration !== "string" ||
    !uuid.test(o.expectedGeneration) ||
    (o.sourceId !== undefined &&
      (typeof o.sourceId !== "string" ||
        !key.test(o.sourceId) ||
        o.sourceId === root)) ||
    (o.destinationFolderId !== undefined &&
      (typeof o.destinationFolderId !== "string" ||
        !key.test(o.destinationFolderId))) ||
    (o.trashId !== undefined &&
      (typeof o.trashId !== "string" || !uuid.test(o.trashId))) ||
    (o.name !== undefined && !validName(o.name)) ||
    (op === "replace" &&
      (typeof o.contentBytes !== "number" ||
        !Number.isSafeInteger(o.contentBytes) ||
        o.contentBytes < 0 ||
        typeof o.contentSha256 !== "string" ||
        !key.test(o.contentSha256))) ||
    fields[op as Operation].some((k) => o[k] === undefined || o[k] === null)
  )
    throw new BadRequestException();
  return o as unknown as ManagementInput;
}
function verifyCapability(row: Library, cap?: VerifiedManagementCapability) {
  if (
    !cap ||
    cap.exclusive !== true ||
    typeof cap.nativeIdentity !== "function" ||
    cap.libraryId !== row.id ||
    cap.sourceIdentity !== row.source_identity ||
    cap.generation !== row.generation ||
    cap.revision !== row.revision ||
    !Number.isSafeInteger(cap.verifiedAt) ||
    Date.now() - cap.verifiedAt > 10_000 ||
    cap.verifiedAt > Date.now()
  )
    throw new ServiceUnavailableException({
      code: "LIBRARY_AUTHORITY_UNAVAILABLE",
      message: "Verified exclusive management authority unavailable",
    });
  return cap;
}
function nativeOf(cap: VerifiedManagementCapability, node: Node): string {
  const identity = cap.nativeIdentity(node.path, node.identity, node.kind);
  if (typeof identity !== "string" || !native.test(identity)) denied();
  return identity;
}
async function lockLibrary(
  manager: EntityManager,
  id: string,
): Promise<Library> {
  const [row] = await manager.query<Library[]>(
    "SELECT id,source_identity,generation,revision::text,enabled,management_enabled,management_pending FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
    [id],
  );
  if (!row || !row.generation) denied();
  return row;
}
async function existingBusy(manager: EntityManager, row: Library) {
  const [state] = await manager.query<{ busy: boolean }[]>(
    `SELECT
    EXISTS(SELECT 1 FROM external_library_uploads WHERE library_id=$1::uuid AND state NOT IN ('done','failed'))
    OR EXISTS(SELECT 1 FROM nfs_append_operations WHERE source_identity=$2 AND (phase NOT IN ('done','cancelled') OR claim IS NOT NULL))
    OR EXISTS(SELECT 1 FROM external_library_management_operations WHERE library_id=$1::uuid AND phase IN ('reserved','ambiguous')) AS busy`,
    [row.id, row.source_identity],
  );
  if (state?.busy !== false) busy();
}
async function catalogue(
  manager: EntityManager,
  row: Library,
): Promise<Map<string, Node>> {
  const nodes = await manager.query<Node[]>(
    `SELECT encode(path_key,'hex') AS key,node_path AS path,kind,identity,bytes::text FROM external_library_nodes
    WHERE library_id=$1::uuid AND generation=$2::uuid LIMIT 50001`,
    [row.id, row.generation],
  );
  if (nodes.length > 50_000) denied();
  const result = new Map<string, Node>([
    [
      root,
      {
        key: root,
        path: [],
        kind: "folder",
        identity: row.source_identity,
        bytes: null,
      },
    ],
  ]);
  for (const node of nodes) {
    // The full index must still be a bounded path graph from trusted scan.
    if (
      !safePath(node.path) ||
      !node.path.length ||
      node.key !== libraryPathKey(node.path) ||
      result.has(node.key)
    )
      denied();
    result.set(node.key, node);
  }
  for (const node of nodes)
    if (result.get(libraryPathKey(node.path.slice(0, -1)))?.kind !== "folder")
      denied();
  return result;
}
function folder(nodes: Map<string, Node>, id: string): Node {
  const n = nodes.get(id);
  if (n?.kind !== "folder") denied();
  return n;
}
function noAclRows(manager: EntityManager, id: string, keys: string[]) {
  return manager.query(
    "SELECT 1 FROM external_library_acl WHERE library_id=$1::uuid AND path_key=ANY($2::bytea[]) LIMIT 1",
    [id, keys.map((k) => Buffer.from(k, "hex"))],
  );
}
async function journal(
  manager: EntityManager,
  id: string,
): Promise<Journal | undefined> {
  return (
    await manager.query<Journal[]>(
      "SELECT * FROM external_library_management_operations WHERE operation_id=$1::uuid",
      [id],
    )
  )[0];
}
// A transaction advisory lock serializes the operation UUID across both the
// positive journal and the negative admission table, even across libraries.
// A hash collision merely serializes unrelated UUIDs; identity remains exact.
async function lockOperation(m: EntityManager, operationId: string) {
  await m.query(
    "SELECT pg_advisory_xact_lock(hashtextextended($1::text,58391273))",
    [operationId],
  );
}
async function refusal(m: EntityManager, operationId: string) {
  return (
    await m.query<{ library_id: string; owner_id: number }[]>(
      "SELECT library_id,owner_id FROM external_library_management_refusals WHERE operation_id=$1::uuid",
      [operationId],
    )
  )[0];
}
function trashIdentity(op: Journal): string | null {
  return op.operation === "replace"
    ? op.request.expectedSource
    : op.result_identity;
}
function canonical(o: ManagementInput) {
  return JSON.stringify([
    o.operationId,
    o.operation,
    o.expectedGeneration,
    o.sourceId ?? null,
    o.destinationFolderId ?? null,
    o.name ?? null,
    o.trashId ?? null,
    o.contentBytes ?? null,
    o.contentSha256 ?? null,
  ]);
}

/** DB-only coordinator. Does not dispatch, expose an HTTP endpoint or infer a capability. */
export class ManagementAdmission {
  constructor(private readonly db: DataSource) {}
  private async prepare(
    m: EntityManager,
    row: Library,
    actor: UserInfo,
    data: ManagementInput,
  ) {
    const id = row.id;
    await existingBusy(m, row);
    const acl = await readLibraryAccess(m, id);
    if (!acl) denied();
    const nodes = await catalogue(m, row);
    const user = String(actor.userId);
    let src: Node | undefined,
      parent: Node | undefined,
      dest: Node | undefined,
      oldTrash: Journal | undefined;
    const subtree: Node[] = [];
    if (data.sourceId) {
      src = nodes.get(data.sourceId);
      if (!src || !src.path.length) denied();
      parent = folder(nodes, libraryPathKey(src.path.slice(0, -1)));
      if (
        !acl.canManage(parent.key, user) ||
        (src.kind === "folder" &&
          !acl.canManageSubtree(src.key, parent.key, user))
      )
        denied();
      for (const n of nodes.values())
        if (inside(n.path, src.path)) subtree.push(n);
      subtree.sort((a, b) => a.path.length - b.path.length);
      if (
        await noAclRows(
          m,
          id,
          subtree.map((n) => n.key),
        ).then((r) => r.length)
      )
        denied();
    }
    if (data.operation === "replace") {
      if (!src || src.kind !== "file" || !parent) denied();
      dest = parent;
    }
    if (data.destinationFolderId) {
      dest = folder(nodes, data.destinationFolderId);
      if (!acl.canManage(dest.key, user)) denied();
    }
    if (data.operation === "restore") {
      oldTrash = await journal(m, data.trashId!);
      if (
        !oldTrash ||
        oldTrash.library_id !== id ||
        oldTrash.source_identity !== row.source_identity ||
        !["trash", "replace"].includes(oldTrash.operation) ||
        oldTrash.phase !== "reconciled" ||
        !trashIdentity(oldTrash) ||
        !native.test(trashIdentity(oldTrash)!) ||
        !oldTrash.request.source ||
        !oldTrash.source_catalogue_snapshot?.length ||
        !dest ||
        !samePath(dest.path, oldTrash.request.source.slice(0, -1)) ||
        dest.identity !== oldTrash.source_parent_catalogue_identity
      )
        denied();
      const restored = await m.query(
        "SELECT 1 FROM external_library_management_operations WHERE library_id=$1::uuid AND operation='restore' AND phase='reconciled' AND request->>'trashId'=$2 LIMIT 1",
        [id, data.trashId],
      );
      if (restored.length) denied();
    }
    if (
      src &&
      dest &&
      (!parent ||
        !acl.samePolicy(parent.key, dest.key) ||
        inside(dest.path, src.path) ||
        (src.kind === "folder" &&
          !acl.canManageSubtree(src.key, dest.key, user)))
    )
      denied();
    const destination =
      data.operation === "replace"
        ? src!.path
        : dest
          ? [...dest.path, data.name!]
          : null;
    if (
      destination &&
      (!safePath(destination) ||
        (data.operation !== "replace" &&
          nodes.has(libraryPathKey(destination))))
    )
      throw new ConflictException({
        code: "NAME_EXISTS",
        message: "Destination already exists",
      });
    if (destination) {
      const original = src?.path ?? oldTrash?.request.source;
      const mapped = (oldTrash?.source_catalogue_snapshot ?? subtree).map((n) =>
        libraryPathKey([
          ...destination,
          ...n.path.slice(original?.length ?? 0),
        ]),
      );
      if (
        (await noAclRows(m, id, [libraryPathKey(destination), ...mapped]))
          .length
      )
        denied();
    }
    return { src, parent, dest, oldTrash, subtree, destination };
  }

  private context(
    row: Library,
    nodes: readonly Node[],
    alreadyReserved = false,
  ): ManagementBindingContext {
    if (!row.generation) denied();
    const candidates = [...new Map(nodes.map((n) => [n.key, n])).values()].map(
      (n) => ({ path: n.path, catalogueIdentity: n.identity, kind: n.kind }),
    );
    if (
      candidates.length > 50_001 ||
      Buffer.byteLength(JSON.stringify(candidates)) > 24 * 1024 * 1024
    )
      denied();
    return {
      libraryId: row.id,
      sourceIdentity: row.source_identity,
      revision: row.revision,
      generation: row.generation,
      candidates,
      alreadyReserved,
    };
  }
  async preflight(
    actor: UserInfo,
    id: string,
    input: unknown,
  ): Promise<ManagementBindingContext> {
    if (!externalLibraryId.test(id)) denied();
    const data = parse(input);
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      await requireSsdUpdateAdmission(m);
      const row = await lockLibrary(m, id);
      await lockOperation(m, data.operationId);
      const refused = await refusal(m, data.operationId);
      if (refused) {
        if (refused.library_id !== id || refused.owner_id !== actor.userId)
          denied();
        return this.context(row, [], true);
      }
      const prior = await journal(m, data.operationId);
      if (prior) {
        if (
          prior.library_id !== id ||
          prior.owner_id !== actor.userId ||
          canonical(prior.client_input) !== canonical(data)
        )
          denied();
        return this.context(row, [], true);
      }
      if (!row.enabled || !row.management_enabled) denied();
      if (row.management_pending) busy();
      if (row.generation !== data.expectedGeneration) changed();
      const { parent, dest, subtree } = await this.prepare(m, row, actor, data);
      return this.context(row, [
        ...subtree,
        ...(parent ? [parent] : []),
        ...(dest ? [dest] : []),
      ]);
    });
  }
  /** Administrator binding candidate for enrollment or an explicit ACL edit. */
  async adminCandidates(
    actor: UserInfo,
    id: string,
    folderId = root,
  ): Promise<ManagementBindingContext> {
    if (!externalLibraryId.test(id) || !key.test(folderId)) denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor, true);
      const row = await lockLibrary(m, id);
      if (row.management_pending) busy();
      return this.context(row, [folder(await catalogue(m, row), folderId)]);
    });
  }
  /** Internal post-authority candidate projection, not a user endpoint. */
  async reconciliationCandidates(
    id: string,
    receipt: AuthorityReceipt,
    snapshot: LibrarySnapshot,
  ): Promise<ManagementBindingContext> {
    if (
      !externalLibraryId.test(id) ||
      !receipt ||
      !uuid.test(receipt.operationId) ||
      !["done", "conflict", "ambiguous", "rejected", "pending"].includes(
        receipt.state,
      )
    )
      denied();
    return this.db.transaction(async (m) => {
      const row = await lockLibrary(m, id),
        op = await journal(m, receipt.operationId);
      if (
        !op ||
        op.library_id !== id ||
        op.source_identity !== row.source_identity ||
        row.management_pending !== op.operation_id ||
        op.phase === "reconciled" ||
        op.phase === "rejected"
      )
        denied();
      if (
        row.revision !== op.revision ||
        row.generation !== op.generation ||
        snapshot.sourceIdentity !== row.source_identity ||
        snapshot.entries.length > 50_000
      )
        changed();
      const rootNode: Node = {
        key: root,
        path: [],
        kind: "folder",
        identity: row.source_identity,
        bytes: null,
      };
      if (receipt.state !== "done") return this.context(row, [rootNode]);
      const request = op.request,
        destination = request.destination;
      const parent = (destination ?? request.source)?.slice(0, -1);
      const nodes: Node[] = [rootNode];
      // Only request expected destination nodes, not arbitrary paths inserted
      // by the first scan. Full unrelated-catalogue comparison occurs later.
      const expected = new Set<string>();
      if (destination) {
        expected.add(libraryPathKey(destination));
        const first = op.source_catalogue_snapshot?.[0];
        if (first)
          for (const n of op.source_catalogue_snapshot ?? [])
            expected.add(
              libraryPathKey([
                ...destination,
                ...n.path.slice(first.path.length),
              ]),
            );
      }
      if (parent?.length) expected.add(libraryPathKey(parent));
      if (request.source && request.source.length > 1)
        expected.add(libraryPathKey(request.source.slice(0, -1)));
      for (const entry of snapshot.entries) {
        if (!safePath(entry.path) || !entry.path.length) changed();
        const key = libraryPathKey(entry.path);
        if (expected.has(key))
          nodes.push({
            key,
            path: [...entry.path],
            identity: entry.identity,
            kind: entry.kind,
            bytes: entry.kind === "file" ? String(entry.size) : null,
          });
      }
      if (nodes.length !== expected.size + 1) changed();
      return this.context(row, nodes);
    });
  }
  async captureForActor(actor: UserInfo, id: string, operationId: string) {
    if (!externalLibraryId.test(id) || !uuid.test(operationId)) denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      const row = await lockLibrary(m, id);
      await lockOperation(m, operationId);
      const [capture] = await m.query<Capture[]>(
        "SELECT * FROM external_library_replacement_captures WHERE operation_id=$1 AND library_id=$2 AND owner_id=$3",
        [operationId, id, actor.userId],
      );
      if (!capture || capture.source_identity !== row.source_identity) denied();
      return {
        capture,
        generation: row.generation,
        enabled: row.enabled && row.management_enabled,
        operation: await journal(m, operationId),
      };
    });
  }
  async openCapture(
    actor: UserInfo,
    id: string,
    input: unknown,
    capability: VerifiedManagementCapability,
    fingerprint: string,
  ) {
    if (!externalLibraryId.test(id) || !key.test(fingerprint)) denied();
    const data = parse(input);
    if (data.operation !== "replace") denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      await requireSsdUpdateAdmission(m);
      // Serialize owner capture admission across different libraries.
      await m.query("SELECT pg_advisory_xact_lock(194721, $1::integer)", [
        actor.userId,
      ]);
      const row = await lockLibrary(m, id);
      await lockOperation(m, data.operationId);
      const [prior] = await m.query<Capture[]>(
        "SELECT * FROM external_library_replacement_captures WHERE operation_id=$1",
        [data.operationId],
      );
      if (prior) {
        if (
          prior.library_id !== id ||
          prior.owner_id !== actor.userId ||
          prior.authority_fingerprint !== fingerprint ||
          prior.source_identity !== row.source_identity ||
          canonical(prior.client_input) !== canonical(data)
        )
          denied();
        return prior;
      }
      if (
        (await journal(m, data.operationId)) ||
        (await refusal(m, data.operationId))
      )
        denied();
      if (
        !row.enabled ||
        !row.management_enabled ||
        row.generation !== data.expectedGeneration
      )
        changed();
      const cap = verifyCapability(row, capability);
      if (cap.replacementSupported !== true) denied();
      const { src, parent, dest, destination } = await this.prepare(
        m,
        row,
        actor,
        data,
      );
      if (!src || !parent || !dest) denied();
      const [counts] = await m.query<{ owner: number; source: number }[]>(
        `SELECT count(*) FILTER(WHERE owner_id=$1)::int owner,count(*) FILTER(WHERE source_identity=$2)::int source FROM external_library_replacement_captures WHERE phase='active'`,
        [actor.userId, row.source_identity],
      );
      if (!counts || counts.owner >= 2 || counts.source >= 8) busy();
      const request: AuthorityRequest = {
        operationId: data.operationId,
        operation: "replace",
        source: src.path,
        destination,
        expectedSource: nativeOf(cap, src),
        expectedSourceParent: nativeOf(cap, parent),
        expectedDestinationParent: nativeOf(cap, dest),
        generation: row.generation!,
        revision: row.revision,
        trashId: null,
        contentBytes: data.contentBytes!,
        contentSha256: data.contentSha256!,
      };
      const [record] = await m.query<Capture[]>(
        `INSERT INTO external_library_replacement_captures(operation_id,library_id,owner_id,source_identity,client_input,request,authority_fingerprint) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb,$7) RETURNING *`,
        [
          data.operationId,
          id,
          actor.userId,
          row.source_identity,
          JSON.stringify(data),
          JSON.stringify(request),
          fingerprint,
        ],
      );
      return record;
    });
  }
  async authorizeCapture(
    actor: UserInfo,
    id: string,
    capture: Capture,
    cap: VerifiedManagementCapability,
  ) {
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      await requireSsdUpdateAdmission(m);
      const row = await lockLibrary(m, id);
      await lockOperation(m, capture.operation_id);
      const [current] = await m.query<Capture[]>(
        "SELECT * FROM external_library_replacement_captures WHERE operation_id=$1",
        [capture.operation_id],
      );
      if (
        !current ||
        current.phase !== "active" ||
        current.owner_id !== actor.userId ||
        current.library_id !== id ||
        current.source_identity !== row.source_identity ||
        current.authority_fingerprint !== capture.authority_fingerprint ||
        !row.enabled ||
        !row.management_enabled
      )
        denied();
      const proof = verifyCapability(row, cap);
      const { src, parent, dest } = await this.prepare(m, row, actor, {
        ...current.client_input,
        expectedGeneration: row.generation!,
      });
      if (
        !src ||
        !parent ||
        !dest ||
        !samePath(src.path, current.request.source ?? []) ||
        nativeOf(proof, src) !== current.request.expectedSource ||
        nativeOf(proof, parent) !== current.request.expectedSourceParent ||
        nativeOf(proof, dest) !== current.request.expectedDestinationParent
      )
        changed();
    });
  }
  async touchCapture(
    capture: Capture,
    phase: "active" | "cancelled" | "finished" = "active",
  ) {
    await this.db.query(
      "UPDATE external_library_replacement_captures SET phase=$2,updated_at=now() WHERE operation_id=$1 AND phase='active' AND authority_fingerprint=$3",
      [capture.operation_id, phase, capture.authority_fingerprint],
    );
  }
  async expiredCaptures(): Promise<Capture[]> {
    return this.db.query(
      "SELECT c.* FROM external_library_replacement_captures c WHERE c.phase='active' AND (c.updated_at<now()-interval '24 hours' OR EXISTS(SELECT 1 FROM external_library_management_operations o WHERE o.operation_id=c.operation_id AND o.phase IN ('reconciled','rejected'))) AND NOT EXISTS(SELECT 1 FROM external_library_management_operations o WHERE o.operation_id=c.operation_id AND o.phase IN ('reserved','ambiguous')) ORDER BY c.updated_at LIMIT 32",
    );
  }

  async reserve(
    actor: UserInfo,
    id: string,
    input: unknown,
    capability?: VerifiedManagementCapability,
    capture?: Capture,
  ) {
    if (!externalLibraryId.test(id)) denied();
    const data = parse(input);
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      await requireSsdUpdateAdmission(m);
      const row = await lockLibrary(m, id);
      await lockOperation(m, data.operationId);
      const refused = await refusal(m, data.operationId);
      if (refused) {
        if (refused.library_id !== id || refused.owner_id !== actor.userId)
          denied();
        return { request: null, operation: undefined };
      }
      const prior = await journal(m, data.operationId);
      if (prior) {
        if (
          prior.library_id !== id ||
          prior.owner_id !== actor.userId ||
          canonical(prior.client_input) !== canonical(data)
        )
          denied();
        // Inspect only. NEVER redispatch a previously reserved request.
        return { request: null, operation: prior };
      }
      if (!row.enabled || !row.management_enabled) denied();
      if (row.management_pending) busy();
      if (row.generation !== data.expectedGeneration) changed();
      const cap = verifyCapability(row, capability);
      const [session] = await m.query<Capture[]>(
        "SELECT * FROM external_library_replacement_captures WHERE operation_id=$1 FOR UPDATE",
        [data.operationId],
      );
      if (capture) {
        if (
          data.operation !== "replace" ||
          cap.replacementSupported !== true ||
          !session ||
          session.phase !== "active" ||
          session.library_id !== id ||
          session.owner_id !== actor.userId ||
          session.authority_fingerprint !== capture.authority_fingerprint ||
          session.source_identity !== row.source_identity
        )
          denied();
      } else if (
        session ||
        (data.operation === "replace" && cap.replacementSupported !== true)
      )
        denied();
      const { src, parent, dest, oldTrash, subtree, destination } =
        await this.prepare(m, row, actor, data);
      if (
        oldTrash &&
        (!dest || nativeOf(cap, dest) !== oldTrash.request.expectedSourceParent)
      )
        denied();
      const request: AuthorityRequest = {
        operationId: data.operationId,
        operation: data.operation,
        source: src?.path ?? null,
        destination,
        expectedSource: src
          ? nativeOf(cap, src)
          : oldTrash
            ? trashIdentity(oldTrash)
            : null,
        expectedSourceParent: parent ? nativeOf(cap, parent) : null,
        expectedDestinationParent: dest ? nativeOf(cap, dest) : null,
        generation: row.generation!,
        revision: row.revision,
        trashId: data.trashId ?? null,
        ...(data.operation === "replace"
          ? {
              contentBytes: data.contentBytes!,
              contentSha256: data.contentSha256!,
            }
          : {}),
      };
      if (capture) {
        if (data.operation !== "replace") denied();
        // Compare every immutable native field. Generation/revision are
        // refreshed because unrelated index/namespace changes are allowed.
        const immutable = (value: AuthorityRequest) =>
          Object.entries(value)
            .filter(([field]) => field !== "generation" && field !== "revision")
            .sort(([a], [b]) => a.localeCompare(b));
        if (
          JSON.stringify(immutable(capture.request)) !==
          JSON.stringify(immutable(request))
        )
          changed();
      }
      const recorded =
        oldTrash?.source_catalogue_snapshot ??
        subtree.map((n) => ({ ...n, nativeIdentity: nativeOf(cap, n) }));
      if (
        new Set(recorded.map((n) => n.nativeIdentity)).size !== recorded.length
      )
        denied();
      if (Buffer.byteLength(JSON.stringify(recorded)) > 24 * 1024 * 1024)
        denied();
      await m.query(
        `INSERT INTO external_library_management_operations(operation_id,library_id,source_identity,owner_id,generation,revision,operation,request,client_input,source_catalogue_identity,source_parent_catalogue_identity,source_catalogue_snapshot)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb)`,
        [
          data.operationId,
          id,
          row.source_identity,
          actor.userId,
          row.generation,
          row.revision,
          data.operation,
          JSON.stringify(request),
          JSON.stringify(data),
          src?.identity ?? oldTrash?.source_catalogue_identity ?? null,
          parent?.identity ??
            oldTrash?.source_parent_catalogue_identity ??
            null,
          JSON.stringify(recorded),
        ],
      );
      await m.query(
        "UPDATE external_libraries SET management_pending=$2 WHERE id=$1::uuid",
        [id, data.operationId],
      );
      return { request, operation: await journal(m, data.operationId) };
    });
  }

  /** Reauthorize after all bytes are staged. Only the bounded native commit
   * runs while the fresh owner/library locks are held; never a body upload. */
  async commitReplacement(
    actor: UserInfo,
    id: string,
    request: AuthorityRequest,
    commit: () => Promise<AuthorityReceipt>,
  ) {
    if (
      request.operation !== "replace" ||
      !uuid.test(request.operationId) ||
      !externalLibraryId.test(id)
    )
      denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      await requireSsdUpdateAdmission(m);
      const row = await lockLibrary(m, id);
      await lockOperation(m, request.operationId);
      const op = await journal(m, request.operationId);
      if (
        !op ||
        op.phase !== "reserved" ||
        op.operation !== "replace" ||
        op.owner_id !== actor.userId ||
        op.library_id !== id ||
        op.source_identity !== row.source_identity ||
        row.management_pending !== op.operation_id ||
        row.generation !== op.generation ||
        row.revision !== op.revision ||
        !row.enabled ||
        !row.management_enabled
      )
        denied();
      const exact = await m.query(
        "SELECT 1 FROM external_library_management_operations WHERE operation_id=$1 AND request=$2::jsonb",
        [request.operationId, JSON.stringify(request)],
      );
      if (
        !exact.length ||
        !request.source ||
        !request.destination ||
        !samePath(request.source, request.destination)
      )
        denied();
      const access = await readLibraryAccess(m, id, request.operationId);
      if (
        !access?.canManage(
          libraryPathKey(request.source.slice(0, -1)),
          String(actor.userId),
        )
      )
        denied();
      const [current] = await m.query<{ identity: string; kind: string }[]>(
        "SELECT identity,kind FROM external_library_nodes WHERE library_id=$1 AND generation=$2 AND path_key=decode($3,'hex')",
        [id, row.generation, libraryPathKey(request.source)],
      );
      if (
        !current ||
        current.kind !== "file" ||
        current.identity !== op.source_catalogue_identity
      )
        changed();
      return commit();
    });
  }

  /** Internal status authority; the public route projects only opaque state.
   * Check current manage/read ACL even during exact pending fence. */
  async ownerOperation(actor: UserInfo, id: string, operationId: string) {
    if (!externalLibraryId.test(id) || !uuid.test(operationId)) denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      // Status/recovery is available during manual upload pause. Only a new
      // tombstone needs a shared updater fence, not a transfer admission.
      const row = await lockLibrary(m, id);
      await lockOperation(m, operationId);
      const op = await journal(m, operationId);
      const refused = await refusal(m, operationId);
      if (!op) {
        // A resumable capture is not a namespace operation yet. Its own
        // status API owns the durable pointer; generic status must never
        // create a negative tombstone for it (including a guessed UUID).
        const captures = await m.query(
          "SELECT 1 FROM external_library_replacement_captures WHERE operation_id=$1",
          [operationId],
        );
        if (captures.length) denied();
        if (
          refused &&
          (refused.library_id !== id || refused.owner_id !== actor.userId)
        )
          denied();
        if (
          !row.enabled ||
          !row.management_enabled ||
          row.management_pending ||
          !row.generation
        )
          denied();
        const access = await readLibraryAccess(m, id);
        const nodes = await catalogue(m, row);
        if (
          !access ||
          ![...nodes.values()].some(
            (n) =>
              n.kind === "folder" &&
              access.canManage(n.key, String(actor.userId)),
          )
        )
          denied();
        if (!refused) {
          const [fence] = await m.query<{ acquired: boolean }[]>(
            "SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS acquired",
            [SSD_UPDATE_ADMISSION_LOCK_KEY],
          );
          if (fence?.acquired !== true)
            throw new ServiceUnavailableException(
              "Management receipt unavailable during update",
            );
          await m.query(
            "INSERT INTO external_library_management_refusals(operation_id,library_id,owner_id) VALUES($1,$2,$3)",
            [operationId, id, actor.userId],
          );
        }
        return {
          operationId,
          state: "rejected" as const,
          request: null,
          sourceIdentity: row.source_identity,
          generation: row.generation,
          revision: row.revision,
        };
      }
      if (refused) denied();
      if (
        op.library_id !== id ||
        op.owner_id !== actor.userId ||
        row.source_identity !== op.source_identity ||
        !row.enabled ||
        !row.management_enabled
      )
        denied();
      const pending = row.management_pending === op.operation_id;
      if (row.management_pending && !pending) denied();
      const access = await readLibraryAccess(
        m,
        id,
        pending ? op.operation_id : undefined,
      );
      if (!access) denied();
      for (const path of [op.request.source, op.request.destination]) {
        if (
          path &&
          !access.canManage(
            libraryPathKey(path.slice(0, -1)),
            String(actor.userId),
          )
        )
          denied();
      }
      return {
        operationId,
        state: op.phase,
        request: op.request,
        sourceIdentity: op.source_identity,
        generation: row.generation!,
        revision: row.revision,
      };
    });
  }
  async adminRecoveryOperation(
    actor: UserInfo,
    id: string,
    operationId: string,
    requirePending = true,
  ) {
    if (!externalLibraryId.test(id) || !uuid.test(operationId)) denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor, true);
      const row = await lockLibrary(m, id),
        op = await journal(m, operationId);
      if (
        !op ||
        op.library_id !== id ||
        op.source_identity !== row.source_identity ||
        (requirePending && row.management_pending !== operationId) ||
        (!requirePending &&
          row.management_pending !== operationId &&
          op.phase !== "reconciled" &&
          op.phase !== "rejected")
      )
        denied();
      return {
        operationId,
        state: op.phase,
        request: op.request,
        sourceIdentity: op.source_identity,
      };
    });
  }
  async status(actor: UserInfo, id: string, operationId: string) {
    const { state } = await this.ownerOperation(actor, id, operationId);
    return { operationId, state };
  }

  /** Authorized visible page only; no client-supplied path. Management on a
   * folder entry is conservatively denied if the subtree carries explicit ACL. */
  async navigationCandidates(
    actor: UserInfo,
    id: string,
    parent: string | null,
    entryIds: readonly string[],
  ) {
    if (
      !externalLibraryId.test(id) ||
      (parent !== null && !key.test(parent)) ||
      entryIds.length > 100 ||
      entryIds.some((k) => !key.test(k)) ||
      new Set(entryIds).size !== entryIds.length
    )
      denied();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      const row = await lockLibrary(m, id),
        access = await readLibraryAccess(m, id);
      if (!access || !row.enabled || row.management_pending) denied();
      const nodes = await catalogue(m, row),
        user = String(actor.userId);
      const candidates = [folder(nodes, root)];
      const eligible = new Set<string>();
      const current = parent === null ? undefined : folder(nodes, parent);
      if (current && !access.canRead(current.key, user)) denied();
      const entryPoints =
        parent === null ? new Set(access.entryPoints(user)) : undefined;
      const aclRows = row.management_enabled
        ? await m.query<{ key: string }[]>(
            "SELECT encode(path_key,'hex') AS key FROM external_library_acl WHERE library_id=$1",
            [id],
          )
        : [];
      const explicit = new Set(aclRows.map((r) => r.key));
      const canManage =
        current !== undefined &&
        row.management_enabled &&
        access.canManage(current.key, user);
      if (canManage && current) candidates.push(current);
      for (const entry of entryIds) {
        const node = nodes.get(entry);
        if (!node) denied();
        const actualParent = libraryPathKey(node.path.slice(0, -1));
        if (entryPoints) {
          if (node.kind !== "folder" || !entryPoints.has(entry)) denied();
        } else if (
          actualParent !== parent ||
          (node.kind === "folder" && !access.canRead(entry, user))
        )
          denied();
        if (
          !row.management_enabled ||
          entry === root ||
          !access.canManage(actualParent, user)
        )
          continue;
        if (
          node.kind === "folder" &&
          (!access.canManageSubtree(entry, actualParent, user) ||
            [...nodes.values()].some(
              (n) => inside(n.path, node.path) && explicit.has(n.key),
            ))
        )
          continue;
        candidates.push(node);
        eligible.add(entry);
      }
      return {
        ...this.context(row, candidates),
        managementEnabled: row.management_enabled,
        canManage,
        manageableEntryIds: [...eligible],
      };
    });
  }
  async navigationCapabilities(
    actor: UserInfo,
    id: string,
    parent: string | null,
    entryIds: readonly string[],
    capability: VerifiedManagementCapability,
  ) {
    const current = await this.navigationCandidates(
      actor,
      id,
      parent,
      entryIds,
    );
    if (
      capability.libraryId !== current.libraryId ||
      capability.sourceIdentity !== current.sourceIdentity ||
      capability.revision !== current.revision ||
      capability.generation !== current.generation ||
      capability.exclusive !== true ||
      Date.now() - capability.verifiedAt > 10_000 ||
      capability.verifiedAt > Date.now()
    )
      changed();
    if (
      current.candidates.some((n) => {
        const proof = capability.nativeIdentity(
          n.path,
          n.catalogueIdentity,
          n.kind,
        );
        return typeof proof !== "string" || !native.test(proof);
      })
    )
      denied();
    return current;
  }
  private async trashRecords(
    m: EntityManager,
    row: Library,
    actor: UserInfo,
    offset: number,
  ) {
    if (!row.enabled || !row.management_enabled || row.management_pending)
      denied();
    const acl = await readLibraryAccess(m, row.id);
    if (!acl) denied();
    const nodes = await catalogue(m, row);
    const user = String(actor.userId);
    // Apply the current ACL and catalogue identity before paging. Do not expose
    // offsets/counts based on inaccessible journal records.
    const parents = [...nodes.values()].filter(
      (parent) =>
        parent.kind === "folder" &&
        acl.canManage(parent.key, user) &&
        parent.path.every((_, i) =>
          acl.canRead(libraryPathKey(parent.path.slice(0, i)), user),
        ),
    );
    const records = await m.query<(Journal & { completed_at: Date })[]>(
      `SELECT t.* FROM external_library_management_operations t
       JOIN jsonb_to_recordset($2::jsonb) AS p(path jsonb,identity text)
         ON p.path=(t.request->'source') - (-1) AND p.identity=t.source_parent_catalogue_identity
       WHERE t.library_id=$1 AND t.operation IN ('trash','replace') AND t.phase='reconciled'
         AND t.source_identity=$4 AND jsonb_typeof(t.request->'source')='array'
         AND NOT EXISTS(SELECT 1 FROM external_library_management_operations r WHERE r.library_id=t.library_id AND r.operation='restore' AND r.phase='reconciled' AND r.request->>'trashId'=t.operation_id::text)
       ORDER BY t.completed_at DESC,t.operation_id LIMIT 101 OFFSET $3`,
      [
        row.id,
        JSON.stringify(
          parents.map((parent) => ({
            path: parent.path,
            identity: parent.identity,
          })),
        ),
        offset,
        row.source_identity,
      ],
    );
    const nextOffset = records.length > 100 ? offset + 100 : null;
    return {
      nextOffset,
      records: records.slice(0, 100).flatMap((op) => {
        const path = op.request.source;
        if (!path?.length || !safePath(path)) return [];
        const parent = nodes.get(libraryPathKey(path.slice(0, -1)));
        if (
          !parent ||
          parent.kind !== "folder" ||
          parent.identity !== op.source_parent_catalogue_identity ||
          !acl.canManage(parent.key, user) ||
          !parent.path.every((_, i) =>
            acl.canRead(libraryPathKey(parent.path.slice(0, i)), user),
          )
        )
          return [];
        return [{ op, parent, path }];
      }),
    };
  }
  async trashCandidates(
    actor: UserInfo,
    id: string,
    offset = 0,
  ): Promise<ManagementBindingContext> {
    if (!externalLibraryId.test(id)) denied();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483500)
      throw new BadRequestException("Invalid offset");
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      const row = await lockLibrary(m, id);
      const page = await this.trashRecords(m, row, actor, offset);
      return this.context(
        row,
        page.records.map((r) => r.parent),
      );
    });
  }
  async listTrash(
    actor: UserInfo,
    id: string,
    capability?: VerifiedManagementCapability,
    offset = 0,
  ) {
    if (!externalLibraryId.test(id)) denied();
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 2147483500)
      throw new BadRequestException("Invalid offset");
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor);
      const row = await lockLibrary(m, id),
        cap = verifyCapability(row, capability);
      const page = await this.trashRecords(m, row, actor, offset);
      return {
        nextOffset: page.nextOffset,
        entries: page.records.flatMap(({ op, parent, path }) =>
          cap.nativeIdentity(parent.path, parent.identity, "folder") ===
          op.request.expectedSourceParent
            ? [
                {
                  trashId: op.operation_id,
                  name: path.at(-1),
                  path,
                  destinationFolderId: parent.key,
                  kind: op.source_catalogue_snapshot?.[0]?.kind ?? "file",
                  trashedAt: op.completed_at,
                },
              ]
            : [],
        ),
      };
    });
  }

  /** Explicit internal administrator enrollment. No capability means no setting.
   * Existing writers must be disabled/coordinated by the verified host proof. */
  async configure(
    actor: UserInfo,
    id: string,
    input: {
      enabled: boolean;
      expectedRevision: string;
      expectedGeneration: string;
    },
    capability?: VerifiedManagementCapability,
  ) {
    if (
      !externalLibraryId.test(id) ||
      !input ||
      typeof input !== "object" ||
      Object.keys(input).length !== 3 ||
      typeof input.enabled !== "boolean" ||
      typeof input.expectedRevision !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(input.expectedRevision) ||
      !uuid.test(input.expectedGeneration)
    )
      throw new BadRequestException();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor, true);
      const row = await lockLibrary(m, id);
      if (row.management_pending) busy();
      if (
        row.revision !== input.expectedRevision ||
        row.generation !== input.expectedGeneration
      )
        changed();
      if (input.enabled) verifyCapability(row, capability);
      await existingBusy(m, row);
      if (row.management_enabled !== input.enabled)
        await m.query(
          "UPDATE external_libraries SET management_enabled=$2,revision=revision+1 WHERE id=$1",
          [id, input.enabled],
        );
      return { id, enabled: input.enabled };
    });
  }
  async setManagePolicy(
    actor: UserInfo,
    id: string,
    folderId: string,
    input: {
      expectedIdentity: string;
      expectedRevision: string;
      expectedGeneration: string;
      manageUsers: number[] | null;
    },
    capability?: VerifiedManagementCapability,
  ) {
    if (
      !externalLibraryId.test(id) ||
      !key.test(folderId) ||
      !input ||
      typeof input !== "object" ||
      Object.keys(input).length !== 4 ||
      typeof input.expectedIdentity !== "string" ||
      !input.expectedIdentity ||
      input.expectedIdentity.length > 240 ||
      typeof input.expectedRevision !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(input.expectedRevision) ||
      !uuid.test(input.expectedGeneration) ||
      (input.manageUsers !== null &&
        (!Array.isArray(input.manageUsers) ||
          input.manageUsers.length > 1000 ||
          input.manageUsers.some(
            (n) => !Number.isSafeInteger(n) || n <= 0 || n > 2147483647,
          )))
    )
      throw new BadRequestException();
    return this.db.transaction(async (m) => {
      await assertNfsActor(m, actor, true);
      const row = await lockLibrary(m, id);
      if (row.management_pending) busy();
      if (!row.management_enabled) denied();
      if (
        row.revision !== input.expectedRevision ||
        row.generation !== input.expectedGeneration
      )
        changed();
      const cap = verifyCapability(row, capability);
      const node = folder(await catalogue(m, row), folderId);
      if (node.identity !== input.expectedIdentity) changed();
      nativeOf(cap, node);
      const users =
        input.manageUsers === null ? null : [...new Set(input.manageUsers)];
      if (
        users?.length &&
        (
          await m.query(
            'SELECT id FROM users WHERE "isActive" AND id=ANY($1::int[])',
            [users],
          )
        ).length !== users.length
      )
        throw new BadRequestException();
      const [old] = await m.query<{ folder_identity: string }[]>(
        "SELECT folder_identity FROM external_library_acl WHERE library_id=$1 AND path_key=decode($2,'hex')",
        [id, folderId],
      );
      if (old && old.folder_identity !== node.identity) changed();
      await m.query(
        `INSERT INTO external_library_acl(library_id,path_key,folder_identity,manage_users) VALUES($1,decode($2,'hex'),$3,$4::int[])
        ON CONFLICT(library_id,path_key) DO UPDATE SET manage_users=excluded.manage_users`,
        [id, folderId, node.identity, users],
      );
      await m.query(
        "UPDATE external_libraries SET revision=revision+1 WHERE id=$1",
        [id],
      );
      return { saved: true };
    });
  }

  /** Receipt is trusted only via the authenticated authority transport. Do not
   * call this from an unverified endpoint or without a *fresh* indexed scan.
   * Unknown/divergent outcomes retain the fence; no automatic replay. */
  async reconcile(
    id: string,
    receipt: AuthorityReceipt,
    snapshot: LibrarySnapshot,
    capability?: VerifiedManagementCapability,
  ) {
    if (
      !externalLibraryId.test(id) ||
      !receipt ||
      !uuid.test(receipt.operationId) ||
      !["done", "conflict", "ambiguous", "rejected", "pending"].includes(
        receipt.state,
      )
    )
      denied();
    return this.db.transaction(async (m) => {
      const row = await lockLibrary(m, id),
        op = await journal(m, receipt.operationId);
      if (
        !op ||
        op.library_id !== id ||
        op.source_identity !== row.source_identity
      )
        denied();
      if (
        row.management_pending !== op.operation_id ||
        op.phase === "reconciled" ||
        op.phase === "rejected"
      )
        denied();
      if (row.revision !== op.revision || row.generation !== op.generation)
        changed();
      const cap = verifyCapability(row, capability);
      if (receipt.state === "pending" || receipt.state === "ambiguous") {
        await m.query(
          "UPDATE external_library_management_operations SET phase='ambiguous' WHERE operation_id=$1",
          [receipt.operationId],
        );
        return { state: "ambiguous" };
      }
      if (
        snapshot.sourceIdentity !== row.source_identity ||
        snapshot.entries.length > 50_000
      )
        changed();
      const current = await catalogue(m, row);
      current.delete(root);
      const expected = new Map(current),
        actual = new Map<string, Node>();
      const request = op.request;
      for (const entry of snapshot.entries) {
        if (!safePath(entry.path) || !entry.path.length) changed();
        const k = libraryPathKey(entry.path);
        if (actual.has(k)) changed();
        actual.set(k, {
          key: k,
          path: [...entry.path],
          kind: entry.kind,
          identity: entry.identity,
          bytes: entry.kind === "file" ? String(entry.size) : null,
        });
      }
      if (receipt.state === "done") {
        const parentPath = (request.destination ?? request.source)?.slice(
          0,
          -1,
        );
        const parent = parentPath?.length
          ? actual.get(libraryPathKey(parentPath))
          : {
              key: root,
              path: [],
              kind: "folder" as const,
              identity: row.source_identity,
              bytes: null,
            };
        if (
          !parent ||
          parent.kind !== "folder" ||
          nativeOf(cap, parent) !==
            (request.destination
              ? request.expectedDestinationParent
              : request.expectedSourceParent)
        )
          changed();
        if (request.source && request.destination) {
          const oldParent =
            request.source.length > 1
              ? actual.get(libraryPathKey(request.source.slice(0, -1)))
              : {
                  key: root,
                  path: [],
                  kind: "folder" as const,
                  identity: row.source_identity,
                  bytes: null,
                };
          if (
            !oldParent ||
            oldParent.kind !== "folder" ||
            nativeOf(cap, oldParent) !== request.expectedSourceParent
          )
            changed();
        }
        if (
          typeof receipt.identity !== "string" ||
          !native.test(receipt.identity)
        )
          changed();
        if (
          request.expectedSource &&
          (op.operation === "replace"
            ? receipt.identity === request.expectedSource
            : receipt.identity !== request.expectedSource)
        )
          changed();
        if (request.source)
          for (const [k, n] of expected)
            if (inside(n.path, request.source)) expected.delete(k);
        if (request.destination) {
          const dst = actual.get(libraryPathKey(request.destination));
          if (!dst || nativeOf(cap, dst) !== receipt.identity) changed();
          if (op.operation === "replace") {
            if (
              dst.kind !== "file" ||
              dst.bytes !== String(request.contentBytes) ||
              dst.identity === op.source_catalogue_identity ||
              !request.source ||
              !samePath(request.source, request.destination)
            )
              changed();
            expected.set(dst.key, dst);
          } else if (op.operation === "mkdir") {
            if (dst.kind !== "folder") changed();
            expected.set(dst.key, dst);
          } else {
            const source = op.source_catalogue_snapshot?.[0];
            if (
              !source ||
              source.identity !== op.source_catalogue_identity ||
              !op.source_catalogue_snapshot?.length
            )
              changed();
            for (const n of op.source_catalogue_snapshot) {
              if (
                !inside(n.path, source.path) ||
                !n.nativeIdentity ||
                !native.test(n.nativeIdentity)
              )
                changed();
              const path = [
                ...request.destination,
                ...n.path.slice(source.path.length),
              ];
              const k = libraryPathKey(path),
                found = actual.get(k);
              if (
                expected.has(k) ||
                !found ||
                found.kind !== n.kind ||
                found.bytes !== n.bytes ||
                nativeOf(cap, found) !== n.nativeIdentity
              )
                changed();
              const localIdentity =
                /^[1-9][0-9]*:[1-9][0-9]*:[0-9]+:[0-9]+:[0-9]+$/;
              if (n.kind === "file" && localIdentity.test(n.identity)) {
                if (!localIdentity.test(found.identity)) changed();
                const a = n.identity.split(":"),
                  b = found.identity.split(":");
                if ([0, 1, 3, 4].some((i) => a[i] !== b[i])) changed();
              }
              // A legitimate rename changes ctime (and hence local/NFS read
              // identity). Never transfer old ACL or favorite pins by name.
              expected.set(k, found);
            }
          }
        }
      } else if (receipt.identity !== null) changed();
      // Whole-catalogue proof: no unrelated change, no duplicate, no hidden
      // subtree, no stale metadata projection. Any difference stays fenced.
      if (actual.size !== expected.size) changed();
      for (const [k, n] of expected) {
        const found = actual.get(k);
        if (
          !found ||
          found.identity !== n.identity ||
          found.kind !== n.kind ||
          found.bytes !== n.bytes ||
          !samePath(found.path, n.path)
        )
          changed();
      }
      await new SqlLibrarySnapshotStore(this.db, {
        id,
        revision: row.revision,
        generation: row.generation,
        managementOperationId: op.operation_id,
      }).publish(id, snapshot, m);
      const phase = receipt.state === "done" ? "reconciled" : "rejected";
      await m.query(
        "UPDATE external_library_management_operations SET phase=$2,result_identity=$3,receipt=$4::jsonb,completed_at=clock_timestamp() WHERE operation_id=$1",
        [op.operation_id, phase, receipt.identity, JSON.stringify(receipt)],
      );
      await m.query(
        "UPDATE external_libraries SET management_pending=NULL,revision=revision+1 WHERE id=$1",
        [id],
      );
      return { state: phase };
    });
  }
}
