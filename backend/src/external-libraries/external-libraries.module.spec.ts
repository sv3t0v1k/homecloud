import { Global, Module } from "@nestjs/common";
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
  } finally {
    await app.close();
  }
});
