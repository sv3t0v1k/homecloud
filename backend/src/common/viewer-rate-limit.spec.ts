import { createViewerRequestBudget } from "./viewer-rate-limit";

describe("Viewer request budget", () => {
  it("counts admitted requests in both budgets and resets both at the window boundary", () => {
    let now = 0;
    const consume = createViewerRequestBudget(3, 2, () => now);

    expect(consume("ip4:192.0.2.1")).toBe(0);
    expect(consume("ip4:192.0.2.1")).toBe(0);
    for (let attempt = 0; attempt < 20; attempt++) {
      expect(consume("ip4:192.0.2.1")).toBe(60);
    }

    expect(consume("ip4:192.0.2.2")).toBe(0);
    expect(consume("ip4:192.0.2.3")).toBe(60);
    now = 59_999;
    expect(consume("ip4:192.0.2.2")).toBe(1);
    now = 60_000;
    expect(consume("ip4:192.0.2.1")).toBe(0);
    expect(consume("ip4:192.0.2.3")).toBe(0);
  });
});
