import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { AdminStorageAnalyzerController, StorageAnalyzerController } from './storage-analyzer.controller';
import { StorageAnalyzerService } from './storage-analyzer.service';
@Module({
  imports:[AuthModule],
  controllers:[StorageAnalyzerController,AdminStorageAnalyzerController],
  providers:[StorageAnalyzerService],
})
export class StorageAnalyzerModule {}
