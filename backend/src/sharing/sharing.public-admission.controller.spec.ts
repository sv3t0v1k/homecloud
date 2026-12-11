import { HttpException, NotFoundException } from "@nestjs/common";
import { SharingController } from "./sharing.controller";

it("returns 416 from the transaction result without reopening the file in the controller", async () => {
  const headers = jest.fn();
  const response = {
    on: jest.fn(), once: jest.fn(), off: jest.fn(),
    set: headers, status: jest.fn(), end: jest.fn(),
  };
  response.status.mockReturnValue(response);
  const service = {
    admitPublicDownload: jest.fn().mockResolvedValue({
      kind: "unsatisfiable", size: 12, file: { name: "test.txt", mimeType: "text/plain" },
    }),
    findShareByToken: jest.fn().mockRejectedValue(new NotFoundException()),
  };
  const controller = new SharingController(service as never);

  await controller.downloadShare("token", { password: "" }, response as never, {
    headers: { range: "bytes=12-" },
  } as never);

  expect(service.admitPublicDownload).toHaveBeenCalledWith(
    expect.objectContaining({ token: "token", rangeHeader: "bytes=12-" }),
  );
  expect(service.findShareByToken).not.toHaveBeenCalled();
  expect(response.status).toHaveBeenCalledWith(416);
  expect(headers).toHaveBeenCalledWith(expect.objectContaining({
    "Content-Range": "bytes */12",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  }));
});

it("closes a descriptor returned after the HTTP client disconnected", async () => {
  const { EventEmitter } = await import("node:events");
  const fs = await import("node:fs");
  const fd = fs.openSync(__filename, "r");
  const response = Object.assign(new EventEmitter(), { set: jest.fn() });
  const result = {
    kind: "file", file: { name: "test.txt", mimeType: "text/plain", storagePath: __filename },
    fd, size: fs.fstatSync(fd).size, range: { type: "none" },
  };
  const admission = jest.fn().mockImplementation(({ signal }: { signal: AbortSignal }) => {
    response.emit("close");
    expect(signal.aborted).toBe(true);
    return Promise.resolve(result);
  });
  const controller = new SharingController({ admitPublicDownload: admission } as never);

  await controller.downloadShare("token", { password: "" }, response as never);
  expect(response.set).not.toHaveBeenCalled();
  expect(() => fs.fstatSync(fd)).toThrow(/EBADF/);
});


it("releases the public ZIP slot if the browser disconnects before streaming starts", async () => {
  const { EventEmitter } = await import("node:events");
  const release = jest.fn();
  const response = Object.assign(new EventEmitter(), { set: jest.fn() });
  const service = {
    admitPublicDownload: jest.fn().mockImplementation(async () => {
      response.emit("close");
      return { kind: "archive", release };
    }),
    streamAdmittedPublicArchive: jest.fn(),
  };
  const controller = new SharingController(service as never);
  await controller.downloadShare("token", { password: "" }, response as never);
  expect(service.streamAdmittedPublicArchive).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

it("returns the ZIP saturation status to the native browser form", async () => {
  const { EventEmitter } = await import("node:events");
  const response = Object.assign(new EventEmitter(), { set: jest.fn(), redirect: jest.fn() });
  const controller = new SharingController({
    admitPublicDownload: jest.fn().mockRejectedValue(new HttpException("Archive server is busy", 429)),
  } as never);
  await expect(controller.downloadShare("token", { password: "", browserDownload: "1" }, response as never, {
    is: () => "application/x-www-form-urlencoded",
    headers: { accept: "text/html" },
  } as never)).rejects.toMatchObject({ status: 429 });
  expect(response.redirect).not.toHaveBeenCalled();
});
