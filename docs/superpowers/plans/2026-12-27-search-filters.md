# Умный поиск — план реализации
> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:executing-plans.

**Goal:** расширение Spotlight по метаданным без расширения области доступа.
**Architecture:** единый GET, фиксированные параметризованные SQL-предикаты над существующим деревом видимости; единый нормализованный ключ критериев для URL, Spotlight и кэша.
**Tech Stack:** NestJS, PostgreSQL, TypeORM, React, Vitest.
**Spec:** docs/superpowers/specs/2026-12-27-homecloud-1.1.2-design.md §2.

## Ограничения
- Текущие ACL и DTO, ограничения 12/60 с, SQL 2 с, page 1–50, offset 0–10000, literal ILIKE.
- Фильтры AND: type (группы известных расширений документов/изображений/видео/аудио/архивов, либо folder), ext (точное конечное расширение ASCII, без точки), minBytes/maxBytes (inclusive decimal bigint), modifiedFrom/modifiedBefore (UTC ISO, inclusive/exclusive).
- Все активные фильтры кроме folder исключают папки. Folder несовместим с ext/size, но допускает дату. q необязателен только с фильтром. Даты фиксируются при применении. Не читать содержимое; тип — предполагаемый формат по расширению.

## Задачи
- [x] RED: HTTP filter-only 200, malformed/unknown/repeat/empty 400; PG combines filters, excludes orphan/trash/foreign, boundaries and exact suffix.
- [x] GREEN: search-input.ts, files.controller.ts, files.service.ts; migration 1792833500000: partial indexes owner+size, owner+updatedAt, owner+extension, folders owner+updatedAt. Keep legacy findAll unchanged.
- [x] RED: searchApi.test.ts filter URL canonicalization, roundtrip, exact bigint, filter-only; useGlobalSearch tests distinct filter cache keys, cancellation and logout.
- [x] GREEN: searchTypes.ts / searchApi.ts / useGlobalSearch.ts criteria and canonical page key; preserve old query-only signatures where practical.
- [x] RED: GlobalSearchPage.test.tsx filter-only selection Apply, changed offset reset, clear, mobile/keyboard.
- [x] GREEN: GlobalSearchPage.tsx inline and route criteria, SearchFilters.tsx accessible expandable glass panel, CSS responsive. Apply one request; cancel restores applied criteria.
- [x] Verify focused unit+HTTP+real PG suites and EXPLAIN; frontend lint/build, review diff/status. Full integration suite by root. No deploy.

Профиль выполнен; ограничения и команды: docs/evidence/global-search-gs1c/acceptance.md. Общий Linux/restore/подписанный TEST — отдельная интеграционная проверка root.
