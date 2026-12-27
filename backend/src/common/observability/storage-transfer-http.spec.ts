import express from "express";
import http from "node:http";
import request from "supertest";
import { storageTelemetry } from "../../diagnostics/storage-telemetry";
import { MetricsService } from "./metrics.service";
import { requestObservability } from "./request-observability";
import { StructuredLogger } from "./structured-logger";

describe("real transfer response telemetry", () => {
  it("counts known transfer HTTP responses, including early rejection and abort, exactly once", async () => {
    const app = express(),
      metrics = new MetricsService(),
      lines: string[] = [];
    const uploadId = "67235abc-ef00-4acd-8000-0123456789ab";
    const alias = "/api/v1/uploads/session/" + uploadId + "/chunk";
    const archiveId = "a".repeat(32);
    const before = storageTelemetry.snapshot().errors;
    app.use(
      requestObservability(
        metrics,
        new StructuredLogger((line) => lines.push(line)),
      ),
    );
    // Security middleware / body parser may reject before Express creates req.route.
    app.use((req, res, next) => {
      if (req.headers["x-early-status"])
        res.status(Number(req.headers["x-early-status"])).end();
      else next();
    });
    app.post("/api/v1/uploads/session/:uploadId/chunk", (req, res) =>
      res.status(Number(req.headers["x-response-status"] || 200)).end(),
    );
    app.post("/api/v1/uploads/version-session", (_req, res) =>
      res.status(409).end(),
    );
    app.post("/api/v1/native-downloads/:id/prepare", (_req, res) =>
      res.status(503).end(),
    );
    app.get("/api/v1/native-downloads/:id", (_req, res) =>
      res.status(502).end(),
    );
    app.post("/api/v1/files/download-archives/prepare", (_req, res) =>
      res.status(507).end(),
    );
    app.get("/api/v1/native-download-archives/:id", (_req, res) =>
      res.status(500).end(),
    );
    app.get("/api/v1/files/:id/download", (_req, res) => {
      res.status(200).write("partial");
    });
    app.get("/api/v1/admin/storage-diagnostics", (_req, res) =>
      res.status(500).end(),
    );
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    try {
      const client = request(server);
      for (const status of [
        400, 422, 413, 507, 409, 429, 502, 503, 504, 408, 500, 200, 401, 403,
        404,
      ])
        await client
          .post(alias + "?hidden=secret")
          .set("x-response-status", String(status))
          .expect(status);
      await client.post(alias).set("x-early-status", "429").expect(429);
      await client
        .post(alias + "/?token=secret")
        .set("x-early-status", "413")
        .expect(413);
      // Exact shape and method are required. No guessing an arbitrary unmatched URL.
      for (const path of [
        "/api/v1/uploads/session/not-a-uuid/chunk",
        alias + "/other",
        "/api/v1/native-downloads/2147483648",
        "/api/v1/native-download-archives/not-a-ticket",
        "/api/v1/admin/storage-diagnostics",
      ])
        await client.get(path).set("x-early-status", "429").expect(429);
      await client
        .post("/api/v1/uploads/session/not-a-uuid/chunk")
        .set("x-early-status", "429")
        .expect(429);
      await client.get(alias).set("x-early-status", "429").expect(429);
      await client.post("/api/v1/uploads/version-session").expect(409);
      await client.post("/api/v1/native-downloads/15/prepare").expect(503);
      await client.get("/api/v1/native-downloads/15").expect(502);
      await client.post("/api/v1/files/download-archives/prepare").expect(507);
      await client
        .get("/api/v1/native-download-archives/" + archiveId)
        .expect(500);
      await client.get("/api/v1/admin/storage-diagnostics").expect(500);
      await new Promise<void>((resolve, reject) => {
        const address = server.address();
        if (!address || typeof address === "string")
          return reject(new Error("No port"));
        const req = http.get(
          {
            hostname: "127.0.0.1",
            port: address.port,
            path: "/api/v1/files/15/download",
          },
          (res) => {
            res.once("data", () => {
              req.destroy();
              resolve();
            });
          },
        );
        req.once("error", reject);
      });
      // Only complete seconds are counted; close the current partial bucket.
      await new Promise((resolve) => setTimeout(resolve, 1200));
      const after = storageTelemetry.snapshot().errors;
      const delta = Object.fromEntries(
        Object.entries(after).map(([key, value]) => [
          key,
          value - before[key as keyof typeof before],
        ]),
      );
      expect(delta).toEqual({
        invalid: 2,
        limit: 4,
        conflict: 2,
        busy: 2,
        unavailable: 5,
        interrupted: 2,
        server: 2,
      });
      const completed = lines
        .map((x) => JSON.parse(x))
        .filter((x) => x.message === "http_request_completed");
      expect(completed).toHaveLength(31);
      expect(completed).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ route: "unmatched", statusCode: 413 }),
          expect.objectContaining({
            route: "/api/v1/native-downloads/:id/prepare",
            statusCode: 503,
          }),
          expect.objectContaining({
            route: "/api/v1/files/:id/download",
            statusCode: 499,
          }),
        ]),
      );
      expect(lines.join("")).not.toMatch(
        /67235abc|hidden=secret|token=secret|aaaaaaaaaaa/,
      );
      expect(metrics.render()).toContain("homecloud_http_requests_in_flight 0");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);
});
