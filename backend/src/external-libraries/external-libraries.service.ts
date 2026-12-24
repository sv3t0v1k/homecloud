import { randomUUID } from "node:crypto";
import { fstatSync } from "node:fs";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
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
import { LibraryIndexer } from "./library-index";
import { externalLibraryId, readNavigation } from "./library-navigation";
import {
  DescriptorLibraryScan,
  libraryDescriptorIdentity,
} from "./library-scan";
import { parseWriterKeys, LibraryPublisher } from "./library-publisher";
import { LibrarySource, type ExternalReadLease } from "./library-source";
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
};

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
export class ExternalLibrariesService {
  private readonly sources: ReadonlyMap<string, RegisteredLibrarySource>;
  private readonly scanning = new Set<string>();
  private readonly writeKeys: ReadonlySet<string>;

  constructor(
    private readonly db: DataSource,
    config: ConfigService,
  ) {
    this.sources = parseExternalSources(
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_SOURCES"),
    );
    this.writeKeys = parseWriterKeys(
      config.get("HOMECLOUD_EXTERNAL_LIBRARY_WRITERS"),
    );
    for (const key of this.writeKeys)
      if (!this.sources.has(key))
        throw new Error("Unregistered external writer");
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
    if (!this.sources.size) return [];
    const identities = [...this.sources.values()].map(
      ({ identity }) => identity,
    );
    const rows = await this.db.query<
      Pick<LibraryRow, "id" | "name" | "source_identity">[]
    >(
      "SELECT id, name, source_identity FROM external_libraries WHERE source_identity = ANY($1::text[]) ORDER BY name,id",
      [identities],
    );
    const result: { id: string; name: string; available: boolean }[] = [];
    for (const row of rows) {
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
      result.push({ id: row.id, name: row.name, available });
    }
    return result;
  }

  async browse(
    actor: UserInfo,
    id: string,
    parent: string | null,
    offset: number,
  ) {
    requireLibraryId(id);
    if (!this.sources.size) throw new NotFoundException();
    const view = await readNavigation(
      this.db,
      id,
      String(actor.userId),
      parent,
      offset,
    );
    if (!view) throw new NotFoundException();
    const [library] = await this.db.query<LibraryRow[]>(
      "SELECT source_identity FROM external_libraries WHERE id = $1::uuid",
      [id],
    );
    if (!library) throw new NotFoundException();
    this.checkSource(library.source_identity);
    return {
      ...view,
      canUpload: view.canUpload && this.writerEnabled(library.source_identity),
    };
  }

  async adminView(actor: UserInfo) {
    await this.requireAdmin(actor);
    if (!this.sources.size) return { sources: [], libraries: [] };
    const identities = [...this.sources.values()].map(
      ({ identity }) => identity,
    );
    const rows = await this.db.query<LibraryRow[]>(
      "SELECT id, name, source_identity, generation FROM external_libraries WHERE source_identity = ANY($1::text[]) ORDER BY name,id",
      [identities],
    );
    return {
      sources: [...this.sources.values()].map(({ key, identity }) => {
        let available = true;
        try {
          this.checkSource(identity);
        } catch {
          available = false;
        }
        return {
          key,
          available,
          registered: rows.some((row) => row.source_identity === identity),
        };
      }),
      libraries: rows.map(({ id, name, generation }) => ({
        id,
        name,
        indexed: generation !== null,
        scanning: this.scanning.has(id),
      })),
    };
  }

  async enroll(actor: UserInfo, input: unknown) {
    await this.requireAdmin(actor);
    const { name, sourceKey } = assertEnrollmentInput(input);
    const registered = this.sources.get(sourceKey);
    if (!registered) throw new NotFoundException();
    this.checkSource(registered.identity);
    const id = randomUUID();
    await this.db.transaction(async (manager) => {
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
    return this.refreshIndex(id);
  }

  async refreshAfterDeposit(id: string): Promise<boolean> {
    try {
      await this.refreshIndex(id);
      return true;
    } catch {
      return false;
    }
  }

  private async refreshIndex(id: string) {
    requireLibraryId(id);
    if (!this.sources.size) throw new NotFoundException();
    if (this.scanning.size)
      throw new ConflictException("A library scan is already running");
    this.scanning.add(id);
    try {
      const [row] = await this.db.query<LibraryRow[]>(
        "SELECT id, source_identity, revision, generation FROM external_libraries WHERE id=$1::uuid",
        [id],
      );
      if (!row) throw new NotFoundException();
      const source = this.checkSource(row.source_identity);
      const store = new SqlLibrarySnapshotStore(this.db, row);
      const scan = DescriptorLibraryScan.fromSource(
        row.source_identity,
        source,
      );
      try {
        await new LibraryIndexer(store, {
          maxEntries: 50_000,
          maxDepth: 64,
        }).reindex(id, scan, AbortSignal.timeout(120_000));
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

  async adminFolders(actor: UserInfo, id: string, offset: number) {
    await this.requireAdmin(actor);
    requireLibraryId(id);
    if (!this.sources.size) throw new NotFoundException();
    const [library] = await this.db.query<LibraryRow[]>(
      "SELECT source_identity,generation FROM external_libraries WHERE id=$1::uuid",
      [id],
    );
    if (!library) throw new NotFoundException();
    this.checkSource(library.source_identity);
    const folders = await this.db.query<
      {
        id: string;
        path: string[];
        replaced: boolean;
        identity: string;
        readMode: string | null;
        readUsers: number[] | null;
        uploadUsers: number[] | null;
        publishUsers: number[] | null;
      }[]
    >(
      `WITH l AS (SELECT * FROM external_libraries WHERE id=$1::uuid AND generation IS NOT NULL),
      d AS (
        SELECT l.id AS library_id, decode($2,'hex') AS path_key, '{}'::text[] AS path, l.source_identity AS identity FROM l
        UNION ALL
        SELECT n.library_id,n.path_key,n.node_path,n.identity FROM external_library_nodes n JOIN l
          ON n.library_id=l.id AND n.generation=l.generation WHERE n.kind='folder'
      )
      SELECT encode(d.path_key,'hex') AS id,d.path,d.identity,
             (a.folder_identity IS NOT NULL AND a.folder_identity <> d.identity) AS replaced,
             a.read_mode AS "readMode",a.read_users AS "readUsers",a.upload_users AS "uploadUsers",a.publish_users AS "publishUsers"
      FROM d LEFT JOIN external_library_acl a USING(library_id,path_key)
      ORDER BY d.path,d.path_key LIMIT 101 OFFSET $3`,
      [id, libraryPathKey([]), offset],
    );
    return {
      entries: folders.slice(0, 100),
      nextOffset: folders.length > 100 ? offset + 100 : null,
    };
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
    if (!this.sources.size) throw new NotFoundException();
    const data = parseFolderPolicy(input);
    await this.db.transaction(async (manager) => {
      const [library] = await manager.query<LibraryRow[]>(
        "SELECT id,source_identity,generation FROM external_libraries WHERE id=$1::uuid FOR UPDATE",
        [id],
      );
      if (!library?.generation) throw new NotFoundException();
      this.checkSource(library.source_identity);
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
            read_mode=excluded.read_mode,read_users=excluded.read_users,upload_users=excluded.upload_users,publish_users=excluded.publish_users`,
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

  openDownload(
    actor: UserInfo,
    id: string,
    target: string,
    favoriteVersion?: string,
  ) {
    return this.openAuthorizedDownload(target, () => ({
      actor,
      id,
      favoriteVersion,
    }));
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
    if (!this.sources.size) throw new NotFoundException();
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
            WHERE l.id=$1::uuid AND n.path_key=decode($2,'hex') AND n.kind='file'`,
          [id, target],
        );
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
