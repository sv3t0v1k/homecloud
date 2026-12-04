# HomeCloud 1.0.0 — независимая приёмка P0

5 декабря 2026 года владелец передал вердикт независимого review **P0 — ACCEPT** и подтвердил маркер `HOMECLOUD_PREVIEW_SHARE_P0_BASELINE_PASS` для исходной ревизии `621f0b249c259fd599e90f92883fb33b8eaedddd`. Повторный прогон P0 не проводился. Первичный и нативный протоколы сохранены на исходных коммитах `6c5b47d` и `4a954ab`. SHA-256 исходных логов нативного прогона повторно сверены с опубликованными в протоколе значениями. [Первичный протокол](2026-12-04.md) · [Нативный протокол VM100](2026-12-04-vm100.md)

Review отдельно подтвердил исходную ревизию, run `47319314359`, выпуск `v0.9.0-beta.11` и SHA-256 подписанного `release-lock.json`. [GitHub Actions](https://github.com/sv3t0v1k/homecloud/actions/runs/47319314359)

## Эксплуатационный вопрос VM100

`homecloud-user-update.service` остался в `failed` после операции 3 декабря в 09:59:49 UTC. На приёмке P0 очередь updater была пуста. Четыре действующих контейнера имели состояние healthy. Исправление updater требует отдельной задачи и не входит в S2. [Нативный протокол](2026-12-04-vm100.md)

## Сравнение для Q1

P0 измерял время полного ответа через HTTPS/SSH на VM100 с шестью синтетическими файлами. PostgreSQL работал на отдельном ext4 bind в `/srv/db`, файлы — на отдельном bind в `/srv/data`. Лимиты backend 2 vCPU/1 ГиБ и PostgreSQL 1 vCPU/1 ГиБ. Стенд изолирован от полного тестового runner. Измерения последовательные, p95 методом ближайшего ранга. Список и PNG — 15 повторов после четырёх прогревочных, кадр видео — 10 после четырёх, публичный TXT 8 МиБ — 8 после одного. Этот малый прогретый набор предназначен для сравнимости. Нагрузочный прогон, параллельность, потребление ресурсов и публичные 50 ГиБ проверяются отдельно в Q1. [Метрики и digest P0](2026-12-04-vm100.md#сравнительный-baseline)

Использовать стартовый fixture из тех же байтов и сохранить те же ingress, транспорт, профиль CPU/RAM и тип томов для сравнения. P0 запускал FFmpeg 8.1.4 из подписанного backend `sha256:85c62043436454a8bcc1bb35af58de8bb72e7a95b8938fb9424f1ec4a98c5ccc` на Linux/amd64. Команды запускаются внутри контейнера этого образа.

```sh
ffmpeg -v error -f lavfi -i testsrc2=s=1280x720:r=25 -t 10 \
  -c:v libx264 -preset ultrafast -b:v 2200k -maxrate 2200k -bufsize 2200k \
  -movflags +faststart -y p0.mp4
ffmpeg -v error -f lavfi -i testsrc2=s=256x256 -frames:v 1 \
  -c:v png -f image2pipe - > p0.png
```

- `p0.bin` — `bytes(range(256))`.
- `p0.txt` — `b"HomeCloud baseline\\n"`, где `\\n` обозначает перевод строки.
- `p0-8mib.txt` — строка `b"HomeCloud P0 ext4 streaming fixture 0123456789\\n"` повторяется и обрезается ровно на 8 388 608 байт. SHA-256 `253a7d2849bb857758b9602b929f71486c4f5354f3f980bbe10b695ada47daff`.
- `p0.mp4` — 2 838 063 байта, SHA-256 `b1c9837af9638d622d49b346fb1ae224f0a4510b20a9a04b8aa96bf24534aef3`. Перед сравнением сверить хеш. Если сборка FFmpeg даёт другие байты, зафиксировать новую хешированную фикстуру и прогнать её на обеих версиях.
- `p0.pdf` — синтетический PDF 1.4 с одной страницей 220×140, шрифтом Helvetica и строкой `HomeCloud P0 PDF`. Точный генератор с таблицей xref находится в сохранённом сценарии `.runtime/qualification/preview-share-p0/vm100/runtime-vm.py`. PDF служит для проверки CSP, его время в p95 не входит.

Генератор PDF фиксирует байты, длину потока и смещения xref.

```python
from pathlib import Path

content = b"BT /F1 14 Tf 22 80 Td (HomeCloud P0 PDF) Tj ET"
objects = [
    b"<< /Type /Catalog /Pages 2 0 R >>",
    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 220 140] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    f"<< /Length {len(content)} >>".encode() + b"\nstream\n" + content + b"\nendstream",
]
pdf = b"%PDF-1.4\n"
offsets = []
for number, body in enumerate(objects, 1):
    offsets.append(len(pdf))
    pdf += f"{number} 0 obj\n".encode() + body + b"\nendobj\n"
pointer = len(pdf)
pdf += b"xref\n0 6\n0000000000 65535 f \n"
pdf += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
pdf += f"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n{pointer}\n%%EOF\n".encode()
Path("p0.pdf").write_bytes(pdf)
```
