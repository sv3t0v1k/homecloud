import { ActivityModule } from "./activity/activity.module";
import { validateProductionConfig } from "./common/production-config";
import { Module } from "@nestjs/common";
import { ConfigModule, ConfigService } from "@nestjs/config";
import { TypeOrmModule } from "@nestjs/typeorm";
import { AuthModule } from "./auth/auth.module";
import { UsersModule } from "./users/users.module";
import { ViewerModule } from "./viewer/viewer.module";
import { FilesModule } from "./files/files.module";
import { UploadsModule } from "./uploads/uploads.module";
import { PrivateSharingModule } from "./private-sharing/private-sharing.module";
import { SharingModule } from "./sharing/sharing.module";
import { PreviewsModule } from "./previews/previews.module";
import { StorageModule } from "./storage/storage.module";
import { UpdatesModule } from "./updates/updates.module";
import { ExternalLibrariesModule } from "./external-libraries/external-libraries.module";
import { FavoritesModule } from "./favorites/favorites.module";
import { CommonModule } from "./common/common.module";
import { MetricsController } from "./common/observability/metrics.controller";
import { MetricsService } from "./common/observability/metrics.service";
import { StorageDiagnosticsController } from "./diagnostics/storage-diagnostics.controller";
import { StorageDiagnosticsService } from "./diagnostics/storage-diagnostics.service";
import { StorageAnalyzerModule } from "./storage-analyzer/storage-analyzer.module";
import { HealthController } from "./common/health.controller";

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      validate: validateProductionConfig,
      envFilePath: [".env", ".env.local"],
    }),
    TypeOrmModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        type: "postgres",
        url: configService.get("DATABASE_URL"),
        synchronize: false,
        logging: false,
        entities: [__dirname + "/**/*.entity{.js,.ts}"],
        migrations: [__dirname + "/migrations/*{.ts,.js}"],
        cli: {
          migrationsDir: __dirname + "/migrations",
        },
        extra: {
          max: 20,
          idleTimeoutMillis: 30000,
          connectionTimeoutMillis: 2000,
        },
      }),
    }),
    AuthModule,
    UsersModule,
    FilesModule,
    ViewerModule,
    UploadsModule,
    SharingModule,
    PrivateSharingModule,
    PreviewsModule,
    StorageModule,
    UpdatesModule,
    ExternalLibrariesModule,
    FavoritesModule,
    ActivityModule,
    CommonModule,
    StorageAnalyzerModule,
  ],
  controllers: [HealthController, MetricsController, StorageDiagnosticsController],
  providers: [MetricsService, StorageDiagnosticsService],
})
export class AppModule {}
