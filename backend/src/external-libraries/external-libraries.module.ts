import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import {
  NasEnrollmentBridge,
  configuredNasBridge,
} from "./nas-enrollment/nas-enrollment.bridge";
import { NasEnrollmentService } from "./nas-enrollment/nas-enrollment.service";
import { NasEnrollmentController } from "./nas-enrollment/nas-enrollment.controller";
import { AuthModule } from "../auth/auth.module";
import { GuestLinkRegistry } from "./library-guest-registry";
import {
  ExternalLibrariesController,
  ExternalLibraryGuestController,
  ExternalLibraryDownloadsController,
} from "./external-libraries.controller";
import { ExternalLibraryGuestService } from "./library-guest.service";
import { ExternalLibraryUploadsService } from "./library-uploads.service";
import { LibraryDownloadTickets } from "./library-download-ticket";
import { ExternalLibrariesService } from "./external-libraries.service";
import { NfsAppendUploadController } from "./nfs-append/nfs-append-upload.controller";
import {
  NfsAppendUploadService,
  NFS_APPEND_UPLOAD_TARGET,
} from "./nfs-append/nfs-append-upload.service";

@Module({
  imports: [AuthModule],
  exports: [ExternalLibrariesService],
  controllers: [
    NasEnrollmentController,
    ExternalLibrariesController,
    ExternalLibraryGuestController,
    ExternalLibraryDownloadsController,
    NfsAppendUploadController,
  ],
  providers: [
    {
      provide: NasEnrollmentBridge,
      inject: [ConfigService],
      useFactory: configuredNasBridge,
    },
    NasEnrollmentService,
    {
      provide: GuestLinkRegistry,
      inject: [ConfigService],
      useFactory: (config: ConfigService) =>
        GuestLinkRegistry.fromConfiguration(
          config.get<string>("HOMECLOUD_EXTERNAL_LINK_REGISTRY"),
        ),
    },
    ExternalLibrariesService,
    LibraryDownloadTickets,
    ExternalLibraryGuestService,
    ExternalLibraryUploadsService,
    NfsAppendUploadService,
    {
      provide: NFS_APPEND_UPLOAD_TARGET,
      useExisting: ExternalLibrariesService,
    },
  ],
})
export class ExternalLibrariesModule {}
