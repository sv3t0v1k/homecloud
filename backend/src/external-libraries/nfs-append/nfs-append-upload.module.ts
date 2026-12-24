import { Module } from "@nestjs/common";
import { AuthModule } from "../../auth/auth.module";
import { ExternalLibrariesModule } from "../external-libraries.module";
import { ExternalLibrariesService } from "../external-libraries.service";
import { NfsAppendUploadController } from "./nfs-append-upload.controller";
import {
  NfsAppendUploadService,
  NFS_APPEND_UPLOAD_TARGET,
} from "./nfs-append-upload.service";
// Explicit integration module. NOT imported in AppModule until the signed
// host/reader/writer/backup/ingress acceptance gates are jointly approved.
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
