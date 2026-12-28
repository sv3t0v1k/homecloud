import { randomUUID } from "node:crypto";
import { NotFoundException } from "@nestjs/common";
import type { DataSource, EntityManager } from "typeorm";
import type { UserInfo } from "../../auth/jwt.strategy";
import { libraryPathKey, readLibraryAccess } from "../library-store";
import { externalLibraryId } from "../library-navigation";
import {
  NfsLibraryRegistry,
  assertNfsActor,
  readNfsGeneration,
  readNfsBinding,
  verifyNfsBinding,
  sameNfsGeneration,
  nfsIo,
  type NfsNodeBinding,
} from "../nfs/nfs-library-adapter";
import { appendHandleFromIdentity } from "../nfs/nfs-reader-profile";
import { nfsAppendDirectoryIdentity } from "./nfs-append-directory-identity";
import type { NfsAppendSource } from "./nfs-append-profile";
import { AppendOperationRepository } from "./nfs-append-operations";
import { NFS_APPEND_OPERATIONS_TABLE as TABLE } from "./nfs-append-schema";
import { uuid } from "./nfs-append-writer-wire";
function denied(): never {
  throw new NotFoundException();
}
function samePath(a: readonly string[], b: readonly string[]) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export class NfsAppendCatalogue {
  constructor(
    private readonly db: DataSource,
    private readonly registry: NfsLibraryRegistry,
  ) {}
  signedTarget(binding: NfsNodeBinding): NfsAppendSource | null {
    const p = this.registry.registered(binding.library.source_identity)?.source;
    if (
      p?.version !== 3 ||
      binding.kind !== "folder" ||
      !samePath(binding.path, [p.uploadDirectory]) ||
      binding.key !== libraryPathKey([p.uploadDirectory]) ||
      binding.identity !== nfsAppendDirectoryIdentity(p, p.uploadHandleSha256)
    )
      return null;
    return p;
  }
  async canAppend(
    manager: EntityManager,
    actor: UserInfo,
    binding: NfsNodeBinding,
  ): Promise<boolean> {
    if (!this.signedTarget(binding)) return false;
    const [mode] = await manager.query(
      "SELECT (management_enabled OR EXISTS(SELECT 1 FROM external_library_management_operations WHERE library_id=$1) OR EXISTS(SELECT 1 FROM external_library_acl WHERE library_id=$1 AND manage_users IS NOT NULL)) AS management_enabled FROM external_libraries WHERE id=$1::uuid",
      [binding.library.id],
    );
    if (!mode || mode.management_enabled !== false) return false;
    const access = await readLibraryAccess(manager, binding.library.id);
    if (!access?.canUpload(binding.key, String(actor.userId))) return false;
    // Inheritance is not sufficient for NFS append. Only an explicit ACL
    // naming this owner on the enrolled direct child can authorize a write.
    const rows = await manager.query(
      "SELECT 1 FROM external_library_acl WHERE library_id=$1::uuid AND path_key=decode($2,'hex') AND folder_identity=$3 AND $4::integer=ANY(upload_users)",
      [binding.library.id, binding.key, binding.identity, actor.userId],
    );
    return rows.length === 1;
  }
  private async target(actor: UserInfo, id: string, key: string) {
    if (!externalLibraryId.test(id) || !/^[a-f0-9]{64}$/.test(key)) denied();
    return this.db.transaction("REPEATABLE READ", async (manager) => {
      await assertNfsActor(manager, actor);
      const l = await readNfsGeneration(manager, id);
      const binding = await readNfsBinding(
          manager,
          this.registry,
          l,
          key,
          "folder",
        ),
        profile = this.signedTarget(binding);
      if (!profile || !(await this.canAppend(manager, actor, binding)))
        denied();
      return { binding, profile };
    });
  }
  private async recheck(
    manager: EntityManager,
    actor: UserInfo,
    binding: NfsNodeBinding,
    exclusive = false,
  ) {
    await assertNfsActor(manager, actor);
    const l = exclusive
      ? (
          await manager.query<NfsNodeBinding["library"][]>(
            "SELECT id,source_identity,revision,generation FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL FOR UPDATE",
            [binding.library.id],
          )
        )[0]
      : await readNfsGeneration(manager, binding.library.id, true);
    if (!l || !sameNfsGeneration(l, binding.library)) denied();
    const cut = await this.registry.visibility(l.source_identity, manager);
    const fresh = await readNfsBinding(
      manager,
      this.registry,
      l,
      binding.key,
      "folder",
      cut,
    );
    if (
      fresh.identity !== binding.identity ||
      !samePath(fresh.path, binding.path) ||
      !samePath(fresh.ancestors, binding.ancestors) ||
      !(await this.canAppend(manager, actor, fresh))
    )
      denied();
    return cut;
  }
  async resolve(
    actor: UserInfo,
    id: string,
    key: string,
  ): Promise<NfsAppendSource> {
    const { binding, profile } = await this.target(actor, id, key);
    await verifyNfsBinding(this.registry, binding, AbortSignal.timeout(10_000));
    // No NFS work through manager/owner/library locks.
    await this.db.transaction((m) => this.recheck(m, actor, binding));
    return profile;
  }
  // Cancellation is metadata-only, requires fresh owner auth but deliberately
  // not remote mount or write ACL. Never reveal any catalogue data or let
  // this weaker target resolution authorize CREATE/LINK/read status.
  // Positive-only cache conflict check. A missing/stale/hidden entry is
  // never treated as proof of absence on the NAS; native LINK EEXIST wins.
  async knownExisting(
    actor: UserInfo,
    id: string,
    key: string,
    p: NfsAppendSource,
    name: string,
  ): Promise<boolean> {
    const { binding, profile } = await this.target(actor, id, key);
    if (profile.identity !== p.identity) denied();
    return this.db.transaction(async (manager) => {
      const cut = await this.recheck(manager, actor, binding),
        path = [...binding.path, name];
      const rows = await manager.query<
        {
          node_path: string[];
          parent_key: string;
          kind: "file" | "folder";
          identity: string;
        }[]
      >(
        "SELECT node_path,encode(parent_key,'hex') AS parent_key,kind,identity FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid AND path_key=decode($3,'hex')",
        [id, binding.library.generation, libraryPathKey(path)],
      );
      if (rows.length !== 1) return false;
      const e = rows[0];
      // A child folder has its own inherited/explicit read ACL. Parent
      // write permission does not entitle the actor to learn its name.
      // Keep this test inside the same current locked catalogue snapshot.
      if (e.kind === "folder") {
        const access = await readLibraryAccess(manager, id);
        if (!access?.canRead(libraryPathKey(path), String(actor.userId)))
          return false;
      }
      return (
        samePath(e.node_path, path) &&
        e.parent_key === key &&
        this.registry.visibleNode(
          p.identity,
          path,
          e.identity,
          [...binding.ancestors, binding.identity],
          e.kind,
          cut,
        )
      );
    });
  }
  async cancellationTarget(
    actor: UserInfo,
    id: string,
    key: string,
  ): Promise<NfsAppendSource> {
    if (!externalLibraryId.test(id) || !/^[a-f0-9]{64}$/.test(key)) denied();
    return this.db.transaction(async (manager) => {
      await assertNfsActor(manager, actor);
      const library = await readNfsGeneration(manager, id, true, true);
      const p = this.registry.registered(library.source_identity)?.source;
      if (p?.version !== 3 || key !== libraryPathKey([p.uploadDirectory]))
        denied();
      return p;
    });
  }
  async refreshAfterDone(
    actor: UserInfo,
    id: string,
    key: string,
    operationId: string,
    protocol: "append-v3" | "append-resumable-v1" = "append-v3",
  ): Promise<boolean> {
    try {
      if (!uuid(operationId)) return false;
      const { binding, profile } = await this.target(actor, id, key);
      const repo = new AppendOperationRepository(
        this.db,
        undefined,
        undefined,
        undefined,
        protocol,
      );
      const done = await repo.load(profile, {
        operationId,
        ownerId: String(actor.userId),
      });
      if (done?.phase !== "done" || !done.prepared || !done.intent)
        return false;
      const r = done.reservation,
        path = [...binding.path, r.finalName],
        entryKey = libraryPathKey(path);
      const signal = AbortSignal.timeout(10_000);
      const observed = await nfsIo(
        () =>
          this.registry.client(profile.identity).inspect(path, "file", signal),
        signal,
      );
      // Reader inspection is FH/size/ancestry-bound, nlink1 and signed root
      // proof. The append operation had already verified full content SHA.
      const ancestors = [...binding.ancestors, binding.identity];
      if (
        observed.size !== r.size ||
        appendHandleFromIdentity(observed.identity) !==
          done.prepared.stageHandleSha256 ||
        !samePath(observed.ancestors, ancestors)
      )
        return false;
      return await this.db.transaction(async (manager) => {
        const cut = await this.recheck(manager, actor, binding, true),
          l = binding.library;
        if (
          !this.registry.visibleNode(
            profile.identity,
            path,
            observed.identity,
            ancestors,
            "file",
            cut,
          )
        )
          return false;
        // The operation is immutable once DONE. Reconfirm exact row under
        // the publication snapshot; never a supplied receipt or arbitrary scan.
        const terminal = await manager.query(
          `SELECT 1 FROM ${TABLE} WHERE operation_id=$1::uuid AND owner_id=$2::integer
            AND source_identity=$3 AND phase='done' AND revision=$4::bigint
            AND reservation=$5::jsonb AND prepared=$6::jsonb AND intent=$7::jsonb AND protocol=$8`,
          [
            operationId,
            actor.userId,
            profile.identity,
            done.revision,
            JSON.stringify(r),
            JSON.stringify(done.prepared),
            JSON.stringify(done.intent),
            protocol,
          ],
        );
        if (terminal.length !== 1) return false;
        const old = await manager.query<
          {
            identity: string;
            bytes: string | null;
            kind: string;
            node_path: string[];
            parent_key: string;
          }[]
        >(
          `SELECT identity,bytes::text,kind,node_path,encode(parent_key,'hex') AS parent_key FROM external_library_nodes
             WHERE library_id=$1::uuid AND generation=$2::uuid AND path_key=decode($3,'hex')`,
          [id, l.generation, entryKey],
        );
        if (old.length) {
          // A stale conflicting path is retained intact. Even exact indexed
          // existence is acknowledged only after the current remote proof.
          const e = old[0];
          return (
            old.length === 1 &&
            e.identity === observed.identity &&
            e.bytes === r.size &&
            e.kind === "file" &&
            samePath(e.node_path, path) &&
            e.parent_key === key
          );
        }
        // Retain every prior immutable node and the ACL rows. No re-scan or
        // re-enrollment; conserve catalogue capacity using a conservative
        // JSON-size bound before copying under the short library lock.
        const [budget] = await manager.query<{ n: number; bytes: string }[]>(
          `SELECT count(*)::int AS n,coalesce(sum(octet_length(jsonb_build_object(
            'path_key',encode(path_key,'hex'), 'parent_key',encode(parent_key,'hex'),
            'node_path',node_path,'kind',kind,'identity',identity,'bytes',bytes)::text)+1),0)::text AS bytes
            FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid`,
          [id, l.generation],
        );
        const newMeta =
          Buffer.byteLength(
            JSON.stringify({
              path_key: entryKey,
              parent_key: key,
              node_path: path,
              kind: "file",
              identity: observed.identity,
              bytes: Number(r.size),
            }),
          ) + 256;
        if (
          !budget ||
          budget.n >= 50_000 ||
          BigInt(budget.bytes) + BigInt(newMeta) > 24n * 1024n * 1024n
        )
          return false;
        const next = randomUUID();
        await manager.query(
          `INSERT INTO external_library_nodes (library_id,generation,path_key,parent_key,node_path,kind,identity,bytes)
            SELECT library_id,$3::uuid,path_key,parent_key,node_path,kind,identity,bytes FROM external_library_nodes
            WHERE library_id=$1::uuid AND generation=$2::uuid`,
          [id, l.generation, next],
        );
        await manager.query(
          `INSERT INTO external_library_nodes (library_id,generation,path_key,parent_key,node_path,kind,identity,bytes)
            VALUES($1::uuid,$2::uuid,decode($3,'hex'),decode($4,'hex'),$5::text[],'file',$6,$7::bigint)`,
          [id, next, entryKey, key, path, observed.identity, r.size],
        );
        const changed = await manager.query(
          `WITH published AS (UPDATE external_libraries SET generation=$1::uuid
             WHERE id=$2::uuid AND source_identity=$3 AND revision=$4::bigint AND generation=$5::uuid RETURNING id)
             SELECT * FROM published`,
          [next, id, profile.identity, l.revision, l.generation],
        );
        if (changed.length !== 1) throw Error("Append index changed");
        await manager.query(
          "DELETE FROM external_library_nodes WHERE library_id=$1::uuid AND generation=$2::uuid",
          [id, l.generation],
        );
        return true;
      });
    } catch {
      return false;
    }
  }
}
