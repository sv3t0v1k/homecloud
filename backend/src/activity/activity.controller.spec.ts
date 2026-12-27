import { ActivityController } from "./activity.controller";
import { ActivityService } from "./activity.service";
describe("Границы параметров активности", () => {
  const service = { recent: jest.fn(), history: jest.fn(), summary: jest.fn() };
  const controller = new ActivityController(
    service as unknown as ActivityService,
  );
  const request = { user: { userId: 1, sessionVersion: "1" } } as Parameters<
    ActivityController["history"]
  >[0];
  it("accepts a bounded offset from the authenticated route", () => {
    controller.history(request, "50");
    expect(service.history).toHaveBeenCalledWith(request.user, 50);
    controller.recent(request);
    expect(service.recent).toHaveBeenCalledWith(request.user, 0);
  });
  it.each(["-1", "1000", "1e2", "0.1", "01", " 1", ["0", "50"]])(
    "rejects malformed offset %p",
    (value) => {
      expect(() => controller.recent(request, value as string)).toThrow(
        "Invalid activity offset",
      );
    },
  );
});
