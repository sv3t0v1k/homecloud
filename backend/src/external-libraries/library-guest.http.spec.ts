import { type INestApplication, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { HttpExceptionFilter } from "../common/errors/http-exception.filter";
import { ExternalLibraryGuestController } from "./external-libraries.controller";
import { ExternalLibraryGuestService } from "./library-guest.service";

describe("external library guest HTTP boundary", () => {
  let app: INestApplication;
  const token = "a".repeat(64);
  const base = `/api/v1/external-library-guest/${token}`;
  const service = {
    discover: jest.fn(),
    unlock: jest.fn(),
    upload: jest.fn(),
    entries: jest.fn(),
  };

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ExternalLibraryGuestController],
      providers: [
        { provide: ExternalLibraryGuestService, useValue: service },
        {
          provide: ConfigService,
          useValue: { get: () => "production" },
        },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  });
  afterAll(() => app.close());

  it("accepts a deposit without an account and returns no directory metadata", async () => {
    service.upload.mockResolvedValue({ received: true, indexed: true });
    const result = await request(app.getHttpServer())
      .post(base + "/upload")
      .set("Content-Type", "application/octet-stream")
      .send(Buffer.from("fixture"))
      .expect(201);
    expect(result.body).toEqual({ received: true });
    expect(service.upload).toHaveBeenCalledWith(
      token,
      undefined,
      expect.anything(),
    );
  });

  it("cannot disclose a private folder or reflect a guest token in an error", async () => {
    service.entries.mockRejectedValue(new NotFoundException());
    const result = await request(app.getHttpServer())
      .get(base + "/entries")
      .expect(404);
    expect(result.headers["cache-control"]).toContain("no-store");
    expect(JSON.stringify(result.body)).not.toContain(token);
    expect(result.body.path).toBe("/api/v1/external-library-guest/[redacted]");
  });

  it("sets a short-lived, secure proof scoped to the one guest link", async () => {
    service.unlock.mockResolvedValue({ proof: "fixture-proof", ttl: 30_000 });
    const result = await request(app.getHttpServer())
      .post(base + "/unlock")
      .send({ password: "fixture" })
      .expect(200);
    expect(result.body).toEqual({ unlocked: true });
    const cookie = String(result.headers["set-cookie"]);
    expect(cookie).toContain(`Path=${base}`);
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
  });
});
