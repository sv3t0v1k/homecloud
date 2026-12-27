# Коррекция неопределенного приема замены версии

**База:** 1d22090ea37c0fa7182a42c0f1111d499636a3c4. Только P1: длительная проверка исходного объекта, сетевой ACK, отмена/перезагрузка, точная квитанция restore. Сохраняем actor/sessionVersion/authFamily guards и лимиты; не изменяем очистку/права/подписи.

1. RED панель: повтор restore после сетевого сбоя и обновления истории должен использовать тот же fileId/generation/versionId/requestId. GREEN snapshot неизменяемого payload и безопасный retry, без нового намерения.
2. RED proof: отключение до чтения, в процессе чтения и после хеша до записи не создает session/history/restore. GREEN сигнал от HTTP close/aborted, проверка bounded native read по итерациям и под той же транзакцией перед mutation. Предусмотрен конечный срок проверки и освобождение FD/слота. Длительные timeout только для точных ingress locations, frontend явной замены/restore, без общих ослаблений.
3. RED очередь: потерянный admission ACK, 429/503 после него, cancel без uploadId, перезапуск, повтор исходника и точный owner replay. GREEN: подготовленный immutable input + ownerKey, persist до первого запроса; uncertainty remains sticky until proven result; отмена без uploadId только после точного replay+DELETE или авторитетной terminal confirmation, при неизвестности показывать pending, никогда «отменено». Не создавать несвязанных сессий.
4. Профиль: frontend tests, backend proof/PG, ingress route tests, build/lint, точный commit, независимый review. Нет remote/PROD.

## Результат квалификации

- Точные маршруты `POST /uploads/version-session`, `POST /file-versions/:id/restore`: срок read proof 870s, клиент 900s, наружный и внутренний ingress 930s; HTTP disconnect прекращает доказательство/транзакцию до мутации, уже совершённый commit разрешается точной квитанцией.
- `POST /uploads/version-session/recover`: только точный lookup под owner+actor lock. Не резервирует сессию; неизвестный/отсутствующий receipt не означает отмену. В локально сохранённом состоянии можно повторить проверку. Старый обычный endpoint явно отклоняет поля замены.
- Реальный локальный PostgreSQL: 180/180 профильных backend tests; frontend queue/panel 79/79; ingress static tests, оба build и lint (0 errors), diff check PASS. Полная интеграционная/нативная квалификация остаётся у root.
