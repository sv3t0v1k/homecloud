import { BadRequestException, UnauthorizedException } from "@nestjs/common";
import type { EntityManager } from "typeorm";
import { hasActiveAuthFamily } from "../auth/auth-family";
import type { UserInfo } from "../auth/jwt.strategy";
import type { PublicSharePolicy } from "./public-share-policy";

export const managedStatuses = ["active", "expired", "limit", "revoked", "unavailable"] as const;
export type ManagedStatus = typeof managedStatuses[number];
export function managedQuery(raw: Record<string, unknown>, external = false) {
  const unknownKeys = Object.keys(raw).filter(key => !["q","status","cursor","limit"].includes(key));
  const status = raw.status ?? "all";
  const q = raw.q ?? "";
  const limit = raw.limit ?? "25";
  const cursor = raw.cursor;
  if (unknownKeys.length || typeof status !== "string" ||
      !["all", ...managedStatuses].includes(status) ||
      typeof q !== "string" || q.length > 200 || [...q].some(ch=>ch.charCodeAt(0)<32) ||
      typeof limit !== "string" || !/^[1-9][0-9]?$/.test(limit) || Number(limit)>50 ||
      (cursor !== undefined && (typeof cursor !== "string" || !(external ? /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(cursor) : /^[1-9][0-9]{0,9}$/.test(cursor)&&Number(cursor)<=2147483647)))) throw new BadRequestException("Invalid link manager query");
  return { status:status as ManagedStatus|"all", q:q.trim(), limit:Number(limit), cursor:cursor as string|undefined };
}

export async function assertManagedOwner(manager:EntityManager, actor:UserInfo) {
  const [owner] = await manager.query(
    'SELECT "legacyAccessRevoked" FROM users WHERE id=$1 AND "isActive" AND "sessionVersion"=$2::bigint',
    [actor.userId,actor.sessionVersion],
  );
  if (!owner || (actor.authFamilyId ? !await hasActiveAuthFamily(manager,actor.userId,actor.authFamilyId) : owner.legacyAccessRevoked)) throw new UnauthorizedException();
}

type ManagedRow = {id:number;name:string|null;token:string|null;status:ManagedStatus;isFolder:boolean;allowUpload:boolean;protected:boolean;expiresAt:Date|null;createdAt:Date;downloadCount:string;maxDownloads:string|null;revocable:boolean};
export async function readManagedShares(manager:EntityManager,actor:UserInfo,raw:Record<string,unknown>,policy:PublicSharePolicy) {
  const query=managedQuery(raw);
  await assertManagedOwner(manager,actor);
  const rows:ManagedRow[] = await manager.query(`
    WITH owned AS (
      SELECT s.id,s.token,s."isFolder",s."allowUpload",s."expiresAt",s."createdAt",
        s."downloadCount"::text AS "downloadCount",s."maxDownloads"::text AS "maxDownloads",
        (s.password IS NOT NULL AND s.password <> '') AS protected,
        s."isActive" AS revocable,
        f.name,
        CASE WHEN NOT s."isActive" THEN 'revoked'
        WHEN s."expiresAt" IS NOT NULL AND s."expiresAt"<=NOW() THEN 'expired'
        WHEN s."maxDownloads" IS NOT NULL AND s."downloadCount">=s."maxDownloads" THEN 'limit'
        WHEN f.id IS NULL OR f."isDeleted" OR f."isFolder"<>s."isFolder"
          OR (f."isFolder" AND NOT EXISTS(SELECT 1 FROM folders fo WHERE fo.id=f."folderId" AND fo."userId"=$1 AND NOT fo."isDeleted" AND fo."parentId" IS NOT DISTINCT FROM f."parentId"))
          OR (NOT f."isFolder" AND (f.size<0 OR f.size>9007199254740991 OR ($5::bigint IS NOT NULL AND f.size>$5::bigint)
             OR ($6::boolean AND (f."mimeType" IS NULL OR lower(f."mimeType")<>ALL($7::text[])))))
          OR (CASE WHEN f."isFolder" THEN f."folderId" ELSE f."parentId" END IS NOT NULL AND NOT EXISTS(
            WITH RECURSIVE chain AS (
              SELECT fo.id,fo."parentId",fo."isDeleted",ARRAY[fo.id]::int[] AS visited,false AS cycle
                FROM folders fo WHERE fo.id=CASE WHEN f."isFolder" THEN f."folderId" ELSE f."parentId" END AND fo."userId"=$1
              UNION ALL
              SELECT p.id,p."parentId",p."isDeleted",c.visited||p.id,p.id=ANY(c.visited)
                FROM folders p JOIN chain c ON p.id=c."parentId"
                WHERE p."userId"=$1 AND NOT c.cycle AND cardinality(c.visited)<256
            )
            SELECT 1 FROM chain c HAVING COALESCE(bool_and(NOT c."isDeleted" AND NOT c.cycle AND EXISTS(
              SELECT 1 FROM files m WHERE m."folderId"=c.id AND m."userId"=$1 AND m."isFolder" AND NOT m."isDeleted"
                AND m."parentId" IS NOT DISTINCT FROM c."parentId")),FALSE)
              AND COALESCE(bool_or(c."parentId" IS NULL),FALSE)
          )) THEN 'unavailable'
        ELSE 'active' END AS status
      FROM share_links s LEFT JOIN files f ON f.id=s."fileId" AND f."userId"=$1
      WHERE s."userId"=$1 AND ($2::int IS NULL OR s.id<$2)
      AND ($3='' OR strpos(lower(coalesce(f.name,'')),lower($3))>0)
    )
    SELECT id,name,CASE WHEN status='active' THEN token ELSE NULL END AS token,status,"isFolder","allowUpload",protected,
      "expiresAt","createdAt","downloadCount","maxDownloads",revocable
    FROM owned WHERE ($4='all' OR status=$4) ORDER BY id DESC LIMIT $8
  `,[actor.userId,query.cursor??null,query.q,query.status,policy.maxShareSize??null,policy.mode==="allowlist",[...policy.allowedMimeTypes],query.limit+1]);
  await assertManagedOwner(manager,actor);
  const items=rows.slice(0,query.limit).map(({token,...row})=>({...row,kind:"personal" as const,...(token?{token}:{})}));
  return {items,nextCursor:rows.length>query.limit?items.at(-1)!.id:null};
}
