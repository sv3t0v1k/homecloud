# План реализации: большая загрузка NAS

- [x] P0. Проверить feasibility native NFSv4.2 ALLOCATE на синтетических VM 9112/9114; отдельно проверить серверный st_blocks и свободное место, повтор чанка/переоткрытие, >1 GiB SHA, no-clobber. LOCK: не использовать реальные данные, восстановить только созданные временные настройки.
- [ ] P1. TDD native stage descriptor primitives, FALLOCATE and positioned writes with own identity and safe cancellation, strictly separate capability. RED then GREEN Linux fixture. Retain proven existing no-clobber publication.
- [ ] P2. TDD immutable journal protocol discriminator, durable capture cursor/last receipt, claim/release and recovery invariants; migration appended after 63, real PG replay/restore. Public and legacy unchanged.
- [ ] P3. TDD writer IPC, capability enrollment and fencing. Begin/chunk/status/verify/commit/cancel exact proof. Failure matrix incl. generation replacement and missing/changed root, ENOSPC, conflict, interrupted writes/ACK.
- [ ] P4. TDD owner HTTP/controller/admission, status and per-chunk authorization; existing pinned ingress, no signed site-edge alterations. Integrate catalogue visibility and recovery guards; real HTTP/PG and native NFS tests.
- [ ] P5. TDD UI resume and truthful transfer centre. Use agreed visual and existing design components; test browser at 1360/620/390/320, reselect mismatch, read-only, all transfer states.
- [ ] P6. Independent review, target/full tests, lint/build, exact migration/backup and signed edge compatibility, qualified real synthetic >1GiB, publish candidate only after all gates. No PROD. Separate decision/normal UI TEST after readiness report.

### Evidence 28.12.2026
P0: direct libc fallocate on real synthetic NFSv4.2 (no sparse fallback) returned 0 in 5.29 ms. Allocated and actually written 1,082,130,432 bytes; server allocated 1,082,134,528 bytes. 129 × 8 MiB sequential writes with fsync, repeated first part and close/reopen at part 64. Source/client SHA-256 `a9c645ee312fa9c81f92e0bf9292c92b1e13d21e7dfd63f2f9e2dfa49ee49b17` matched direct NAS SHA; same-name foreign fixture unchanged, final nlink=1. Temporary files, export and network rules removed; VM9112/9114 stopped. This is feasibility, not product qualification.
P2 preliminary pure cursor: RED 4 positive behavior failures; GREEN 58 total focused tests (14 new + 44 legacy), targeted ESLint exit 0. No durable DB/writer/API yet.
