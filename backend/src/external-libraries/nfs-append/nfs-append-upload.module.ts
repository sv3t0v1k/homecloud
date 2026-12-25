import { Module } from "@nestjs/common";
import { AuthModule } from "../../auth/auth.module";
import { ExternalLibrariesModule } from "../external-libraries.module";
import { ExternalLibrariesService } from "../external-libraries.service";
import { NfsAppendUploadController } from "./nfs-append-upload.controller";
import {
  NfsAppendUploadService,
  NFS_APPEND_UPLOAD_TARGET,
} from "./nfs-append-upload.service";
// The target resolver requires the exact signed v3 source and explicit
// append flag. Ordinary local/v2 installations never grant this API access.
@Module({
  imports: [AuthModule, ExternalLibrariesModule],
  controllers: [NfsAppendUploadController],
  providers: [
    NfsAppendUploadService,
    {
      provide: NFS_APPEND_UPLOAD_TARGET,
      useExisting: ExternalLibrariesService,
    },
  ],
})
export class NfsAppendUploadModule {}
