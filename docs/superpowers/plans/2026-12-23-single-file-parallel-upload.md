# Single-file parallel upload Implementation Plan

> Для исполнителя: TDD; изолированный клон публичного v1.0.7, без публикации релиза.

**Goal:** Одновременный приём 1–4 частей одного владельческого SSD uploadId, без параллельного запуска файлов в очереди.
**Architecture:** Существующий native root flock остаётся эксклюзивным. Координатор когорты одного uploadId удерживает одну ссылку на flock до освобождения последнего capability; короткая сериализация durable commit гарантирует корректность дублей и manifest.
**Tech Stack:** NestJS, Node, TypeScript, PostgreSQL, React.
**Spec:** docs/superpowers/specs/2026-12-23-single-file-parallel-upload-design.md

## Global constraints
Без изменений public/legacy, native lock, fsync, integrity, finalize/cancel/recovery; 4 максимальных слота, проверка физического запаса для каждого дополнительного слота, старый сервер — 1.

## Tasks
- [x] RED: одинаковый uploadId получает четыре ingress capability под одним flock, пятый и другой uploadId busy; после последнего release lock освобождается. Два параллельных чанка и повтор одного индекса сохраняют ровно две записи. Проверить отказ дополнительного слота при недостатке места.
- [x] GREEN: ssd-ingress-cohort.ts, ssd-uploads.service.ts; сериализовать получение lease и commit; refcount до завершения запроса, no changes to native C.
- [x] RED: на frontend объявленные 4 слота строят четыре активных частей одного файла; old API fallback и 2/4 по количеству частей.
- [x] GREEN: uploads.service limits, upload.ts, uploadQueue.ts; bounded fallback on deferred temporary failure; finalization unchanged.
- [x] Targeted tests, lint/build, полный применимый набор, независимый review критических изменений; isolated checkpoint. Не публиковать/не развертывать.

## Evidence / current gates
- 1.0.7 exact parent `49fef12efbe8fd85328ef20402ca6393a6b4f600`.
- Portable RED/GREEN cohort, extra-space busy, duplicate, early disconnect/close errors; 47 tests in two suites passed; independent native exclusive flock test passed.
- Browser queue 4-way success, single-file admission, deferred busy downshift to 2 with resume and no repeated confirmed index. Full frontend 913 passed, including downshift and throughput probe tests.
- Full backend on Linux after native build: 2073 passed, 634 skipped (PostgreSQL gated). Backend production-file lint and both builds passed; baseline lint errors in unchanged code (ssd-update-admission.ts, ssd-uploads.service.spec.ts).
- Actual authenticated HTTP + migrated PostgreSQL + native flock: all four concurrent requests returned 200, manifest 3 unique parts, uploadedSize=6. Первый tmpfs target был корректно отклонён штатной проверкой ext4/XFS; ext4 TMPDIR + tmpfs SSD: native owner/public HTTP E2E оба прошли, verified payload, replay, одна публикация; без обхода защит.
- Rust independent RAM-backed checksum/assembly microbenchmark: 256 MiB Node 64KiB 1025 ms, Node 1MiB 755 ms, Rust 1MiB 426 ms. No change to release or product from this experiment.
- No prod/VM100 deployment, no tag, no release catalog mutation. No release or deployment. Ready for separate TEST integration after owner direction.

## Throughput qualification (23 декабря)
- Real HTTP + PostgreSQL durable commit, 8 MiB parts, nine runs per size, every part and whole SHA-256 verified, each staging session cleaned. 64 MiB: median 181/260/232 MiB/s (1/2/4). 256 MiB with actual JwtStrategy: 172/235/216 MiB/s, zero 429/503 retries in all 9 runs. Local RAM-backed SSD fixture, no real home-network or physical HDD speed claim.
- Evidence drove frontend policy: start 2, four-lane probe only with ≥12 missing parts, keep four only if ≥15% faster; bounded downshift after temporary failures. Independent review green. Targeted backend 144 tests passed after checkpoint restoration; full frontend 913 tests passed.
