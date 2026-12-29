# Canonical workspace hub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:executing-plans or superpowers:subagent-driven-development. Steps use checkbox syntax.

**Goal:** Keep the new hub and glass panels on every authenticated navigation, removing the legacy merged main route.

**Architecture:** Canonical home redirect with target-state compatibility; route-derived panel chrome independent of history. Internal links refer to explicit personal root instead of ambiguous /files.

**Tech Stack:** React 18, React Router 7, Vitest/Testing Library, TypeScript/Vite.

**Spec:** docs/superpowers/specs/2026-12-30-canonical-workspace-hub.md

## Constraints

- No backend or API path changes; preserve auth/owner/permission behavior.
- Do not change public share routes or PWA identity.
- Preserve explicit deep-link and target-state navigation and query/hash.
- Keep existing motion and responsive UI intact.

## Review focus

- Old bookmark, expired/anonymous session -> hub without file API/shelf mount.
- Direct nested folder, refresh and browser back/forward -> consistently glass panel.
- Favorites, search (including return state), activity and trash target root -> personal panel with located object, not hub.
- Missing access, hidden adaptive tiles and recovery links remain correct.
- Direct /files trailing slash, old PWA /files, query and case variations.

## Tasks

- [x] Add failing App-level regression tests in `frontend/src/workspace/canonicalRoutes.test.tsx` that exercise actual session+router with synthetic API responses. Verify red on canonical and direct-route cases.
- [x] In `frontend/src/App.tsx`, canonicalize the /files index via replace navigation before mounting any legacy content; route-derived section matching; remove old shelf imports and root injection. Keep providers and other routes.
- [x] Migrate personal root links in FileBrowserPage, ActivityPage, FavoritesPage, GlobalSearchPage, searchNavigation, private-sharing, external-libraries and trash navigation; keep API endpoints untouched. Normalize old search return origin and maintain links.
- [x] Update existing tests whose fixture route is now personal (not weaken assertions); rework legacy shelf integration test to dedicated library section, preserve access and admin gating.
- [x] Run new tests and all frontend tests, TypeScript/Vite build, synthetic browser route/refresh/history checks where possible; review git diff only isolated branch.

## Verification

- Baseline: 88 suites, 1297 tests passed.
- New App regression RED: 10 failures and 2 passes on the original code (legacy root, login, direct folder, location state, and search/favorites/activity). GREEN: all 14 App regression tests plus 9 search origin tests.
- Final frontend: 90 suites, 1320 tests passed. ESLint: zero errors, one pre-existing hook-dependency warning. TypeScript and Vite production build succeeded (existing chunk-size advisory).
- Built bundle with synthetic API: WebKit 26.6 and Chromium, 24 browser flows each across widths 1360, 740, 390, 320. Verified login from old bookmark, query/hash, adaptive hub with no legacy directory requests, nested panel, refresh, history, old authenticated alias, root search location/return. No horizontal overflow or page exceptions in these checks.
- No production/TEST backend access, no deployment, no change to user checkout.
