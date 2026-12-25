import { Global, Module, type Type } from "@nestjs/common";
import {
  GUARDS_METADATA,
  MODULE_METADATA,
  PATH_METADATA,
} from "@nestjs/common/constants";
import { JwtGuard } from "../auth/guards/jwt.guard";
import { ConfigModule } from "@nestjs/config";
import { Test } from "@nestjs/testing";
import { DataSource } from "typeorm";
import { ExternalLibrariesController } from "./external-libraries.controller";
import { ExternalLibrariesModule } from "./external-libraries.module";

@Global()
@Module({
  providers: [
    {
      provide: DataSource,
      useValue: {
        options: { type: "postgres" },
        entityMetadatas: [],
        getRepository: () => ({}),
      },
    },
  ],
  exports: [DataSource],
})
class TestDatabaseModule {}

it("boots the external-library module without enrolled disks using real authentication wiring", async () => {
  const app = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        ignoreEnvFile: true,
        ignoreEnvVars: true,
        load: [() => ({ JWT_SECRET: "test-only-library-auth-key" })],
      }),
      TestDatabaseModule,
      ExternalLibrariesModule,
    ],
  }).compile();
  try {
    expect(app.get(ExternalLibrariesController)).toBeDefined();
    const controllers = Reflect.getMetadata(
      MODULE_METADATA.CONTROLLERS,
      ExternalLibrariesModule,
    ) as Type<unknown>[];
    const nas = controllers.find(
      (c) =>
        Reflect.getMetadata(PATH_METADATA, c) ===
        "external-libraries/admin/nas",
    );
    expect(nas).toBeDefined();
    expect(Reflect.getMetadata(GUARDS_METADATA, nas!)).toContain(JwtGuard);
    expect(app.get(nas!)).toBeDefined();
  } finally {
    await app.close();
  }
});
