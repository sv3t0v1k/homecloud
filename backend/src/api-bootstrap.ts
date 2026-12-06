import { PublicUploadsService } from "./sharing/public-uploads.service";
import { NestExpressApplication } from "@nestjs/platform-express";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ValidationPipe } from "@nestjs/common";
import { HttpExceptionFilter } from "./common/errors/http-exception.filter";
import { TransformInterceptor } from "./common/interceptors/transform.interceptor";
import { omitPreviewIdentity } from "./common/preview-response";
import { structuredLogger } from "./common/observability/structured-logger";
import { requestObservability } from "./common/observability/request-observability";
import { MetricsService } from "./common/observability/metrics.service";
import { ConfigService } from "@nestjs/config";
import { applySecurityMiddleware } from "./common/security.config";
import { JwtService } from "@nestjs/jwt";
import { JwtStrategy } from "./auth/jwt.strategy";
import { UploadRateLimitService } from "./uploads/upload-rate-limit";
import { configureTrustedProxy } from "./common/trusted-proxy";
import { validateStartupConfiguration } from "./common/startup-validation.service";
import { assertInheritedRootFence } from "./uploads/inherited-root-fence";

export async function bootstrap() {
  // Keep direct callers behind the same boundary as main.ts. Importing
  // this module alone must never create a second, unfenced API process.
  if (process.platform === "linux") {
    assertInheritedRootFence();
  }

  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    logger: structuredLogger,
    bodyParser: false,
  });

  app.set("json replacer", omitPreviewIdentity);

  await validateStartupConfiguration(app);

  const configService = app.get(ConfigService);

  configureTrustedProxy(app, configService);
  app.use(requestObservability(app.get(MetricsService)));
  applySecurityMiddleware(app, configService, {
    jwtService: app.get(JwtService),
    jwtStrategy: app.get(JwtStrategy),
    uploads: app.get(UploadRateLimitService),
    publicUploads: app.get(PublicUploadsService),
  });
  app.useBodyParser("json");
  app.useBodyParser("urlencoded", { extended: true });

  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new TransformInterceptor());

  app.setGlobalPrefix("api/v1");

  const port = configService.get("PORT") || 3000;
  await app.listen(port);
  structuredLogger.event("info", "backend_listening", {
    context: "Bootstrap",
    port,
  });
}
