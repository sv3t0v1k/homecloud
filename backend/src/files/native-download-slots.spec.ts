import { NativeDownloadSlots } from "./native-download-slots";
describe("Ограничение дополнительных потоков скачивания", () => {
  it("оставляет места другим файлам и пользователям; освобождение идемпотентно", () => {
    const slots = new NativeDownloadSlots();
    const a = slots.acquire(1, 1),
      b = slots.acquire(1, 1);
    expect(() => slots.acquire(1, 1)).toThrow();
    const c = slots.acquire(1, 2),
      d = slots.acquire(1, 2);
    expect(() => slots.acquire(1, 3)).toThrow();
    const e = slots.acquire(2, 1);
    a();
    a();
    const f = slots.acquire(1, 1);
    for (const free of [b, c, d, e, f]) free();
    const open = Array.from({ length: 16 }, (_, i) => slots.acquire(i + 1, 1));
    expect(() => slots.acquire(17, 1)).toThrow();
    open.forEach((free) => free());
    expect(() => slots.acquire(17, 1)).not.toThrow();
  });
});
