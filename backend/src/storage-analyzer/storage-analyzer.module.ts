import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminStorageAnalyzerController, StorageAnalyzerController } from './storage-analyzer.controller';
import { StorageAnalyzerService, STORAGE_ANALYZER_HISTORY } from './storage-analyzer.service';
import { FileVersionHistoryReader } from './file-version-history.reader';
@Module({
  imports:[AuthModule],
  controllers:[StorageAnalyzerController,AdminStorageAnalyzerController],
  providers:[StorageAnalyzerService,{provide:STORAGE_ANALYZER_HISTORY,useClass:FileVersionHistoryReader}],
})
export class StorageAnalyzerModule {}
