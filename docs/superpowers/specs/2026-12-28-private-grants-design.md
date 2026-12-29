# HomeCloud — приватный доступ к личным файлам

Согласовано владельцем 28.12.2026 10:02: «Да, реализуй», после макетов «Поделиться» и «Доступно мне». Базовый TEST a9a532f2fcad6a03cc023246ca90e4898794588e, 62 миграции. Не релиз и не разрешение на выдачу реальных прав или обновление PROD.

## Цель и варианты

Дать одному зарегистрированному пользователю чтение файлов/папок другого, без публичной ссылки и копии. Расширить все owner-queries одним ACL было бы опасно для upload/delete/version; публичная capability не привязана к личности. Выбран независимый read-only контур с использованием уже проверенных низкоуровневых средств чтения, не выдающий полномочия владельца. Текущие owner/public/external маршруты остаются неизменными по семантике.

## Пользовательский контракт

- В «Поделиться» личный и публичный режимы; прежний публичный режим полностью сохранён. Личный режим: точный email активной учётной записи, предоставление доступа после явного нажатия, список выданных прав и отзыв. Не каталог пользователей, не автоподстановка имён по префиксу, не отправка писем. Ограничения на частоту и количество выдач; отсутствующий/неактивный адрес, self-share, IDOR отклоняются предсказуемо.
- «Доступно мне» — отдельный вход из корня «Моих файлов», с обычной навигацией папок, фильтром, владельцем и режимом «Только просмотр и скачивание». Существующий UI Liquid Glass 2.0, кнопки/модалка/форматы и hover/focus; на touch просмотр через меню. Нет кнопок загрузки, корзины, изменения, версии, републикации, мутаций или права владельца. Поиск только внутри разрешённого представления. Нет новых toolbar-дубликатов. Вход не засчитывает байты получателю.
- Грант относится к стабильному ID одного файла или mirror-ID папки, owner/recipient, режим READ, без копий/смены имени/владения. Папка включает текущих видимых потомков; перенесённый наружу недоступен. Замена содержимого файла владельцем меняет видимый текущий оригинал; версии не выдаются. При попадании в корзину объект/потомки недоступны, при восстановлении того же объекта право вновь эффективно только если не отозвано; UI поясняет это при выдаче. Отзыв окончателен для ID гранта; повторная выдача новый ID и не возрождает старый билет. Permanent deletion FK очищает зависимые права.
- Выдача/отзыв не меняют физические файлы. Никаких внешних/NFS грантов, guest write, whole-file global queues, collections/нового Cmd+K, передачи владения. Публичные ссылки независимо работают ранее.
- Принцип пользователя: удаление аккаунта владельца невозможно, пока имеются неотозванные выданные личные доступы. Явный админский отзыв отдельным действием (если владелец не может войти), затем штатное существующее подтверждённое удаление самого аккаунта. Админ не может читать файлы через этот механизм. Удаление получателя удаляет его права, но не чужие файлы. Не выполнять реального удаления при испытаниях.

## Авторизация и данные

Отдельная таблица private_share_grants: UUID grantId, ownerUserId, recipientUserId, targetFileId, createdAt, revokedAt nullable; READ единственное право, FK пользователей/объекта, unique active (owner,recipient,target), check distinct owner/recipient, indexes owner/recipient/target. Схема должна быть согласована с PostgreSQL и строгим restore gate, в том числе старой 39 tables / 62 migrations и новой точной схемой. Токены читающих сессий — отдельная область, хранят только SHA-256, привязаны к grantId, target file id, recipient auth family + sessionVersion, purpose, сроку и fingerprint content; ограниченный размер/TTL, никогда не в URL/логах/JSON. Не переприсваивать ownerUserId с клиента; owner вычисляется из выданного гранта. Все read/issue/renew/revoke и повторные HEAD/GET/Range проверяют live active grant, active owner+recipient и recipient family/session, ownership и видимость полной цепочки mirror folders, requiredAncestorId. Проверки под корректными SQL locks и при admission открытого secure descriptor. Не использовать owner native-download/preview capability или JWT владельца. Гонки revoke/create/account-delete/rename/move/trash/replace тестировать на реальном PG. Уже принятый поток обычного скачивания может закончиться, но новый запрос/Range/renew блокируется. Просмотр с периодической recheck canonical viewer прекращается при отзыве. Браузерное скачивание native attachment, без полного Blob/JS, корректный Content-Disposition/range, никакого ложного завершения. Существующее secure storage opening/fingerprint/probe/limits и safety для preview использовать, не оборачивать произвольный файл в iframe. Для форматов без доказанного безопасного preview не показывать глазик; не выдавать небезопасные raw HTML/SVG/macro. Сохранять поддерживаемые safe formats там, где контур авторизации и стандартный viewer можно адаптировать; наличие каждого формата проверяется.
- API namespace /private-shares, owner scoped list/create/revoke; recipient incoming + children вводит grantId и folderId (не произвольный путь). Бounded pagination/filter, cross-account 404, no raw storage paths/content tokens. Exact recipient lookup использует normalizeUserEmail authoritative DB; no general directory. Grant id не bearer secret. API contracts описаны ниже в implementation plan.
- Изоляция frontend: все запросы owner-generation scoped; отмена и очистка списка/preview при logout/session switch, никакого owner-scoped recent/favorites/share history для recipient. Caching no-store. Длинные имена, empty/error/revoked/expired, no overflow 320/390/620/1360; фокус и reduced motion.

## Полное ручное восстановление архивной БД

Владелец 28.12.2026 12:44 UTC+10 выбрал восстановление полного состояния
прав как в копии, с обязательным предупреждением и без автоматического
отзыва личных доступов. Предупреждение: «Восстановление вернёт состояние прав и публичных ссылок на момент копии. Доступы и ссылки, отозванные после создания копии, могут снова стать действующими. После восстановления проверьте выданные права.».
Подписанный CLI требует `--acknowledge-access-restore` исключительно
перед фактическим `recovery-restore`, иначе отказывает до admission;
stderr не изменяет машинный JSON stdout. Изолированные проверки,
резервная копия, штатное обновление и связанные с ними данные неизменны.
Активные в снимке и отозванные в снимке grant rows восстанавливаются
буквально, в пределах существующего точного совместимого signed schema
gate; права, отозванные после этого снимка, могут вернуться. Не расширять
политику публичных ссылок, сессий или независимого внешнего гостевого
журнала. После восстановления оператор проверяет права и явно отзывает
ненужные.

## Приёмка

TDD RED/GREEN для migration + access/grant/revoke/folder boundaries/direct navigation/stream+session/revocation/disable/account-delete, exact-email and rate limits on PG16/ext4. Удаление аккаунта с грантами даёт явный конфликт. Сверка schema restore old/current/actual dump-replay и tamper refusal. Full backend and frontend lint/build/test, независимый security+functional review; browser with synthetic owner/recipient/third account at 4 widths, native download/preview and denied cross-account observed. Обычная signed TEST qualification только после отдельного согласования выкладки; не трогать PROD.
