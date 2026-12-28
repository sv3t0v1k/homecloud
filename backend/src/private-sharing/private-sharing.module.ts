import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { PrivateSharingController } from "./private-sharing.controller";
import { PrivateSharingService } from "./private-sharing.service";
@Module({imports:[AuthModule],controllers:[PrivateSharingController],providers:[PrivateSharingService],exports:[PrivateSharingService]})
export class PrivateSharingModule{}
