# Office preview: read-only DOCX / XLSX / PPTX

Goal: open modern Office documents in the existing PDF viewer, with original download an explicit action. Do not edit documents or add legacy/macro-enabled formats. The familiar viewer, loading/error states and existing local/external permissions stay unchanged.

## Approaches
Client HTML/Office parsing expands browser attack surface and has unreliable layout. A networked or privileged conversion service expands trust. Use the existing networkless preview service with an independently confined LibreOffice executable and flatten every page to bounded raster pixels before creating a minimal, inert PDF. Preserve FFmpeg's existing executable, protocol and native restrictions. Test the existing resource profile first; if needed, qualify an exact bounded profile revision in both installer and updater with bidirectional compatibility, never unlimited resources.

## Contract
Authenticated personal and external (including NFS) sources are captured through their existing secure descriptor/lease. Full SHA-256, source generation or indexed identity, actor, authorization/visibility state and format bind each process-local bounded cache entry. Authorization and identity are checked again after conversion and on cache hits. Never hold DB locks through conversion or remote I/O. No cache on disk, no original office bytes to browser, and no new guest capability.

Allow only genuine DOCX/XLSX/PPTX OOXML ZIP; 5 MiB compressed, 32 MiB expansion, bounded entries and per-entry size, no ambiguous paths, malicious relationships, external objects, macros, active scripts, DTD/entity declarations or encrypted ZIP. Fixed process commands, no shell and no document-supplied path. Private scratch, no network/credential/storage mounts, seccomp and Landlock, no fork beyond threads, exact executable allowlist, fixed timeout and bounded output. Fail closed if confinement is missing. One office render at a time; original media jobs cannot race it for scratch/memory. Raster pages at bounded resolution (no active PDF objects/links), max 30 pages, 8 MiB final derived PDF, 20 million pixels total. Spreadsheets are exported one page per bounded sheet (explicit refusal on oversized workbook/sheet rather than silently truncating). Errors stay generic and allow intentional original download.

Tests use synthetic genuine office documents; invalid/active/external/oversized ZIP, cache identity and authorization/revocation, abort and renderer confinement, browser PDF rendering; no deployment to existing servers.
