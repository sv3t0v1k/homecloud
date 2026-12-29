# Workspace atmosphere implementation plan
> Use executing-plans, TDD and verification before completion.
**Goal:** Утверждённая центральная компоновка, живое стекло и согласованные внутренние разделы.
**Architecture:** Отдельная декоративная оболочка WorkspaceAtmosphere монтируется в main и полностью отделена от маршрутов и существующей анимации. CSS-эффекты и SVG; состояние маршрута управляет видимостью. Внутренние страницы переиспользуют общие контроли, данные и права.
**Tech stack:** React, TypeScript, CSS, SVG, WebP.
**Spec:** docs/superpowers/specs/2026-12-29-workspace-atmosphere-design.md
- [ ] RED: App.test.tsx проверяет область Хранилище без видимого заголовка, активную декорацию только на hub, прежние три перехода.
- [ ] Реализация WorkspaceAtmosphere.tsx, App.tsx, workspace-hub.css, WorkspaceHub.tsx; 69 КБ WebP; указатель/фокус/сниженное движение; адаптивная центровка без обрезки.
- [ ] GREEN: App.test.tsx, workspace-motion.test.ts, TypeScript, полный frontend suite. В реальном браузере три цикла на 1360, 1046, 390, 320 CSS px, малой высоте и reduced motion; нет клипа/лишнего скролла/перекрытия.
- [ ] Унификация внутреннего содержимого в отдельных компонентах; сверить права, заголовки, пустые состояния, читаемость, фильтры, реальные переходы.
- [ ] Сверить общий diff, собрать, проверить реальные Safari/WebKit/Chromium и серверные тесты, подписанный CI TEST; обновить TEST штатно, проверить здоровье и контрольные данные. PROD не изменять.
