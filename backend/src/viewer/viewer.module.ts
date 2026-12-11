import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { FilesModule } from "../files/files.module";
import { StorageModule } from "../storage/storage.module";
import { ViewerController } from "./viewer.controller";
import { ViewerService } from "./viewer.service";

@Module({
  imports: [AuthModule, FilesModule, StorageModule],
  controllers: [ViewerController],
  providers: [ViewerService],
})
export class ViewerModule {}
