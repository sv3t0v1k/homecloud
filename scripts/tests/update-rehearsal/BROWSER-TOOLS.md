# Браузер для одноразового signed TEST гостя

Этот модуль готовит только инструменты: не устанавливает HomeCloud, не запускает браузер/worker и не запрашивает публикацию. Запускать обычным пользователем на чистом Linux x64 runner. Только исходящие HTTPS к Node.js, npm и Chrome for Testing, без SSO, PAT и пользовательского домашнего каталога.

```sh
python3 -IB scripts/tests/update-rehearsal/test_build_browser.py
python3 -IB scripts/tests/update-rehearsal/build-browser.py "$RUNNER_TEMP/hc-ui-browser.tar.gz"
```

Второй вызов отказывается перезаписывать любой существующий путь. Архив появляется только после полной проверки и сборки; промежуточный каталог удаляется. Внутри только четыре проверенных публичных компонента:

- Linux x64 Node.js 24.21.0 — фиксированный SHA-256 из [официальной заметки Node.js](https://nodejs.org/en/blog/release/v24.21.0). Установщик не обращается к изменяемому ключу или списку digest.
- Playwright 1.62.1 и Playwright Core 1.62.1 — точные npm tarballs и их закреплённые SHA-512. Не выполняются npm install, lifecycle scripts или код архивов.
- Chrome for Testing 151.0.7922.34 — ревизия Chromium 1234 из реестра того же Playwright. [Документация CfT](https://developer.chrome.com/docs/automation-and-testing/chrome-for-testing). URL закреплён за номером поколения Google Storage 1784092744255039; код дополнительно сравнивает содержимое с сохранённым полным SHA-256. Эта запись не утверждает, что Google подписал ZIP отдельно. Новые версии и digest требуют отдельной проверки.

Архив не допускает ссылок, устройств, обхода пути, повторных записей, сохранения исходных UID/GID или setuid. Имя браузера внутри берётся из привязанной ревизии, а не с хоста: browsers/chromium-1234/chrome-linux64/chrome. Результат с маркером BROWSER_TOOLS_ARCHIVED_NOT_RUN не выдаётся за работающий Chromium или обновлённый HomeCloud.

## Контракт для внешнего гостевого launcher

1. Скопируйте успешно собранный tar только как browser.tar.gz в закрытый tools ISO; остальные файлы проходят отдельные проверки точных SHA. ISO с меткой HCUITOOLS монтируется в госте в /mnt/hc-tools с флагами ro,nodev,nosuid,noexec. Не подключайте к гостю каталоги runner, Docker socket или публичный порт. После запуска все временные образы удаляет владелец KVM-процесса.
2. Установите в одноразовой Ubuntu 24.04 необходимые пакеты: ca-certificates, openssl, apparmor, python3-pexpect, git, sudo, docker.io, docker-compose-v2, libnss3-tools, а также зависимости Chrome: libasound2t64, libatk-bridge2.0-0t64, libatk1.0-0t64, libatspi2.0-0t64, libcairo2, libcups2t64, libdbus-1-3, libdrm2, libgbm1, libglib2.0-0t64, libnspr4, libnss3, libpango-1.0-0, libx11-6, libxcb1, libxcomposite1, libxdamage1, libxext6, libxfixes3, libxkbcommon0, libxrandr2, fonts-liberation. Для полного CfT образа предусмотрите libgtk-3-0t64, libvulkan1, libcurl4t64 и xdg-utils.
3. Только гостевой процесс распаковывает tar в новый /opt/hc-browser. Запускает Node/Chromium без root с PLAYWRIGHT_BROWSERS_PATH=/opt/hc-browser/browsers и HOMECLOUD_PLAYWRIGHT_MODULE=/opt/hc-browser/node_modules/playwright. Браузер запускается с sandbox; на Ubuntu явный пакетный AppArmor userns grant имеет право только на один проверенный бинарник внутри гостя. Не меняйте глобальные ограничения sandbox. Для собственного HTTPS добавляется только PEM одноразового TLS сертификата в отдельный NSSDB и в NODE_EXTRA_CA_CERTS для Node: route.fetch не использует Chromium NSS.
4. Никаких видео/трейсов, Firefox, WebKit и отдельного ChromeDriver. Chromium с явным executablePath работает с обычным headless без playwright install chromium; дополнительные browser components не нужны для этой приёмки. Не публикуйте бинарный tools-архив как CI артефакт: он нужен только в текущем временном job.

Проверено отдельно: реальные четыре публичных архива, все digest, формирование tar и его нормализованные режимы; проверенный Node вычислил указанный executablePath из фактически уложенных модулей. TLS и реальный launch внутри новой KVM остаются отдельным испытанием.
