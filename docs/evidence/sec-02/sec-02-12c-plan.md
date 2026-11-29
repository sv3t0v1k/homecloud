# SEC-02.12C Implementation Plan

> Для исполнения в той же ветке: фиксировать маленькие проверяемые коммиты; последний security review выполняет независимый агент.

**Goal:** получить проверяемое build-time provenance четырёх новых OCI digest и сделать его обязательным до исполнения/публикации.

**Architecture:** GitHub-hosted build подписывает OCI tar; отдельный publisher проверяет tar, сохраняет manifest digest при переносе в GHCR и подписывает OCI digest. Общий verifier применяет закреплённую signer/source policy в каждом потребителе.

**Tech Stack:** GitHub Actions, GitHub Artifact Attestations/Sigstore, `gh`, Docker Buildx, Python 3, существующие shell recipes.

**Spec:** `docs/evidence/sec-02/sec-02-12c-design.md`.

## Global Constraints

- Только существующая рабочая директория и ветка PR #102; без worktree, merge, RELEASE, VM100.
- Не подписывать старые digest и не ослаблять SEC-02.12B.
- Git-текст только на русском языке.
- Проверки: targeted tests → полный набор → lint → build.

## Review Focus

- Сервис PostgreSQL запускается до первого step: negative contract должен отвергать отсутствие `needs` на verifier.
- Подписанный чужим workflow digest: negative test должен отвергать чужой signer SHA/path/source.
- Подмена recipe после сборки: verifier должен сверять текущие bytes с lock и predicate.
- Различие tar и registry manifest: publisher обязан fail closed при изменении digest.
- Недоступность GitHub API/registry или отсутствие bundle: verifier обязан fail closed.

### Task 1: Trusted build и запись фактических digest

**Files:** `.github/workflows/sec02-oci-provenance.yml`, `scripts/ci/sec02-build-evidence.py`, `scripts/ci/test-sec02-build-evidence.py`.

- [ ] Добавить негативные тесты на неверный recipe hash, неверный OCI platform/manifest и несоответствие tar/registry digest; убедиться в RED.
- [ ] Реализовать проверку входного commit/recipe и OCI tar, минимальный matrix workflow build → signed tar → verify → publish → signed digest.
- [ ] Проверить targeted tests и YAML; получить независимый review workflow перед push.
- [ ] Коммит и push в ту же ветку; дождаться build run, проверить четыре реально подписанных новых digest и сохранить результаты.

### Task 2: Строгий verifier подписанного OCI provenance

**Files:** `scripts/ci/sec02-provenance.py`, `scripts/ci/test-sec02-provenance.py`, `scripts/ci/sec02-provenance.lock.json`.

- [ ] Добавить RED-тесты на подмену subject, signer, source, runner, role, recipe и пустой результат.
- [ ] Реализовать вызов криптографического `gh attestation verify` и строгую сверку его результата с lock и локальными recipes.
- [ ] Проверить targeted tests; записать только фактические значения из успешного build run.
- [ ] Коммит на русском языке.

### Task 3: Gate до первого использования и новые pins

**Files:** `.github/workflows/*.yml` по карте потребителей, `scripts/ci/install-oci-scanner.sh`, production locks/fixtures и их contract tests.

- [ ] Добавить RED-тесты на отсутствие prerequisite у job service, verifier после BuildKit setup, scanner pull без verifier и TEST/RELEASE write без verifier.
- [ ] Добавить prerequisite jobs/steps, включить их в terminal gates, обновить все четыре pins и тестовые fixtures.
- [ ] Проверить targeted tests, затем полный набор, lint и build; исправить только подтверждённые SEC-02.12C дефекты.
- [ ] Коммит и push; дождаться полного CI текущего HEAD.

### Task 4: Независимое заключение и итог

- [ ] Проверить фактические bundles, registry digest, CI logs, PR/base/HEAD и `git diff`/`git status`.
- [ ] Передать точный incremental diff независимому security reviewer; устранить блокирующие замечания с RED→GREEN тестом.
- [ ] Зафиксировать доказательства или объективный блокер в `docs/evidence/sec-02/`, обновить PR #102, оставить merge/RELEASE закрытыми до окончательного review.
