# Office preview implementation plan

**Goal:** Preview genuine DOCX/XLSX/PPTX in the existing PDF viewer, read-only.
**Architecture:** bounded archive validator + separately confined fixed LibreOfficeKit adapter + confined PDF rasterizer in the existing preview-worker. Local/external preview adapters recheck live identity before delivering inert PDF through authenticated routes.
**Tech stack:** TypeScript, Python stdlib ZIP/XML validator, Alpine LibreOffice, Poppler, native Landlock/seccomp, React/PDF.js.
**Spec:** docs/superpowers/specs/2026-12-26-office-preview-design.md

1. Test-first archive and raster-PDF primitives: valid types, macro/external parts, path/size/structure/worksheet limits, bounded PPM/PDF. Verify negative then positive.
2. Implement isolated worker RPC distinct magic and fixed native office commands, exact time/resource/concurrency bounds, validated raster-only output and fixed profile compatibility. Verify synthetic formats and malicious package in disposable Linux container; existing FFmpeg native tests unchanged.
3. Add personal and external authenticated routes; reuse secure local PreviewSources and external read lease; new bounded broker cache and final auth/identity check. Test denial on revocation/replacement and cache hit requires recheck.
4. Integrate both existing viewer UI routes; show explicit unsupported/limit state, keep original download deliberate. Test browser using genuine fixtures, and targeted then suite backend/frontend.
5. Update runbook and cumulative changelog draft, document limits; inspect signed installer/profile and source-contract changes. Commit isolated branch; no push, deploy or release.

Native qualification: the desktop CLI could not start without its IPC socket. The fixed, headless LibreOfficeKit adapter preserved the existing socket-free Landlock/seccomp profile. On disposable native x86_64 Linux, all three genuine two-page/sheet/slide documents produced raster-only PDFs; malformed/external-link inputs were denied, FFmpeg still worked, and the 256 MiB worker had no OOM (peak approximately 85 MiB). Existing sandbox, dimensions and IPC/runtime checks passed (4+6+29). Actual PDF.js rendering/navigation passed for six personal/library format combinations with these native-derived bytes, using synthetic authenticated route responses; HTTP authorization and identity were separately covered by backend tests. No TEST/PROD deployment or publication.
