# Отдельный writer NFS v3: локальный блок IPC и жизненного цикла

База `2d26bb9c967785347559efd67059dbbbfab58563`. Это внутренняя библиотека
и отдельная точка входа; нет HTTP-контроллера, автозапуска Compose, новой
production migration, сборки NFS addon, изменения local v1/RO v2 или релиза.

## Граница процессов

- Доверенный API запускает `NfsAppendWriteService` для уже определённых
  сервером owner/source/operation/revision. Только короткие PG-транзакции.
  DB-only callbacks проверяют owner/ACL/quota/maintenance отдельно для
  CREATE и каждого LINK. Для LINK свежий допуск, неизменяемый intent и
  одноразовый claim коммитятся одним CAS непосредственно перед отправкой.
  Повтор после положительного reconcile использует тот же intent, но новый
  допуск и новый claim. Готовая DB row или пользовательский JSON сами по
  себе не дают разрешения. Нет произвольного пути, overwrite, гостя,
  удаления final или нового имени при конфликте.
- Долгоживущий writer: `/usr/local/bin/node /app/dist/external-libraries/nfs-append/nfs-append-writer-entry.js`,
  UID1001:GID65533, без сети/БД, фиксированный сокет
  `/run/homecloud-nfs-append/writer.sock`. Переменная
  `HOMECLOUD_NFS_APPEND_WRITER_SOURCES`: JSON-массив только сырых
  подписанных v3-профилей (не parsed source с root/identity). Host проверяет
  подпись и исключает перекрытия; writer независимо парсит поля и сам
  определяет имя mount. Выполнять NFS-вызовы в daemon запрещено.
- Единственный процесс, имеющий дело с удалённой ФС: фиксированный
  `nfs-append-child-entry.js` внутри writer namespace. Никаких выбираемых
  через IPC executable/argv/FD/path/профилей, shell, потомков или сети.
  Ровно одна операция на процесс, bounded stdin/stdout, нативное ядро
  повторно доказывает mount/profile/FD/FH и целостность данных. Ключ
  сервиса: только stage / inspect / link (create-only) / reconcile.
- Контракт host: отдельный writer-only RW export, без RW bind в API.
  Директория транспорта `/run/homecloud-nfs-append/transport` на хосте:
  защищённый root-owned родитель; внутри 0700 1001:65533. Тот же каталог
  bind в оба контейнера как `/run/homecloud-nfs-append`: API только RO,
  writer RW, Unix socket 0600. Оба проверяют локальный tmpfs/ext4/XFS,
  видимый mount ID каталога, режим и владельцев; отдельный mount файла
  сокета запрещён. Только контролируемый API и writer имеют доступ.
  Это локальная доверенная граница, не публичный RPC и не защита от
  скомпрометированного API/хоста. Stale socket **не удаляется** при старте.

## Протокол и восстановление

1. API просит слот под точный source/owner/operation/action, не отправляя
   body. `busy` до DB claim; очереди файлов нет. API не потребляет источник
   при отказе в допуске; до dispatch он остаётся в ведении вызывающего кода.
   Writer возвращает свой случайный уникальный generation UUID + одноразовый
   channel UUID. В PG закрепляется claim только этого поколения.
2. `dispatch` с полным claim и точной сохранённой reservation либо intent.
   Сверяются owner/source/operation/action/revision/intent. Далее ровно size
   сырых байт (0 для не-stage), затем явный control frame `end`, связанный
   с channel и claim, и EOF. Голый FIN не разрешает LINK. Родитель подаёт EOF
   нативному child только после проверки всего запроса. Для stage частичный
   отдельный файл может остаться, данные final никогда не заменяются.
3. Последнее действие не означает `done`: после LINK нужен отдельный
   точный reconcile; конфликт сохраняет прежний final и отдельный stage.
   Квитанция всегда после фактического Node `close` дочернего процесса
   (exit и открытые stdio), иначе claim/слот нельзя освобождать.
   Ни `kill`, ни срок, ни закрытие клиентского сокета этого не доказывают.
4. PG принимает только зарегистрированное внутри процесса подтверждение
   от фиксированного доверенного канала с точным claim, свежим channel,
   ограниченными полями и чистым EOF. Скопированный JSON не годится.
   Если ответ потерян, `collectLost` обращается к прежнему поколению:
   только точное доказательство уже случившегося close освобождает claim
   **в uncertain**, никогда в успех. Затем явный inspect/reconcile.
   Unspent/неотправленный claim, зависший child, смена поколения или потеря
   daemon оставляют операцию под fence. TTL не разрешает новый запуск.
   Для другого поколения нужен отдельный доверенный host-verifier, который
   докажет окончательную остановку именно прежнего поколения и всех детей;
   он **не реализован** этим блоком. Никакой автоматической очистки partials.

## Лимиты текущего proof

До 2 операций на source, до 8 выданных слотов суммарно, по одной на
operation. До 64 IPC соединений на каждом конце. До 32 profiles, 64 KiB env,
16 KiB protocol frame, 8 KiB итоговое поле stdout. Один in-flight write,
фрагменты wire/child 64 KiB, входной chunk от API не более 2 MiB.
SHA/проверка чтением не требуют полного файла в памяти. Handshake 5 с,
стоп при отсутствии прогресса входного потока 15 с, общий предел child 300 c
(включая NFS и полную повторную проверку). Это не обещание поддержки
файлов произвольного размера/скорости. Превышение лимита закрывает попытку,
но не освобождает непроверенный процесс. Метаданные одноразовых dispatch
ограничены 100 000 на поколение без eviction; нужен плановый drain.

## Воспроизводимая проверка

`PG16_BIN=/path/to/postgresql16/bin sh backend/test/run-nfs-append-writer-local.sh`
(зависимости уже установлены). На Mac: Node 20.19.4, PostgreSQL 16.15,
private Unix socket, TCP выключен, fsync/synchronous_commit включены.
12 suites, **172/172**: 153 предыдущих и 19 новых. Отдельно backend build и
ESLint изменённых TS без ошибок. Включено:

- реальный Local PG и отдельные Node daemon/child, 5 MiB+27 и нулевой файл,
  новые и отклонённые допуски, exact hash и финальный nlink1;
- producer 32 MiB останавливается на backpressure при заблокированном child;
  в то же время другой source работает, `FOR UPDATE NOWAIT` доступен;
- потерянный ответ БД/Unix-сокета, другой generation, скопированный receipt,
  частичный файл, занятое имя без overwrite, обрезанный LINK без end frame
  и повтор только после reconcile+свежего допуска;
- отдельный процессный тест различает `exit` и `close` после таймаута:
  искусственно удерживаемый stdout оставляет slot занятым. Это не симуляция
  реального Linux D-state. В product entry нет потомков.

ФС в этих новых интеграционных тестах обычная временная локальная
с синтетическими FH/mount/UID. Это **не** проверка native NFS, текущего
NAS, production ACL/quota, Docker/seccomp, Node 24 Alpine/musl, фактического
RO bind/Unix connect в Linux или restore после краша. На реальный NAS,
TEST/PROD и GitHub этот блок не обращается. Дальше: объединить с signed
host/read projection и соответствующей решению оператора миграцией;
проверить stock-контракт на отдельном synthetic Linux+NFS стенде,
включая outage, drain и retirement, до любого пользовательского включения.
