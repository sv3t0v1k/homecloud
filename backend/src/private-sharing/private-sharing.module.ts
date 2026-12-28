import { Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { PrivateReadController } from "./private-read.controller";
import { PrivateReadService } from "./private-read.service";
import { AuthModule } from "../auth/auth.module";
import { PrivateSharingController } from "./private-sharing.controller";
import { PrivateSharingService } from "./private-sharing.service";
@Module({imports:[AuthModule,StorageModule],controllers:[PrivateSharingController,PrivateReadController],providers:[PrivateSharingService,PrivateReadService],exports:[PrivateSharingService]})
export class PrivateSharingModule{}
