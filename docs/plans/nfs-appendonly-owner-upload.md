# Owner-facing NFS v3 append API/UI (isolated D)
Base 0aaa249303554322f89dc9624c52202c36714c5c. No module registration,
ingress activation, external-library service changes, signed payload or live
system. Trusted resolver and post-DONE publication are integration gates.

## Scope
Only an authenticated owner with explicit read+append ACL to the exact
signed direct target. Separate API; no public/guest write, path override,
rename, move, delete, overwrite or local-v1/RO-v2 behavior change.
Inject the trusted NfsAppendUploadTarget. Resolve target and session freshly
before operation; after long stage/publish/proof, re-resolve before receipt.
A commits exact owner/target/admission within durable transaction; B must
prove target ancestry/FH outside SQL locks. C2 must prove active writer
generation before admitting new reservation, and independently before each
dispatch. No default trusted resolver or writer supplied by user input.

Route base: `/api/v1/external-libraries/:id/folders/:folder/nfs-append`
- POST base: exact {operationId,finalName,size,sha256}, size decimal <=1GiB.
- GET /:operation: owner/source-scoped exact operation status, no listing,
  no private stage/source/intent/claim/FH/hash metadata.
- POST /:operation/body?revision=: exact original octet-stream,
  canonical Content-Length matching reservation; no transfer/content
  encoding; complete HTTP request required. Bounded chunks; no multipart.
- POST /:operation/advance: exact {revision}. Server maps current state to
  collect/inspect/link/reconcile. No arbitrary client action, no automatic
  raw retry or owner scan; only new exact admission can dispatch raw write.
- Service maps durable phase and hold into distinct UI states. Only exact
  durable `done` triggers trusted target-specific refresh; index failure
  is not upload failure, and must not trigger another raw write.

Before registration, add narrow exact stage ingress route (both signed
ingress/frontend template as applicable) allowing 1024m, request buffering
off, original Content-Length, HTTP/1.1 upstream and total/read timeout
covering the bounded writer timeout (>=310s); no proxy_next_upstream on
mutations. Other routes small metadata. Check actual signed ingress,
runtime body-parser behavior, private socket/host generation, true raw
HTTP+NFS on synthetic Linux in final integration.

## UI
Existing external folder actions and dialogue. `canAppend` is separate
from legacy `canUpload` and `canPublish`; NFS browse remains read-only
projection. The admin editor requires explicit positive `appendTarget`
on exactly enrolled folder, never grants publish. Legacy guest/local
components unchanged. Owner form hashes full file incrementally through
existing bounded SHA code; browser upload progress never claims durable
100%; stage/finish/check are named separately. No auto retry after an
unknown result. Exact opaque owner+folder operation UUID is kept in
sessionStorage before first possible mutation, never filename, hash,
file content, credentials, or auto-start; on reopen read-only status.
Same reservation must match original digest before raw body may be resent.
No pointer silently discarded before terminal response.

## Evidence at D split
6/6 API tests (including actual temporary PostgreSQL 16.15 / Nest HTTP with
mocked trusted target and writer fixtures; JWT guard placement exercised
with fixture principals), 20/20 targeted FE tests in 3 suites (6 new UI
plus existing directory/interactions/admin). Backend and frontend production
build, targeted lint. No actual mounted NFS or transport proof in this
D qualification. The production resolver, exact done-file publication,
generation retirement, cancellation and scoped ingress/module registration
remain the dependent integration steps. No arbitrary non-admin reindex.
