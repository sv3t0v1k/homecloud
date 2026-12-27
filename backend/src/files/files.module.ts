import { FileVersionsService } from "./file-versions.service";
import { FileVersionsController } from "./file-versions.controller";
import { FILE_VERSION_PUBLICATION } from "./file-version-store";
import { FileVersionCleanupService } from "./file-version-cleanup.service";
import { ArchiveDownloadsService } from "./archive-downloads.service";
import { ArchivePrepareController, NativeArchiveController } from "./archive-downloads.controller";
import { DownloadCapabilityService } from "./download-capability.service";
import { NativeDownloadsController } from "./native-downloads.controller";
import { Module } from "@nestjs/common";
import { TypeOrmModule } from "@nestjs/typeorm";
import { FileEntity } from "../entities/file.entity";
import { FolderEntity } from "../entities/folder.entity";
import { FilesService } from "./files.service";
import { FileCopyAdmissionService } from "./file-copy-admission.service";
import { FilesController } from "./files.controller";
import { StorageModule } from "../storage/storage.module";
import { UsersModule } from "../users/users.module";
import { AuthModule } from "../auth/auth.module";

@Module({
  imports: [
    TypeOrmModule.forFeature([FileEntity, FolderEntity]),
    StorageModule,
    UsersModule,
    AuthModule,
  ],
  providers: [{ provide: FILE_VERSION_PUBLICATION, useValue:true }, FilesService, FileCopyAdmissionService, DownloadCapabilityService, ArchiveDownloadsService, FileVersionCleanupService, FileVersionsService],
  controllers: [FilesController, NativeDownloadsController, ArchivePrepareController, NativeArchiveController, FileVersionsController],
  exports: [FilesService, FileVersionsService],
})
export class FilesModule {}
