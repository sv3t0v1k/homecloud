# Liquid Glass Motion Polish Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Add physically compact upload dock and responsive real-state feedback without modifying transfer operations.

**Architecture:** Keep UploadManager and existing WorkspaceDock; use an inert disclosure wrapper and CSS grid/width transitions. Extend shared ToastProvider with decorative success mark for real successful operations and an optional favorite mark.

**Tech Stack:** React, TypeScript, CSS, Vitest, Playwright.

**Spec:** docs/superpowers/specs/2026-12-26-motion-polish.md

## Global Constraints

No changes to upload/auth/favorite mutations, progress inputs, retry, pause, or server APIs. Status text and accessibility remain authoritative; no added dependency. Reduced motion is respected. Mobile selection dock remains independent.

## Review Focus

- Resolve true server completion versus 99% transfer or saving; no premature check.
- Collapse accessibility/focus and queue surviving folder navigation.
- Pending/failed favorite request must never celebrate.
- 320/390/768/1280 px queue, selection, and toast stacking, no overflow.
- Reduced-motion preference removes all new animation and transition effects.

### Task 1: upload disclosure and status

- [x] Extend existing moving.bin test in FileBrowserPage.test.tsx: assert inert + aria-hidden when collapsed, focus retained, data-transfer-phase uploading/saving/completed, check only after server confirms.
- [x] Run targeted test and observe missing behavior.
- [x] Add disclosure wrapper in FileBrowserPage.tsx; CSS transition in upload-dock.css/shell-extras.css. Preserve existing accessible controls and queue contents.
- [x] Run targeted and full frontend tests.

### Task 2: confirmed success feedback

- [x] Test success toast mark and favorite pending/rejected/success in toast.test.tsx and FavoritesPage.test.tsx before editing production.
- [x] Run targeted tests; confirm expected RED.
- [x] Add optional favorite success decoration in ToastOptions/ToastProvider, set only after confirmed PUT. Style icon once; no delays, repeated responses, or motion in reduced-motion.
- [x] Run targeted tests, full suite, lint/build; browser test actual React routes with mocked network, inspect screenshots. Update DESIGN and CHANGELOG; commit local branch only.
