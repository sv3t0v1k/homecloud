# HomeCloud 1.1.3 — центр передач: локальная квалификация

База TEST: e425cd3bbf6854419a73a1a4a240c65373d1ca4a. Проверка 28.12.2026.
Статус: локальная реализация Task A, не подписанный релиз и не установка на серверы.

- Один существующий owner-scoped UploadQueueProvider; кнопка центра передач в шапке на desktop, в WorkspaceDock на ширинах до 900 px. Общая модалка сохраняет маршрут, выбор объектов и текущую очередь. В гостевую очередь не вмешиваемся.
- В работе, Требуют действия, Завершены. Отдельно принятые сервером байты и стадия сохранения: индикатор без value только во время реальной финализации, успешный статус только после штатного receipt. Ожидание исходного файла и ожидание действия не имитируют финализацию. Pause/resume, восстановление исходника, retry, cancellation и tree recovery используют действующие контролы. Не изменены concurrency, per-file locks или серверная запись.
- Скачивания в браузер (основное хранилище, ZIP, внешние библиотеки) — ограниченная in-memory регистрация handoff, не подтверждение скачивания. Без URL/capability/token; при смене owner состояние очищается, поздний результат не передаётся новому owner. Внешние операции показываются только во время живой private формы, исчезают при unmount/idle. Никаких обещаний о продолжении загрузки другой страницы или новом лимите append.

## Результаты

- RED: не найден launcher «Передачи» до реализации; native/external handoff и live registrations отсутствовали.
- GREEN: 78/78 frontend test files, **1211/1211 tests**. Existing queue, folder/search navigation, resume/ownership, new owner transition, indefinite saving, external guest exclusion exercised. Lint: 0 errors, 1 previously existing hook warning. TypeScript + Vite build PASS (existing bundle size warning).
- Синтетический production build browser QA: 1360, 620, 390, 320 px PASS, один launcher ≥44 px, modal no horizontal overflow, reduced motion, route/selection/focus preserved, restore requires source where necessary, confirmed bytes not confused with persisted file. Fixture uses isolated localhost only, synthetic API; no actual server data or credentials. Script: `qa/hc113-transfer-center-browser.cjs`. Build frontend first; run with installed Playwright Core (optional `HC_PLAYWRIGHT_MODULE`, `HC_CHROMIUM`, `HC_QA_DIR`).
- Full Linux/real PostgreSQL, actual signed TEST and release qualification remain integration gates. No push, merge, or deployment in this workstream.
