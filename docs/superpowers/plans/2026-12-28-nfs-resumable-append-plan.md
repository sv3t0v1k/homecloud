# План реализации: большая загрузка NAS

- [ ] P0. Проверить feasibility native NFSv4.2 ALLOCATE на синтетических VM 9112/9114; отдельно проверить серверный st_blocks и свободное место, повтор чанка/переоткрытие, >1 GiB SHA, no-clobber. LOCK: не использовать реальные данные, восстановить только созданные временные настройки.
- [ ] P1. TDD native stage descriptor primitives, FALLOCATE and positioned writes with own identity and safe cancellation, strictly separate capability. RED then GREEN Linux fixture. Retain proven existing no-clobber publication.
- [ ] P2. TDD immutable journal protocol discriminator, durable capture cursor/last receipt, claim/release and recovery invariants; migration appended after 63, real PG replay/restore. Public and legacy unchanged.
- [ ] P3. TDD writer IPC, capability enrollment and fencing. Begin/chunk/status/verify/commit/cancel exact proof. Failure matrix incl. generation replacement and missing/changed root, ENOSPC, conflict, interrupted writes/ACK.
- [ ] P4. TDD owner HTTP/controller/admission, status and per-chunk authorization; existing pinned ingress, no signed site-edge alterations. Integrate catalogue visibility and recovery guards; real HTTP/PG and native NFS tests.
- [ ] P5. TDD UI resume and truthful transfer centre. Use agreed visual and existing design components; test browser at 1360/620/390/320, reselect mismatch, read-only, all transfer states.
- [ ] P6. Independent review, target/full tests, lint/build, exact migration/backup and signed edge compatibility, qualified real synthetic >1GiB, publish candidate only after all gates. No PROD. Separate decision/normal UI TEST after readiness report.
