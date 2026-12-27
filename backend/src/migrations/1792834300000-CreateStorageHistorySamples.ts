import { MigrationInterface, QueryRunner } from 'typeorm';

export class CreateStorageHistorySamples1792834300000 implements MigrationInterface {
  name='CreateStorageHistorySamples1792834300000';
  async up(runner:QueryRunner){
    await runner.query(`CREATE TABLE storage_history_samples (
      minute bigint PRIMARY KEY CHECK(minute>=0),
      observed_seconds integer NOT NULL CHECK(observed_seconds BETWEEN 45 AND 75),
      intake_bytes bigint CHECK(intake_bytes BETWEEN 0 AND 9007199254740991),
      durable_bytes bigint CHECK(durable_bytes BETWEEN 0 AND 9007199254740991),
      cpu_percent double precision NOT NULL CHECK(cpu_percent>=0 AND cpu_percent<'Infinity'::float8),
      rss_bytes bigint NOT NULL CHECK(rss_bytes BETWEEN 0 AND 9007199254740991),
      CHECK((intake_bytes IS NULL)=(durable_bytes IS NULL))
    )`);
  }
  async down(runner:QueryRunner){await runner.query('DROP TABLE storage_history_samples');}
}
