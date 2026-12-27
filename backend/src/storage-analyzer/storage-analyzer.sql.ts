// Equivalent to assertVisibleAncestors: root-reachable, same owner, active
// folder and exactly placed active mirror, at most 256 ancestors. A folder
// has one parent, so a cycle cannot be root-reachable. The depth cap also
// prevents pathological trees from growing the visible traversal.
// The NULL scope exists exclusively for the administrator's aggregate query.
export const visibleFoldersSql = `
WITH RECURSIVE visible_folders(id, "userId", depth) AS (
  SELECT root.id,root."userId",0 FROM folders root
  WHERE ($1::int IS NULL OR root."userId"=$1)
    AND NOT root."isDeleted" AND root."parentId" IS NULL
    AND EXISTS (SELECT 1 FROM files m WHERE m."folderId"=root.id
      AND m."userId"=root."userId" AND m."isFolder" AND NOT m."isDeleted"
      AND m."parentId" IS NOT DISTINCT FROM root."parentId")
  UNION ALL
  SELECT child.id,child."userId",parent.depth+1 FROM folders child
  JOIN visible_folders parent ON parent.id=child."parentId" AND parent."userId"=child."userId"
  WHERE parent.depth<255 AND NOT child."isDeleted" AND EXISTS (SELECT 1 FROM files m WHERE m."folderId"=child.id
    AND m."userId"=child."userId" AND m."isFolder" AND NOT m."isDeleted"
    AND m."parentId" IS NOT DISTINCT FROM child."parentId")
)`;
export const visible = `NOT f."isDeleted" AND NOT f."isFolder" AND f."userId"=$1
  AND (f."parentId" IS NULL OR (f."parentId">0 AND EXISTS (SELECT 1 FROM visible_folders v
    WHERE v.id=f."parentId" AND v."userId"=f."userId")))`;
export const verified = `f."contentGeneration" IS NOT NULL AND f."contentSha256" ~ '^[0-9a-f]{64}$'
  AND f."contentSize"=f.size AND f.size>=0`;
export const fileColumns = `f.id,f.name,f."parentId",(SELECT p.name FROM folders p WHERE p.id=f."parentId" AND p."userId"=f."userId") AS "parentName",f.size::text AS size,f."mimeType",f."updatedAt"`;
const category = `CASE
  WHEN f."mimeType" LIKE 'image/%' THEN 'images'
  WHEN f."mimeType" LIKE 'video/%' THEN 'video'
  WHEN f."mimeType" LIKE 'audio/%' THEN 'audio'
  WHEN f."mimeType" IN ('application/zip','application/x-7z-compressed','application/x-rar-compressed','application/vnd.rar','application/x-tar','application/gzip','application/x-gzip') THEN 'archives'
  WHEN f."mimeType" LIKE 'text/%' OR f."mimeType" LIKE 'application/vnd.openxmlformats-officedocument.%'
    OR f."mimeType" LIKE 'application/vnd.oasis.opendocument.%'
    OR f."mimeType" IN ('application/pdf','application/msword','application/vnd.ms-excel','application/vnd.ms-powerpoint','application/rtf') THEN 'documents'
  ELSE 'other' END`;
// A folder deletion does NOT mark each descendant file isDeleted. Walk the
// trash roots as the existing emptyTrash operation does. Inconsistent ancestry
// is not actionable and remains separate from visible files and trash.
export const classifiedSql = `${visibleFoldersSql},
trash_folders(id,"userId") AS (
  SELECT id,"userId" FROM folders WHERE "isDeleted" AND ($1::int IS NULL OR "userId"=$1)
  UNION
  SELECT child.id,child."userId" FROM folders child JOIN trash_folders p
    ON p.id=child."parentId" AND p."userId"=child."userId"
), classified AS (
  SELECT f.id,f.size,f."storageLocationId",${category} AS category,
    (${verified}) IS TRUE AS verified,
    f."contentSha256",
    CASE WHEN f."isDeleted" OR EXISTS(SELECT 1 FROM trash_folders t
      WHERE t.id=f."parentId" AND t."userId"=f."userId") THEN 'trash'
      WHEN f."parentId" IS NULL OR (f."parentId">0 AND EXISTS (SELECT 1 FROM visible_folders v
        WHERE v.id=f."parentId" AND v."userId"=f."userId")) THEN 'active'
      ELSE 'unclassified' END AS state
  FROM files f WHERE NOT f."isFolder" AND ($1::int IS NULL OR f."userId"=$1)
)`;
export const groupedAllocationSql = `${classifiedSql}
SELECT state, category, count(*)::text AS count, COALESCE(sum(size),0)::text AS bytes, count(*) FILTER(WHERE size<0 OR size IS NULL)::text AS invalid
FROM classified GROUP BY state,category`;
