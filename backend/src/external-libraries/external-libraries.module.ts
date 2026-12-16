import { Module } from "@nestjs/common";
import {
  ExternalLibrariesController,
  ExternalLibraryGuestController,
  ExternalLibraryDownloadsController,
} from "./external-libraries.controller";
import { ExternalLibraryGuestService } from "./library-guest.service";
import { ExternalLibraryUploadsService } from "./library-uploads.service";
import { LibraryDownloadTickets } from "./library-download-ticket";
import { ExternalLibrariesService } from "./external-libraries.service";

@Module({
  controllers: [
    ExternalLibrariesController,
    ExternalLibraryGuestController,
    ExternalLibraryDownloadsController,
  ],
  providers: [
    ExternalLibrariesService,
    LibraryDownloadTickets,
    ExternalLibraryGuestService,
    ExternalLibraryUploadsService,
  ],
})
export class ExternalLibrariesModule {}
