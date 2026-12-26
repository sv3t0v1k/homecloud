# История версий файлов — профильный план

> **Для исполнителя:** `superpowers:executing-plans`, поэтапный RED/GREEN.

**Goal:** Явная замена и восстановление обычного файла без потери идентичности и без неявного удаления.
**Architecture:** Неизменяемые объекты и транзакционные ссылки; предыдущий объект принадлежит истории, текущий — логическому файлу. Сначала доказательство SHA/размера SSD, затем закрытая схема версии, публикация и очистка, затем API/UI и эксплуатационная квалификация.
**Tech Stack:** NestJS, PostgreSQL, TypeORM, React, существующий SSD journal.
**Spec:** `docs/superpowers/specs/2026-12-27-homecloud-1.1.2-design.md`.

## Обязательные ограничения

- Три версии всего (две предыдущие); настраиваемый лимит, никакого тихого удаления; история и корзина входят в квоту.
- Владелец и действующая видимость, неизменные ID, имя, папка, избранное и ссылки; новое поколение каждого изменения содержимого.
- NFS и публичная замена исключены; существующая обычная загрузка не меняет семантику.
- Сначала SSD→HDD, HDD-only только после самостоятельной квалификации; неподтверждённый режим явно отключён.
- Ни старый uploadId, ни cleaned receipt, ни исторический checksum без дополнительного доказательства не определяют текущую идентичность.
- Никаких PROD, remote push, PR или выкладки.

## Профильные шаги

1. [ ] RED: расширить реальный PG fixture `backend/src/uploads/ssd-finalization-store.postgres.spec.ts` для production SSD и проверить завершение с generation/SHA/size. GREEN: `ssd-finalization-store.ts` production insert аттестует уже проверенный digest; isolated historical mode не меняется. Регрессия journal, public/owner, legacy + сборка.
2. [ ] RED: `backend/src/files/file-versions.postgres.spec.ts`: ограничения history/owner/immutable placement, запрет опасного down, default 3, unique active intent. GREEN: migration `1792833700000-CreateFileVersions` три таблицы `file_versions`, `file_version_operations`, `file_version_cleanup`; `file_versions` хранит FK file RESTRICT, placement, size/MIME/checksum, аттестацию, время; операции содержат request digest, expected generation, session ID и состояния; cleanup сохраняет независимое evidence после удаления владельца. Точный schema manifest согласовать с интегратором.
3. [ ] RED: транзакционные сценарии замены и restore, CAS/ACL/limit/quota, повтор запроса, отмена/падение; GREEN: `file-versions.service.ts`, owner-only admission с targetId/generation, session binding, reservation before finalizer publication, атомарное перемещение указателя и storageUsed+new bytes. Restore меняет указатели и generation, оставляет размер истории/квоту; `preview_file_generation` trigger требует двухэтапной reattestation в одной транзакции. Источник доступен только при cleanupState=cleaned. Не включать API, пока независимая физическая проверка и cleanup не реализованы.
4. [ ] RED: конфликт с перемещением/корзиной/удалением/предком/аккаунтом и pending journal, аварийное завершение, потеря ACK, повтор исторического upload. GREEN: блокировки под user lock, точный identity-bound cleanup и terminal receipt, восстановление pending; hard delete файла/папки/аккаунта журналирует все объекты. `files.service.ts`, `admin-user-deletion.service.ts`, `ssd-finalization-store.ts`, `ssd-finalization-recovery.ts`, `ssd-uploads.service.ts`, при поддержке HDD `uploads.service.ts`.
5. [ ] RED: API/браузер: только explicit owner replacement, context menu, история и restore, управление лимитом и ручное удаление. GREEN: `files.controller.ts`, upload DTO/`uploads.controller.ts`, `frontend/src/files/{FileBrowserPage.tsx,api.ts,upload.ts,uploadQueue.ts}`, новые тесты; без истории на NFS/public, без раскрытия paths/hash. Проверить 320/390/narrow Mac; checksum, Range, preview, архивные capability и ссылки после reattest.
6. [ ] RED: restore old/new backup, pending journals, все SHA и квота после удаления/trash, fail closed. GREEN: `scripts/restore.sh`, `scripts/recovery-pending.sql`, `scripts/reconcile.py`, worker guards; согласовать registry и fixtures с интегратором; storage archive сохраняет исторические объекты. Учет в анализаторе отдельно, activity hook replace/restore после атомарного commit.
7. [ ] Квалификация: scoped PG `HOMECLOUD_TEST_DATABASE_URL=... npm test -- --runInBand file-versions.postgres.spec.ts ssd-finalization-store.postgres.spec.ts legacy-publication.postgres.spec.ts files.service.postgres.spec.ts storage-accounting.postgres.spec.ts cancel-public-ssd.postgres.spec.ts`; frontend `npm test -- FileBrowserPage upload fileVersions`; lint/build; restore schema/preflight; signed TEST stock 1.1.1→1.1.2 отдельно и независимое ревью. Частичная реализация не считается готовой функцией.
