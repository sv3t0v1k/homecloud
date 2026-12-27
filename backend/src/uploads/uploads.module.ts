import { FILE_ACTIVITY_RECORDING } from "../activity/activity-store";
import { FILE_VERSION_PUBLICATION } from "../files/file-version-store";
import { SiteMaintenanceController, SiteMaintenanceService } from "./site-maintenance.service";
import { UploadMaintenanceController, UploadMaintenanceService } from "./upload-maintenance.service";
import { StorageEngine } from "multer";
import { SsdUploadsModule } from "./ssd-uploads.module";
import { SsdIngressCapability } from "./ssd-uploads.service";
import {
  UploadWorkspaceResolver,
  LEGACY_UPLOAD_WORKSPACE,
} from "./upload-workspace";
import { Injectable, Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { UploadChunkEntity } from "../entities/upload-chunk.entity";
import { UploadSessionEntity } from "../entities/upload-session.entity";
import { UploadsService } from "./uploads.service";
import { UploadsController } from "./uploads.controller";
import { StorageService } from "../storage/storage.service";
import { StorageModule } from "../storage/storage.module";
import { FilesModule } from "../files/files.module";
import { UsersModule } from "../users/users.module";
import { AuthModule } from "../auth/auth.module";
import { MulterModule } from "@nestjs/platform-express";
import {
  MulterOptionsFactory,
  MulterModuleOptions,
} from "@nestjs/platform-express/multer/interfaces/files-upload-module.interface";
import { ConfigService } from "@nestjs/config";
import { getMulterFileSizeLimit } from "./chunk-ingress";
import { IngressFileCleanupInterceptor } from "./ingress-file-cleanup.interceptor";
import {
  UploadRateLimitService,
  UploadRateLimitInterceptor,
} from "./upload-rate-limit";
import { abortableDiskStorage } from "./abortable-disk-storage";

@Injectable()
export class SecureUploadMulterOptions implements MulterOptionsFactory {
  private readonly resolver: UploadWorkspaceResolver;
  constructor(
    private readonly configService: ConfigService,
    storageService: StorageService,
  ) {
    this.resolver = new UploadWorkspaceResolver(storageService);
  }
  onModuleDestroy(): void {
    this.resolver.close();
  }
  createMulterOptions(): MulterModuleOptions {
    const resolver = this.resolver;
    const ingressPath = resolver.ingress(LEGACY_UPLOAD_WORKSPACE);
    const guard = (target: string) => {
      resolver.assertPath(target);
    };
    guard(ingressPath);
    resolver.filesystem().mkdir(ingressPath);
    return {
      storage: {
        _handleFile(request, file, callback) {
          const state = request as typeof request & {
            ssdIngress?: SsdIngressCapability;
            ingressFinalizePending?: boolean;
            closeIngress?: () => void;
          };
          const cap = state.ssdIngress;
          const engine = cap
            ? abortableDiskStorage(cap.destination, cap.guard, () => cap.filesystem)
            : abortableDiskStorage(ingressPath, guard, () => resolver.filesystem());
          engine._handleFile(request, file, (error, result) => {
            callback(error, result);
            if (state.ingressFinalizePending) state.closeIngress?.();
          });
        },
        _removeFile(request, file, callback) {
          const cap = (request as typeof request & { ssdIngress?: SsdIngressCapability }).ssdIngress;
          const engine = cap
            ? abortableDiskStorage(cap.destination, cap.guard, () => cap.filesystem)
            : abortableDiskStorage(ingressPath, guard, () => resolver.filesystem());
          engine._removeFile(request, file, callback);
        },
      } satisfies StorageEngine,
      limits: {
        fileSize: getMulterFileSizeLimit(
          this.configService.get("MAX_CHUNK_SIZE"),
        ),
        files: 1,
        fields: 1,
        // Multer 2.4 treats parts as an inclusive maximum: one field + one file.
        parts: 2,
        fieldSize: 32,
        fieldNameSize: 64,
      },
    };
  }
}

@Module({
  imports: [
    TypeOrmModule.forFeature([
      UploadSessionEntity,
      UploadChunkEntity,
      FileEntity,
      FolderEntity,
    ]),
    StorageModule,
    SsdUploadsModule,
    FilesModule,
    UsersModule,
    AuthModule,
    MulterModule.registerAsync({
      imports: [StorageModule],
      useClass: SecureUploadMulterOptions,
    }),
  ],
  providers: [
    { provide: FILE_VERSION_PUBLICATION, useValue: true },
    { provide: FILE_ACTIVITY_RECORDING, useValue: true },
    UploadsService,
    UploadMaintenanceService,
    SiteMaintenanceService,
    IngressFileCleanupInterceptor,
    UploadRateLimitService,
    UploadRateLimitInterceptor,
  ],
  controllers: [UploadsController, UploadMaintenanceController, SiteMaintenanceController],
  exports: [SsdUploadsModule, UploadsService, UploadRateLimitService, UploadRateLimitInterceptor, IngressFileCleanupInterceptor, MulterModule],
})
export class UploadsModule {}
