import {
  BadRequestException,
  Injectable,
  NotFoundException,
  ConflictException,
} from "@nestjs/common";
import { DataSource, EntityManager } from "typeorm";
import { fstatSync } from "node:fs";
import { UserInfo } from "../auth/jwt.strategy";
import { hasActiveAuthFamily } from "../auth/auth-family";
import { assertVisibleAncestors } from "../files/file-visibility";
import { ExternalLibrariesService } from "../external-libraries/external-libraries.service";
import {
  libraryPathKey,
  readLibraryAccess,
} from "../external-libraries/library-store";
import {
  externalFavoriteIdentity,
  externalFavoriteVersion,
} from "./favorite-identity";
import { libraryDescriptorIdentity } from "../external-libraries/library-scan";
import {
  isNfsSourceIdentity,
  nfsBindingVersion,
  type NfsNodeBinding,
  type AppendVisibilityCut,
} from "../external-libraries/nfs/nfs-library-adapter";

type Target =
  | { key: string; fileId: number }
  | { key: string; libraryId: string; nodeId: string };
type Favorite = {
  key: string;
  kind: "file" | "folder";
  name: string;
  source: "owner" | "external";
  fileId?: number;
  folderId?: number;
  parentId?: number | null;
  libraryId?: string;
  nodeId?: string;
  pinVersion?: string;
  parentNodeId?: string | null;
  size: string | null;
  mimeType?: string | null;
  updatedAt?: string;
};
type Resolved = {
  favorite: Favorite;
  pinIdentity?: string;
  nfs?: NfsNodeBinding;
};
type OwnRow = {
  id: number;
  folderId: number | null;
  parentId: number | null;
  isFolder: boolean;
  name: string;
  size: string;
  mimeType: string | null;
  updatedAt: Date;
};
type ExternalRow = {
  source_identity: string;
  library_name: string;
  identity: string;
  parent_id: string | null;
  node_path: string[];
  kind: "file" | "folder";
  bytes: string | null;
};
type Access = Awaited<ReturnType<typeof readLibraryAccess>>;
const rootKey = libraryPathKey([]);
const LIMIT = 500;
function parseTarget(key: string): Target {
  const ordinary = /^f-([1-9][0-9]{0,9})$/.exec(key);
  if (ordinary && Number(ordinary[1]) <= 2147483647)
    return { key, fileId: Number(ordinary[1]) };
  const external =
    /^l-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{64})$/.exec(
      key,
    );
  if (external) return { key, libraryId: external[1], nodeId: external[2] };
  throw new BadRequestException("Invalid favorite target");
}
const missing = () => new NotFoundException("Favorite target unavailable");

@Injectable()
export class FavoritesService {
  constructor(
    private readonly db: DataSource,
    private readonly libraries: ExternalLibrariesService,
  ) {}

  private async owner(
    manager: EntityManager,
    actor: UserInfo,
    update: boolean,
  ) {
    // Serialize writes and account revocation with the same owner lock.
    await manager.query("SET LOCAL lock_timeout='1500ms'");
    await manager.query("SET LOCAL statement_timeout='2500ms'");
    const rows = await manager.query(
      `SELECT 1 FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2 AND ($3::boolean OR NOT "legacyAccessRevoked") FOR ${update ? "UPDATE" : "SHARE"}`,
      [actor.userId, actor.sessionVersion, Boolean(actor.authFamilyId)],
    );
    if (
      !rows.length ||
      (actor.authFamilyId &&
        !(await hasActiveAuthFamily(manager, actor.userId, actor.authFamilyId)))
    )
      throw missing();
  }

  async list(actor: UserInfo): Promise<Favorite[]> {
    const snapshots = await this.db.transaction(
      "REPEATABLE READ",
      async (manager) => {
        await this.owner(manager, actor, false);
        const rows = await manager.query<
          { target_key: string; external_identity: string | null }[]
        >(
          "SELECT target_key,external_identity FROM user_favorites WHERE user_id=$1 ORDER BY target_key LIMIT $2",
          [actor.userId, LIMIT],
        );
        const access = new Map<string, Access>();
        const cuts = new Map<string, AppendVisibilityCut>();
        const visible: Resolved[] = [];
        for (const row of rows) {
          const resolved = await this.resolve(
            manager,
            actor,
            parseTarget(row.target_key),
            access,
            cuts,
          );
          if (
            !resolved ||
            (resolved.pinIdentity ?? null) !== row.external_identity
          )
            continue;
          visible.push(resolved);
        }
        return visible;
      },
    );
    const verified: Resolved[] = [];
    // A disconnected hard NFS export must not delay the ordinary favorites
    // forever or consume one worker per pin. Keep the whole NFS validation
    // budget bounded; a stale pin does not hide unrelated valid favorites.
    const signal = AbortSignal.timeout(15_000);
    for (const entry of snapshots) {
      if (entry.nfs) {
        if (signal.aborted) continue;
        try {
          await this.libraries.verifyNfs(entry.nfs, signal);
        } catch {
          continue;
        }
      }
      verified.push(entry);
    }
    // After any slow NFS proof, re-read *every* candidate pin at a single
    // fresh SQL snapshot, including local and ordinary favorites. Re-resolve
    // permissions and current pin identity; no NFS worker in this transaction.
    const visible: Favorite[] = snapshots.some((entry) => entry.nfs)
      ? await this.db.transaction("REPEATABLE READ", async (manager) => {
          await this.owner(manager, actor, false);
          const rows = new Map(
            (
              await manager.query<
                { target_key: string; external_identity: string | null }[]
              >(
                "SELECT target_key,external_identity FROM user_favorites WHERE user_id=$1 AND target_key=ANY($2::text[])",
                [actor.userId, verified.map((entry) => entry.favorite.key)],
              )
            ).map((row) => [row.target_key, row.external_identity]),
          );
          const access = new Map<string, Access>();
          const cuts = new Map<string, AppendVisibilityCut>();
          const fresh: Favorite[] = [];
          for (const entry of verified) {
            const key = entry.favorite.key;
            if (!rows.has(key) || rows.get(key) !== (entry.pinIdentity ?? null))
              continue;
            const resolved = await this.resolve(
              manager,
              actor,
              parseTarget(key),
              access,
              cuts,
            );
            if (!resolved || (resolved.pinIdentity ?? null) !== rows.get(key))
              continue;
            if (entry.nfs || resolved.nfs) {
              if (
                !entry.nfs ||
                !resolved.nfs ||
                nfsBindingVersion(entry.nfs) !== nfsBindingVersion(resolved.nfs)
              )
                continue;
            }
            fresh.push(resolved.favorite);
          }
          return fresh;
        })
      : verified.map((entry) => entry.favorite);
    return visible.sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name) || a.key.localeCompare(b.key)
        : a.kind === "folder"
          ? -1
          : 1,
    );
  }

  async get(actor: UserInfo, key: string): Promise<Favorite> {
    const target = parseTarget(key);
    const resolved = await this.db.transaction(
      "REPEATABLE READ",
      async (manager) => {
        await this.owner(manager, actor, false);
        const [row] = await manager.query<
          { external_identity: string | null }[]
        >(
          "SELECT external_identity FROM user_favorites WHERE user_id=$1 AND target_key=$2",
          [actor.userId, key],
        );
        if (!row) throw missing();
        const resolved = await this.resolve(manager, actor, target, new Map());
        if (
          !resolved ||
          (resolved.pinIdentity ?? null) !== row.external_identity
        )
          throw missing();
        return resolved;
      },
    );
    if (resolved.nfs) {
      try {
        await this.libraries.verifyNfs(resolved.nfs);
        await this.libraries.recheckNfs(
          actor,
          resolved.nfs,
          resolved.favorite.pinVersion,
        );
      } catch {
        throw missing();
      }
    }
    return resolved.favorite;
  }

  async add(actor: UserInfo, key: string): Promise<{ key: string }> {
    const target = parseTarget(key);
    let verifiedNfs: NfsNodeBinding | undefined;
    if ("libraryId" in target) {
      // Check the DB source type without calling a mount while holding the
      // account or library lock. Local ext4/XFS still takes its old path.
      const [library] = await this.db.query<{ source_identity: string }[]>(
        "SELECT source_identity FROM external_libraries WHERE id=$1::uuid",
        [target.libraryId],
      );
      if (library && isNfsSourceIdentity(library.source_identity)) {
        const resolved = await this.db.transaction(
          "REPEATABLE READ",
          async (manager) => {
            await this.owner(manager, actor, false);
            return this.resolve(manager, actor, target, new Map());
          },
        );
        if (!resolved?.nfs) throw missing();
        try {
          await this.libraries.verifyNfs(resolved.nfs);
        } catch {
          throw missing();
        }
        verifiedNfs = resolved.nfs;
      }
    }
    return this.db.transaction(async (manager) => {
      await this.owner(manager, actor, true);
      if ("libraryId" in target)
        await manager.query(
          "SELECT id FROM external_libraries WHERE id=$1 FOR SHARE",
          [target.libraryId],
        );
      const resolved = await this.resolve(manager, actor, target, new Map());
      if (!resolved) throw missing();
      if (resolved.nfs || verifiedNfs) {
        if (
          !resolved.nfs ||
          !verifiedNfs ||
          nfsBindingVersion(resolved.nfs) !== nfsBindingVersion(verifiedNfs)
        )
          throw missing();
      }
      const [count] = await manager.query(
        "SELECT count(*)::int AS n, count(*) FILTER(WHERE target_key=$2)::int AS own FROM user_favorites WHERE user_id=$1",
        [actor.userId, key],
      );
      if (!count.own && count.n >= LIMIT)
        throw new ConflictException("Favorite limit reached (500)");
      await manager.query(
        `INSERT INTO user_favorites(user_id,target_key,file_id,library_id,path_key,external_identity)
         VALUES($1,$2,$3,$4,decode($5,'hex'),$6)
         ON CONFLICT(user_id,target_key) DO UPDATE SET external_identity=EXCLUDED.external_identity`,
        [
          actor.userId,
          key,
          "fileId" in target ? target.fileId : null,
          "libraryId" in target ? target.libraryId : null,
          "nodeId" in target ? target.nodeId : null,
          resolved.pinIdentity ?? null,
        ],
      );
      return { key };
    });
  }

  async remove(actor: UserInfo, key: string): Promise<{ key: string }> {
    parseTarget(key);
    return this.db.transaction(async (manager) => {
      await this.owner(manager, actor, true);
      // Удалить свою закладку можно даже при утрате доступа к объекту. Чужой результат не раскрывается.
      await manager.query(
        "DELETE FROM user_favorites WHERE user_id=$1 AND target_key=$2",
        [actor.userId, key],
      );
      return { key };
    });
  }

  private async resolve(
    manager: EntityManager,
    actor: UserInfo,
    target: Target,
    access: Map<string, Access>,
    cuts?: Map<string, AppendVisibilityCut>,
  ): Promise<Resolved | undefined> {
    if ("fileId" in target) {
      const [file] = await manager.query<OwnRow[]>(
        `SELECT id,"folderId","parentId","isFolder",name,size::text,"mimeType","updatedAt" FROM files
         WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted"`,
        [target.fileId, actor.userId],
      );
      if (!file) return;
      try {
        if (file.isFolder) {
          const [folder] = await manager.query<{ id: number; name: string }[]>(
            `SELECT id,name FROM folders WHERE id=$1 AND "userId"=$2 AND NOT "isDeleted"
              AND "parentId" IS NOT DISTINCT FROM $3`,
            [file.folderId, actor.userId, file.parentId],
          );
          if (!folder) return;
          await assertVisibleAncestors(manager, actor.userId, folder.id);
          return {
            favorite: {
              key: target.key,
              source: "owner",
              kind: "folder",
              name: folder.name,
              folderId: folder.id,
              fileId: file.id,
              parentId: file.parentId,
              size: null,
              updatedAt: file.updatedAt.toISOString(),
            },
          };
        }
        await assertVisibleAncestors(manager, actor.userId, file.parentId);
      } catch (e) {
        if (e instanceof NotFoundException) return;
        throw e;
      }
      return {
        favorite: {
          key: target.key,
          source: "owner",
          kind: "file",
          name: file.name,
          fileId: file.id,
          parentId: file.parentId,
          size: file.size,
          mimeType: file.mimeType,
          updatedAt: file.updatedAt.toISOString(),
        },
      };
    }

    const { libraryId, nodeId } = target;
    if (!access.has(libraryId)) {
      // Serialize this read cut against a disable; re-check the indexed ACL
      // only under the current enabled row. Existing pins remain stored.
      const [enabled] = await manager.query(
        "SELECT id FROM external_libraries WHERE id=$1::uuid AND enabled AND management_pending IS NULL FOR SHARE",
        [libraryId],
      );
      access.set(
        libraryId,
        enabled ? await readLibraryAccess(manager, libraryId) : undefined,
      );
    }
    const permissions = access.get(libraryId);
    if (!permissions) return;
    let entry: ExternalRow | undefined;
    if (nodeId === rootKey) {
      const [library] = await manager.query<
        { source_identity: string; name: string }[]
      >(
        "SELECT source_identity,name FROM external_libraries WHERE id=$1 AND generation IS NOT NULL",
        [libraryId],
      );
      if (library)
        entry = {
          source_identity: library.source_identity,
          library_name: library.name,
          identity: library.source_identity,
          kind: "folder",
          node_path: [],
          parent_id: null,
          bytes: null,
        };
    } else {
      [entry] = await manager.query<ExternalRow[]>(
        `SELECT l.source_identity,l.name AS library_name,n.identity,n.node_path,n.kind,n.bytes::text,
        encode(n.parent_key,'hex') AS parent_id FROM external_libraries l JOIN external_library_nodes n ON n.library_id=l.id AND n.generation=l.generation
        WHERE l.id=$1 AND n.path_key=decode($2,'hex')`,
        [libraryId, nodeId],
      );
    }
    if (
      !entry ||
      !permissions.canRead(
        entry.kind === "folder" ? nodeId : entry.parent_id!,
        String(actor.userId),
      )
    )
      return;
    if (isNfsSourceIdentity(entry.source_identity)) {
      let nfs: NfsNodeBinding;
      try {
        nfs = await this.libraries.nfsBinding(
          manager,
          libraryId,
          nodeId,
          entry.kind,
          cuts,
        );
      } catch {
        return;
      }
      if (
        nfs.identity !== entry.identity ||
        nfs.library.source_identity !== entry.source_identity
      )
        return;
      const pinIdentity = externalFavoriteIdentity(
        entry.source_identity,
        entry.identity,
      );
      return {
        pinIdentity,
        nfs,
        favorite: {
          key: target.key,
          source: "external",
          kind: entry.kind,
          name: entry.node_path.at(-1) ?? entry.library_name,
          libraryId,
          nodeId,
          pinVersion: externalFavoriteVersion(pinIdentity),
          parentNodeId: entry.kind === "file" ? entry.parent_id : null,
          size: entry.bytes,
        },
      };
    }
    const parents = entry.node_path
      .slice(0, -1)
      .map((_, i) => entry!.node_path.slice(0, i + 1));
    const keys = parents.map(libraryPathKey);
    const bindings = keys.length
      ? await manager.query<{ id: string; identity: string }[]>(
          `SELECT encode(n.path_key,'hex') AS id,n.identity
      FROM external_libraries l JOIN external_library_nodes n ON n.library_id=l.id AND n.generation=l.generation
      WHERE l.id=$1 AND n.kind='folder' AND n.path_key=ANY(ARRAY(SELECT decode(k,'hex') FROM unnest($2::text[]) k))`,
          [libraryId, keys],
        )
      : [];
    const expected = new Map(bindings.map((r) => [r.id, r.identity]));
    try {
      // Не выдаём старое имя с отключённого диска или при подмене файла/каталога.
      const source = this.libraries.checkSource(entry.source_identity);
      const verify = (
        path: string[],
        kind: "file" | "folder",
        identity: string | undefined,
      ) => {
        const lease = source.open(
          path,
          kind === "folder" ? "directory" : "file",
        );
        try {
          if (
            libraryDescriptorIdentity(
              fstatSync(lease.fd, { bigint: true }),
              kind,
            ) !== identity
          )
            throw new Error("External object changed");
        } finally {
          lease.close();
        }
      };
      parents.forEach((path, i) =>
        verify(path, "folder", expected.get(keys[i])),
      );
      if (nodeId !== rootKey)
        verify(entry.node_path, entry.kind, entry.identity);
    } catch {
      return;
    }
    const pinIdentity = externalFavoriteIdentity(
      entry.source_identity,
      entry.identity,
    );
    return {
      pinIdentity,
      favorite: {
        key: target.key,
        source: "external",
        kind: entry.kind,
        name: entry.node_path.at(-1) ?? entry.library_name,
        libraryId,
        nodeId,
        pinVersion: externalFavoriteVersion(pinIdentity),
        parentNodeId: entry.kind === "file" ? entry.parent_id : null,
        size: entry.bytes,
      },
    };
  }
}
