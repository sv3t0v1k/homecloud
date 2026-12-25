# HomeCloud: штатная установка веб-приложения (следующий выпуск)

## Решение
Уже существующий manifest улучшить, сохранив ровно одну идентичность приложения на каждом HTTPS-origin: `id=/files` совпадает с прежним неявным ID из `start_url`. Отдельное окно запускает `/files` и использует штатный вход, выход, защищённые маршруты и публичные ссылки. Не меняем авторизацию и LG2.0, не добавляем кнопку установки, push, offline-режим или service worker. Никаких постоянных токенов, скрытого prefetch и Cache Storage.

Иконки продолжают использовать облако из `favicon.svg`, графитовый знак и оливковый градиент Liquid Glass. Иконки для Apple и Android maskable — непрозрачный квадрат, форму вырезает ОС; важное содержимое maskable находится внутри защищённой окружности диаметром 80%. Обычные PNG: 192, 512 и 1024 px; отдельные размеры maskable 192/512 и Apple 180. Favicon остаётся узнаваемым.

Нынешний HTML shell не хранит данные пользователя, но должен обновляться при новом запуске или reload: `no-store`. Manifest и публичные неизменяемые пути иконок обязаны перепроверяться (`no-cache`); хешированные публичные ресурсы приложения могут использовать обычный HTTP cache. На frontend-прокси частные API и socket.io получают no-store, если upstream ещё не указал этот запрет. Сохраняем установленную более строгую политику, Range/If-Range, streaming, maintenance и обработку публичных ссылок. PWA не делает частные данные доступными без сети; уже показанное содержимое текущей вкладки не выдаём за offline-cache.

## План проверки
1. RED: manifest identity, визуальные размеры и маскирование, MIME/Cache-Control реальной конфигурации Nginx.
2. Доработать metadata, векторный набор и точные cache headers; сохранить release/update contract.
3. GREEN: desktop + mobile Chromium на локальном изолированном Nginx с синтетическим API; проверка установленного Chromium на пригодность к установке, вход/refresh/выход, public/share, gate обслуживания и возврат, byte ranges, offline refusal, отсутствие SW и Cache Storage. Safari на доступном Mac: штатная команда установки, без изменяющего реальный профиль подтверждения. Физический iPhone/Android тест отдельно не подменять эмуляцией.

Ссылки на первичные источники: [Chrome installability](https://web.dev/articles/install-criteria), [Chrome menu без обязательного SW](https://developer.chrome.com/blog/update-install-criteria), [WebKit Home Screen и manifest](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), [Apple Add to Home Screen](https://support.apple.com/guide/iphone/turn-a-website-into-an-app-iphea86e5236/ios), [Safari Add to Dock](https://support.apple.com/104996).

## Подтверждение на локальном стенде
RED: `/` без `Cache-Control`. GREEN: Chromium desktop/mobile — 0 ошибок installability, 6 иконок, вход/refresh/выход, public/share, gate 503 и восстановление, Range/If-Range, отказ private fetch без сети, SW/CacheStorage отсутствуют. Safari macOS показал штатный диалог Add to Dock с именем HomeCloud, брендовой иконкой и `/files`; диалог отменён без установки. Физические iPhone/Android не проверялись. Полная регрессия: 1066 frontend-тестов, build, два набора по 2 nginx streaming contract теста — PASS; lint без ошибок (1 прежнее предупреждение). Временный контейнер удалён.
