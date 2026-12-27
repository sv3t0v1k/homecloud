import { EventEmitter } from "node:events";
import type { Response } from "express";
import { scheduleRecentAfterFinish } from "./recent-response";
const flush = () => new Promise((resolve) => setImmediate(resolve));
function response(statusCode: number) {
  return Object.assign(new EventEmitter(), {
    statusCode,
    writableFinished: false,
  }) as unknown as Response;
}
describe("Недавние только после выдачи содержимого", () => {
  it("дожидается finish, подавляет Range повторы и не пишет при close", async () => {
    const seen: string[] = [];
    const first = response(206),
      duplicate = response(206),
      aborted = response(200);
    scheduleRecentAfterFinish(first, "GET", 1, 101, async () => {
      seen.push("first");
    });
    scheduleRecentAfterFinish(duplicate, "GET", 1, 101, async () => {
      seen.push("duplicate");
    });
    scheduleRecentAfterFinish(aborted, "GET", 1, 102, async () => {
      seen.push("aborted");
    });
    expect(seen).toEqual([]);
    aborted.emit("close");
    first.emit("finish");
    duplicate.emit("finish");
    aborted.emit("finish");
    await flush();
    expect(seen).toEqual(["first"]);
  });
  it("игнорирует HEAD, 304, 416, 500 и не прячет успешный GET после неуспеха", async () => {
    const seen: number[] = [];
    const cases: [string, number][] = [
      ["HEAD", 200],
      ["GET", 304],
      ["GET", 416],
      ["GET", 500],
      ["GET", 200],
    ];
    for (const [method, status] of cases) {
      const res = response(status);
      scheduleRecentAfterFinish(res, method, 2, 201, async () => {
        seen.push(status);
      });
      res.emit("finish");
    }
    await flush();
    expect(seen).toEqual([200]);
  });
});
