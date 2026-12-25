import { Module } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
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
    ExternalLibrariesController,
    ExternalLibraryGuestController,
    ExternalLibraryDownloadsController,
    NfsAppendUploadController,
  ],
  providers: [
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
