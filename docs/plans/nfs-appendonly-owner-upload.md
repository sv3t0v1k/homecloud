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

## D2, D3: подключение к доказанным A/B/C2 контрактам

D2: `NfsAppendCatalogue` работает только с текущим подписанным v3-профилем
и exact direct folder FH. В админке разрешается только явный список
upload_users этой папки; наследование, publish и legacy /upload закрыты.
Положительная canAppend появляется лишь после fresh reader FD/FH proof
действительно проверенного каталога. Явное включение:
`HOMECLOUD_EXTERNAL_LIBRARY_NFS_APPEND_UPLOAD_ENABLED=1`; по умолчанию
недоступно. C2 требует approved active generation до новой резервации и
до каждой отправки child; иной generation не разрешается по TTL/PID.

После durable DONE fresh reader inspect только точного final из
сохранённого intent (имя, FH, размер, signed ancestry, nlink1).
Под краткой транзакцией: свежий owner/session + explicit ACL, exact
current revision/generation/source, текущая pending visibility и точный
immutable terminal receipt. При отличающейся уже индексированной записи
ничего не менять. При отсутствии бережно копировать предыдущие строки
в новый generation, добавить только одну exact file row, CAS публикации;
старое поколение удаляется в той же транзакции. Лимит 50k записей и
консервативный лимит JSON 24MiB. Никогда не запускать общий scan от owner.
При fail-closed результат «сохранён, ожидает индексации», повторная кнопка
«Обновить список» проверяет только ту же DONE row, не raw upload.

D3: явная POST /:operation/cancel {revision} только для подтверждённой
пустой резервации или exact inspected missing; owner/session свежая даже
если read/upload ACL уже отозван. В PG неизменяемый cancelled tombstone;
ни одного файла/байта на NAS не удалять. Не разрешать cancel при любом
claim, prepared, publishing, partial, conflict или uncertain. Новый UUID
только после положительного терминального DONE/cancelled и отдельного
действия пользователя. Потеря связи — тот же operationId.
Если прежний generation действительно retired по C2, владелец может
явно собрать exact orphan evidence → uncertain → inspect/reconcile.
Ни один неизвестный результат автоматически не переотправляется.

Совместная local qualification на дереве после A/C1/C2 + B + D1/D2/D3:
218/218 backend (19 узких NFS suites), 44/44 FE (6 external-libraries suites),
оба production build, ESLint изменённых файлов. Synthetic reader/child,
реальные временные PostgreSQL/Unix-сокеты, JWT/HTTP fixture. Не реальный NAS,
не актуальная production topology и не подписанный Linux образ.
D3 `NfsAppendUploadModule` определён, но **не подключён** в AppModule.
Нужен явный следующий integration gate, отдельное точное правило ingress
для /nfs-append/:operation/body (1GiB, 375s, request buffering off, proxy
retry forbidden) и /advance (малый metadata body, 375s). Клиентский
предел 370s на запрос. Stage может занимать до 300s + короткие
проверки целевой папки и SQL. Интеграционный synthetic Linux proof должен
проверить лимит/отказы через фактический HTTP ingress, а также recovery.

## D4 — восстановление по журналу владельца, явный конфликт (B4)

База полного local integration: `54de794fd1d4893c982b13127e717eb99bcfc24e`,
tree `c5576ba1bb4adbc9c4d4894cddd498d774518346`.
GET точного base route возвращает до 100 незавершённых операций **только**
текущего аутентифицированного владельца exact зарегистрированного v3
source/target: `[{operationId,revision,state}]`. Никаких имён, хешей,
FH, claims, токенов, иных пользователей/источников. Короткая транзакция
fresh session + точная source association; не читает NAS. Доступен для
собственных операций даже при отозванном upload ACL/недоступном mount.
Вся raw запись/обычный status по-прежнему проверяют свежие права и reader.
При отсутствующем source registry нужен оператор. Переполнение списка
закрывается, не считается пустым. Терминальные строки не входят в список.

UI перед новой записью требует успешное чтение owner-журнала. После
перезапуска вкладки/браузера список восстанавливается с сервера, даже если
sessionStorage потерян. Операция выбирается явно; повторная отправка только
того же operationId с точным исходным файлом; отдельную новую загрузку
пользователь выбирает осознанно после просмотра списка (не глобальная
очередь). Переживающий браузер указатель хранит **только** owner и opaque
library/folder key; «Проверить загрузки NFS» в «Мои файлы» доступно даже
если библиотека исчезла из нормального списка. Не хранить имя/размер/хеш/
байты файла или credentials. Другой owner не получает список/указатели.
При положительном empty state можно явно отменить exact revision даже
при недоступности подробностей. При неизвестном статусе никакого raw retry.

Новая резервация дополнительно предварительно проверяет только положительный
видимый индексный конфликт exact path/source/target/ACL
(`NFS_APPEND_NAME_EXISTS`, 409), до writer readiness и durable reserve.
Не доказательство отсутствия: stale index и гонка остаются; native LINK
без замены/EEXIST окончательны. Скрытый pending FH не раскрывается этой
проверкой. Existing exact operation повторно не запрещается предчеком.

Подтверждённое B4 состояние `discard-conflict` даёт отдельную явную кнопку
«Удалить только свою временную копию». POST /:operation/cancel со строго
`{revision,kind:"discard-conflict"}`, без FH или имени от клиента.
При `discard-waiting` тот же запрос только собирает exact reap evidence;
следующая явная попытка использует сохранённый B4 intent. Generic advance
никогда не удаляет временный файл. Конфликтная терминальная отмена
`cancelled-conflict` отличается от пустой `cancelled`; существующий
пользовательский final не удаляется/не перезаписывается.

D4 совместная local qualification: **231/231 backend**, 19 suites,
**45/45 frontend**, 6 suites; production builds, targeted ESLint PASS.
Реальные isolated PostgreSQL/Unix sockets + synthetic reader/child, HTTP
fixture. Проверены browser storage reset, независимое добавление в другой
вкладке, lookup после ACL withdrawal, owner/folder separation, явное
разрешение конфликта и отказ положительного имени до резервации. Никаких
реальных NAS/VM/TEST/PROD/GitHub действий. AppModule не активирован.

## D4 actual Chromium + narrow review correction

Exact D4 `a82632764e69cd38189688d99ff1aaebedd826fa` frontend dist:
Chromium 153.0.8010.12, dedicated browser context and temporary mock HTTP
on 127.0.0.1 only. A real tab closed; sessionStorage operation pointer
absent in new tab; owner journal returned original UUID, explicit select
did not issue mutation. Another tab saw that same outstanding operation,
only explicit independent upload created distinct UUID. With library
hidden and ordinary status 404, recovery shelf (opaque target only)
listed own pending row, recovery dialogue offered no new/raw upload;
explicit empty cancel marked original cancelled, second remained done.
Exactly 2 reserve, 2 raw body, 2 advance, 1 cancel. No live service.

Local evidence SHA256:
- script a31d3f4743684a2913865bccee4b6eba265f7d2ea70bd214c7360c89fb9cb639
- log a17e5d0dab7aa4f310692af0cb73edd7f019cc7cdbe6d0325189ce672259d3be
- dist/index.html ea18580cbe5151f5772ea272acbe45eb3d61804c51e4a83f38f540057a81549c
- reopened screenshot 610689f3c4bf6f8517449e7670cdde9ce13bc2ad76ea15e6f325c49b16ee847c
- offline screenshot e72c31a72fa44a4acdcb0b09dbe437945d6f16ec1688f2f05d2f9cfdd48bdd33

Review found and reproduced a visibility flaw in positive-only indexed
name precheck: a writable parent with an unreadable child folder returned
true before reserve (RED actual isolated PG). Corrected by checking the
child's effective read ACL in the same locked current catalogue snapshot,
in addition to existing pending/FH visibility; unreadable child and absent
name now produce the same result. Readable child remains positive; native
EEXIST authoritative. 6/6 catalogue tests GREEN, backend build/ESLint PASS.
No frontend change from the Chromium-qualified exact D4.

## Signed owner transport compatibility (frontend)

The earlier /:operation/body, /advance, /cancel paths above were local
draft routes. Active signed ingress pins its exact configuration. Do not
change it to enable this feature. Frontend splits metadata and heavy work:

- GET exact base outstanding, GET base/:operation status and POST base
  reservation remain unchanged.
- Heavy stage/advance/cancel: POST exact
  `/api/v1/external-libraries/:id/folders/:folder/upload`, the existing
  owner upload streaming location, with all three strict headers:
  `X-HomeCloud-NFS-Append-Action: stage|advance|cancel`,
  `X-HomeCloud-NFS-Append-Operation: <canonical exact UUID>`,
  `X-HomeCloud-NFS-Append-Revision: <canonical decimal revision>`.
  No query selector and no legacy X-Upload-Name/X-Upload-Request headers.
- Stage sends only original File, Content-Type application/octet-stream.
  Advance/cancel use application/json, exact {revision} or explicit
  {revision,kind:"discard-conflict"}. Header/body revision identical.
  Response remains the same owner UploadView. No automatic replay on an
  unknown outcome. Browser operation deadline 240s, below signed ingress
  245s; backend writer/HTTP deadline must be aligned separately.

Exact base `80db638786d4969c26c2400d63eb6b9e26dbec37`. Frontend RED
with old routes 6/9 failed, then 9/9 GREEN; all 45/45 external-library
frontend tests, production build and focused ESLint completed. Actual
Chromium 153.0.8010.12 loopback HTTP mock inspected the transmitted
headers/content type/original file length & SHA; no legacy headers/query.
Real tab close/reopen selected same UUID with no mutation; another
explicit upload got a different UUID, previous body never replayed;
offline recovery exact empty cancel. Exactly 2 reservations, 2 raw bodies,
2 advance, 1 cancel. No live NAS, VM, TEST/PROD or publication.

Local evidence SHA256:
script 3ca0fb323b8446bc3439986dee8c1e7c2cf3a9d7accc82fd8f923ebe9636ab24
log 59b817b1d2a3af82a003d1093d4f919031515a385c9c3bc95169f6975d749998
dist/index.html 09d89bf521f6e9f7e8eeb15850a45d3e79d4e888412bae83c09fd82a6bd4f484
