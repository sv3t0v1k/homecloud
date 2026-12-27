import { Global,Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import { STORAGE_ANALYZER_HISTORY } from './storage-analyzer.service';
import { FileVersionHistoryReader } from './file-version-history.reader';
import { StorageAnalyzerModule } from './storage-analyzer.module';
import { AdminStorageAnalyzerController,StorageAnalyzerController } from './storage-analyzer.controller';
@Global()
@Module({providers:[{provide:DataSource,useValue:{options:{type:'postgres'},entityMetadatas:[],getRepository:()=>({})}}],exports:[DataSource]})
class TestDbModule {}
it('boots the analyzer with real JWT dependency injection and version history reader',async()=>{
  const testing=await Test.createTestingModule({imports:[ConfigModule.forRoot({isGlobal:true,ignoreEnvFile:true,ignoreEnvVars:true,load:[()=>({JWT_SECRET:'fixture-only-key'})]}),TestDbModule,StorageAnalyzerModule]}).compile();
  try{
    expect(testing.get(StorageAnalyzerController)).toBeDefined();
    expect(testing.get(AdminStorageAnalyzerController)).toBeDefined();
    expect(testing.get(STORAGE_ANALYZER_HISTORY)).toBeInstanceOf(FileVersionHistoryReader);
  }finally{await testing.close();}
});
