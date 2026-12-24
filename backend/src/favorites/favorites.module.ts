import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { ExternalLibrariesModule } from "../external-libraries/external-libraries.module";
import { FavoritesController } from "./favorites.controller";
import { FavoritesService } from "./favorites.service";

@Module({
  imports: [AuthModule, ExternalLibrariesModule],
  controllers: [FavoritesController],
  providers: [FavoritesService],
})
export class FavoritesModule {}
