import { CallHandler, ExecutionContext } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { NestExpressApplication } from "@nestjs/platform-express";
import request = require("supertest");
import { omitPreviewIdentity } from "./preview-response";
import { TransformInterceptor } from "./interceptors/transform.interceptor";
import { FileEntity } from "../entities/file.entity";
import { FilesController } from "../files/files.controller";
import { FilesService } from "../files/files.service";
import { StorageService } from "../storage/storage.service";
import { UploadsController } from "../uploads/uploads.controller";
import { UploadsService } from "../uploads/uploads.service";
import { SharingController } from "../sharing/sharing.controller";
import { SharingService } from "../sharing/sharing.service";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { UploadRateLimitInterceptor } from "../uploads/upload-rate-limit";
import { IngressFileCleanupInterceptor } from "../uploads/ingress-file-cleanup.interceptor";

describe("HTTP: изоляция метаданных предпросмотра", () => {
  let app: NestExpressApplication;

  const visible = {
    id: 1,
    name: "photo.png",
    size: "100",
    mimeType: "image/png",
  };

  const identity = {
    contentGeneration: "00000000-0000-4000-8000-000000000001",
    contentSha256: "a".repeat(64),
    contentSize: "100",
    previewBinding: "/storage/internal-preview-object",
    previewVisibilityVersion: "7",
  };

  const file: FileEntity = Object.assign(
    new FileEntity(), visible, identity,
  );

  const share = {
    id: 3,
    token: "fixture",
    fileId: 1,
    isFolder: false,
    password: null,
    file,
  };

  beforeAll(async () => {
    const pass = {
      intercept: (_: ExecutionContext, next: CallHandler) =>
        next.handle(),
    };

    const module = await Test.createTestingModule({
      controllers: [
        FilesController,
        UploadsController,
        SharingController,
      ],
      providers: [
        {
          provide: FilesService,
          useValue: {
            findAll: async () => [file],
            findOne: async () => file,
            getTrash: async () => ({ files: [file] }),
            search: async () => ({ files: [{ ...file }] }),
            copyFile: async () => file,
          },
        },
        {
          provide: StorageService,
          useValue: {},
        },
        {
          provide: UploadsService,
          useValue: {
            completeUpload: async () => file,
          },
        },
        {
          provide: SharingService,
          useValue: {
            findShareByToken: async () => share,
            verifyPublicShare: async () => share,
            listUserShares: async () => [share],
            listSharedChildren: async () => ({ files: [file] }),
          },
        },
      ],
    })
      .overrideGuard(JwtGuard)
      .useValue({
        canActivate: (context: ExecutionContext) => {
          context.switchToHttp().getRequest().user = {
            userId: 1,
          };
          return true;
        },
      })
      .overrideInterceptor(UploadRateLimitInterceptor)
      .useValue(pass)
      .overrideInterceptor(IngressFileCleanupInterceptor)
      .useValue(pass)
      .compile();

    app = module.createNestApplication<NestExpressApplication>();
    app.set("json replacer", omitPreviewIdentity);
    app.useGlobalInterceptors(new TransformInterceptor());
    app.setGlobalPrefix("api/v1");
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  it("L-01-R01: legacy каталог и поиск передают null", async () => {
    file.contentGeneration = null;

    try {
      const client = request(app.getHttpServer());

      const directory = await client
        .get("/api/v1/files").expect(200);

      const search = await client
        .get("/api/v1/files/search?q=photo").expect(200);

      expect(directory.body.data[0].previewVersion).toBeNull();
      expect(search.body.data.files[0].previewVersion).toBeNull();

      expect(directory.text).not.toContain('"contentGeneration"');
      expect(search.text).not.toContain('"contentGeneration"');
    } finally {
      file.contentGeneration = identity.contentGeneration;
    }
  });

  it.each([
    ["GET", "/files", 200],
    ["GET", "/files/1", 200],
    ["GET", "/files/trash", 200],
    ["GET", "/files/search?q=photo", 200],
    ["POST", "/files/1/copy", 201],
    ["POST", "/uploads/session/fixture/complete", 200],
    ["GET", "/sharing", 200],
    ["GET", "/sharing/public/fixture", 200],
    ["POST", "/sharing/public/fixture/verify", 201],
    ["GET", "/sharing/public/fixture/children", 200],
  ])("%s %s", async (method, route, status) => {
    const client = request(app.getHttpServer());
    const url = "/api/v1" + route;

    const response = await (
      method === "GET"
        ? client.get(url)
        : client.post(url).send({})
    ).expect(status);

    expect(response.text).toContain("photo.png");

    for (const key of Object.keys(identity)) {
      expect(response.text).not.toContain(`"${key}"`);
    }

    expect(response.text).not.toContain(
      "/storage/internal-preview-object",
    );

    if (route === "/files") {
      expect(response.body.data[0].previewVersion)
        .toBe(identity.contentGeneration);
    } else if (route === "/files/search?q=photo") {
      expect(response.body.data.files[0].previewVersion)
        .toBe(identity.contentGeneration);
    } else {
      // Не добавляем версию в sharing, uploads, trash
      // или прочие существующие HTTP-контракты.
      expect(response.text).not.toContain('"previewVersion"');
    }

    expect(file).not.toHaveProperty("previewVersion");
    expect(file).toMatchObject(identity);
  });
});
