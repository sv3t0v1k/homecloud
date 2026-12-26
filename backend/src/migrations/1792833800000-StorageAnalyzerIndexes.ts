import { MigrationInterface, QueryRunner } from 'typeorm';
export class StorageAnalyzerIndexes1792833800000 implements MigrationInterface {
  name='StorageAnalyzerIndexes1792833800000';
  async up(runner:QueryRunner){
    await runner.query('CREATE INDEX "IDX_analyzer_owner_size" ON files ("userId",size DESC,id DESC) WHERE NOT "isFolder" AND NOT "isDeleted"');
    await runner.query(`CREATE INDEX "IDX_analyzer_owner_digest" ON files ("userId","contentSha256",size,id)
      WHERE NOT "isFolder" AND NOT "isDeleted" AND "contentGeneration" IS NOT NULL AND "contentSha256" ~ '^[0-9a-f]{64}$' AND "contentSize"=size AND size>=0`);
    await runner.query('CREATE INDEX "IDX_analyzer_folder_owner_parent" ON folders ("userId","parentId",id)');
  }
  async down(runner:QueryRunner){
    await runner.query('DROP INDEX "IDX_analyzer_folder_owner_parent"');
    await runner.query('DROP INDEX "IDX_analyzer_owner_digest"');
    await runner.query('DROP INDEX "IDX_analyzer_owner_size"');
  }
}
