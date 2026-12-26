import { Global,Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { StorageAnalyzerModule } from './storage-analyzer.module';
import { AdminStorageAnalyzerController,StorageAnalyzerController } from './storage-analyzer.controller';
@Global()
@Module({providers:[{provide:DataSource,useValue:{options:{type:'postgres'},entityMetadatas:[],getRepository:()=>({})}}],exports:[DataSource]})
class TestDbModule {}
it('boots the analyzer with real JWT dependency injection and no versions schema',async()=>{
  const testing=await Test.createTestingModule({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true,ignoreEnvVars:true,load:[()=>({JWT_SECRET:'fixture-only-key'})]}),TestDbModule,StorageAnalyzerModule]}).compile();
  try{
    expect(testing.get(StorageAnalyzerController)).toBeDefined();
    expect(testing.get(AdminStorageAnalyzerController)).toBeDefined();
  }finally{await testing.close();}
});
