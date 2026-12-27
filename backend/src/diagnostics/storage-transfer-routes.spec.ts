import {
  earlyStorageTransferRoute,
  isStorageTransferRoute,
} from "./storage-transfer-routes";

describe("bounded static transfer template classifier", () => {
  const uuid = "01234567-89ab-4cde-8000-0123456789ab";
  const token = "opaque-public-token";
  const hash = "b".repeat(64),
    ticket = "c".repeat(32);
  it.each([
    ["POST", "/uploads/session", "/uploads/session"],
    ["POST", "/uploads/version-session", "/uploads/version-session"],
    [
      "POST",
      "/uploads/session/:uploadId/chunk",
      "/uploads/session/" + uuid + "/chunk",
    ],
    [
      "POST",
      "/uploads/session/:uploadId/complete",
      "/uploads/session/" + uuid + "/complete",
    ],
    [
      "POST",
      "/sharing/public/:token/uploads/session",
      "/sharing/public/" + token + "/uploads/session",
    ],
    [
      "POST",
      "/sharing/public/:token/uploads/session/:uploadId/chunk",
      "/sharing/public/" + token + "/uploads/session/" + uuid + "/chunk",
    ],
    [
      "POST",
      "/sharing/public/:token/uploads/session/:uploadId/complete",
      "/sharing/public/" + token + "/uploads/session/" + uuid + "/complete",
    ],
    [
      "POST",
      "/external-libraries/:id/folders/:folder/upload",
      "/external-libraries/" + uuid + "/folders/" + hash + "/upload",
    ],
    [
      "POST",
      "/external-libraries/:id/folders/:folder/nfs-append",
      "/external-libraries/" + uuid + "/folders/" + hash + "/nfs-append",
    ],
    ["POST", "/external-libraries/:id/manage/replace", "/external-libraries/" + uuid + "/manage/replace"],
    ["POST", "/external-libraries/:id/manage/captures/:operationId/chunk", "/external-libraries/" + uuid + "/manage/captures/"+uuid+"/chunk"],
    [
      "POST",
      "/external-library-guest/:token/upload",
      "/external-library-guest/" + hash + "/upload",
    ],
    [
      "POST",
      "/external-library-downloads/:id/:file/prepare",
      "/external-library-downloads/" + uuid + "/" + hash + "/prepare",
    ],
    [
      "POST",
      "/sharing/public/:token/download",
      "/sharing/public/" + token + "/download",
    ],
    [
      "POST",
      "/native-downloads/:id/prepare",
      "/native-downloads/2147483647/prepare",
    ],
    [
      "POST",
      "/files/download-archives/prepare",
      "/files/download-archives/prepare",
    ],
    [
      "GET",
      "/external-library-downloads/:ticket",
      "/external-library-downloads/" + ticket,
    ],
    [
      "GET",
      "/external-library-guest/:token/files/:file",
      "/external-library-guest/" + hash + "/files/" + hash,
    ],
    ["GET", "/files/:id/download", "/files/1/download"],
    ["GET", "/native-downloads/:id", "/native-downloads/1"],
    [
      "GET",
      "/native-download-archives/:id",
      "/native-download-archives/" + ticket,
    ],
  ])("returns only static template %s %s", (method, template, path) => {
    expect(
      earlyStorageTransferRoute(method, "/api/v1" + path + "?token=private"),
    ).toBe(template);
    expect(earlyStorageTransferRoute(method, "/api/v1" + path + "/")).toBe(
      template,
    );
    expect(
      earlyStorageTransferRoute(
        method === "GET" ? "POST" : "GET",
        "/api/v1" + path,
      ),
    ).toBeUndefined();
    expect(isStorageTransferRoute(method, template)).toBe(true);
    expect(isStorageTransferRoute(method, "/api/v1" + template)).toBe(true);
  });
  it.each([
    ["GET", "/native-downloads/01"],
    ["GET", "/native-downloads/2147483648"],
    ["GET", "/native-download-archives/" + "c".repeat(31)],
    ["POST", "/external-libraries/" + uuid + "/folders/nope/nfs-append"],
    ["POST", "/uploads/session/" + uuid + "/chunk/extra"],
    ["POST", "/uploads/session/notuuid/chunk"],
    ["POST", "/uploads/session/" + uuid + "/chunk//"],
    ["POST", "/sharing/public/" + "a".repeat(129) + "/download"],
    ["POST", "/sharing/public/private%2Fdata/download"],
    ["POST", "/external-library-guest/" + "g".repeat(64) + "/upload"],
    ["GET", "/admin/storage-diagnostics"],
    ["POST", "/uploads/version-session/recover"],
    ["GET", "/uploads/session/" + uuid],
    ["GET", "/files/1"],
  ])("rejects unknown/noncanonical %s %s", (method, path) => {
    expect(earlyStorageTransferRoute(method, "/api/v1" + path)).toBeUndefined();
  });
  it("does not mistake unprefixed, oversized or non-path URLs for transfers", () => {
    expect(
      earlyStorageTransferRoute("GET", "/native-downloads/1"),
    ).toBeUndefined();
    expect(
      earlyStorageTransferRoute("GET", "http://host/api/v1/native-downloads/1"),
    ).toBeUndefined();
    expect(
      earlyStorageTransferRoute("GET", "/api/v1/" + "a".repeat(260)),
    ).toBeUndefined();
  });
});
