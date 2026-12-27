# Анализатор хранилища — план реализации 1.1.2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans.

**Goal:** логическое распределение, крупные файлы и подтверждённые дубликаты без изменения данных.
**Architecture:** отдельный модуль NestJS, SQL только по метаданным, снимок REPEATABLE READ READ ONLY; личные строки ограничены видимым деревом владельца, общесерверный результат только агрегаты. UI в существующих настройках.
**Tech stack:** PostgreSQL, TypeORM, NestJS, React/Vitest.
**Spec:** docs/superpowers/specs/2026-12-27-homecloud-1.1.2-design.md §4.

## Ограничения
- Не читать содержимое файлов, NFS, пути и legacy checksum; не менять квоту, данные, операции, загрузчики.
- Приоритет строгой видимости папок с активным зеркалом и принадлежностью владельцу; корзина включает потомков; неясные метаданные выделяются отдельно.
- Проверенная идентичность: generation != null, contentSha256 64 hex lowercase, contentSize=size.
- Decimal strings, limit 1..50, keyset cursor, bounded read-only transaction 2s/lock 1s, не более 4 in-flight и 1 на владельца.
- Админ видит только тип/место, не файлы, хеши или владельцев; TLS/guard действующей авторизации и повторная проверка перед возвратом.
- История версий: интерфейс StorageAnalyzerHistoryReader; точная таблица интегрируется отдельным адаптером. Не выводить недоказанную величину как ноль.

## План
- [ ] RED: PostgreSQL fixture: same SHA own files, foreign file, wrong/missing SHA, hidden folder/mirror, trash root, zero size, malformed scalar; assert summary, members/large pagination, admin aggregate/403, no hidden info/FS mutation.
- [ ] Реализовать StorageAnalyzerService, controllers, module. DTO явные, запросы параметризованы. Индексы migration 1792833800000.
- [ ] GREEN: profile PostgreSQL + HTTP route/guard tests, lint/build.
- [ ] RED: Vitest personal summary/large/duplicates, pagination/error/owner change; admin view only aggregate and GET.
- [ ] Реализовать вкладки «Обзор», «Крупные», «Дубликаты» внутри «Хранилище» и раздел распределения в диагностике. Проверить RTL, widths 320/390/narrow Mac где доступно.
- [ ] GREEN: профильные + полные релевантные suite, lint/build, git status/diff, commit.
