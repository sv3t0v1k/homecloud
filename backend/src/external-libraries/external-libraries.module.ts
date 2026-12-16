import { Module } from "@nestjs/common";
import {
  ExternalLibrariesController,
  ExternalLibraryDownloadsController,
} from "./external-libraries.controller";
import { LibraryDownloadTickets } from "./library-download-ticket";
import { ExternalLibrariesService } from "./external-libraries.service";

@Module({
  controllers: [
    ExternalLibrariesController,
    ExternalLibraryDownloadsController,
  ],
  providers: [ExternalLibrariesService, LibraryDownloadTickets],
})
export class ExternalLibrariesModule {}
