import { ActivityModule } from "../activity/activity.module";
import { Module } from "@nestjs/common";
import { getRepositoryToken, TypeOrmModule } from "@nestjs/typeorm";
import { Repository } from "typeorm";
import { StorageService } from "../storage/storage.service";
import { PreviewSources } from "./preview-sources";
import { PreviewMedia } from "./preview-media";
import { FileEntity } from "../entities/file.entity";
import { PreviewsService } from "./previews.service";
import { PreviewsController } from "./previews.controller";
import { StorageModule } from "../storage/storage.module";
import { AuthModule } from "../auth/auth.module";

@Module({
  imports: [TypeOrmModule.forFeature([FileEntity]), StorageModule, AuthModule, ActivityModule],
  providers: [
    { provide: PreviewMedia, useFactory: (files: Repository<FileEntity>, storage: StorageService) =>
      new PreviewMedia(new PreviewSources(files, storage)), inject: [getRepositoryToken(FileEntity), StorageService] },
    PreviewsService,
  ],
  controllers: [PreviewsController],
  exports: [PreviewsService],
})
export class PreviewsModule {}
