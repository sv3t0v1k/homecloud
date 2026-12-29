import { randomUUID } from "node:crypto";
import { DataSource } from "typeorm";
import { AddTrashGeneration1792834600000 } from "../migrations/1792834600000-AddTrashGeneration";
import { assertTrashGeneration, trashSnapshotToken } from "./trash-identity";

const url = process.env.HOMECLOUD_TEST_DATABASE_URL;
const postgres = url ? describe : describe.skip;

postgres("Trash generation migration on existing records", () => {
  it("backfills stable independent legacy generations without inventing original paths", async () => {
    const schema = "trash_generation_" + randomUUID().replace(/-/g,"");
    const admin = await new DataSource({ type:"postgres", url }).initialize();
    let db: DataSource | undefined;
    try {
      await admin.query(`CREATE SCHEMA "${schema}"`);
      db = await new DataSource({ type:"postgres", url, schema, extra:{options:`-c search_path=${schema}`} }).initialize();
      await db.query('CREATE TABLE folders(id int PRIMARY KEY,"userId" int,"isDeleted" bool)');
      await db.query('CREATE TABLE files(id int PRIMARY KEY,"userId" int,"isDeleted" bool,"isFolder" bool,"folderId" int)');
      await db.query('INSERT INTO folders VALUES(1,7,true),(2,7,false)');
      await db.query('INSERT INTO files VALUES(3,7,true,true,1),(4,7,true,false,NULL),(5,7,false,false,NULL),(6,7,false,true,2)');
      const migration = new AddTrashGeneration1792834600000();
      await db.transaction(manager => migration.up(manager.queryRunner!));
      const [folder, visible] = await db.query('SELECT * FROM folders ORDER BY id');
      const [mirror, independent, live, visibleMirror] = await db.query('SELECT * FROM files ORDER BY id');
      expect(folder.originalParentPath).toBeNull();
      expect(mirror.trashGeneration).toBe(folder.trashGeneration);
      expect(independent.trashGeneration).not.toBe(folder.trashGeneration);
      expect(independent.originalParentPath).toBeNull();
      expect(visible.trashGeneration).toBeNull();
      expect(live.trashGeneration).toBeNull();
      expect(visibleMirror.trashGeneration).toBeNull();
      expect(() => assertTrashGeneration(folder, folder.trashGeneration)).not.toThrow();
      expect(() => assertTrashGeneration(independent, independent.trashGeneration)).not.toThrow();
      expect(() => assertTrashGeneration(independent, folder.trashGeneration)).toThrow();
      expect(trashSnapshotToken(7,[independent],[folder])).not.toBe(trashSnapshotToken(8,[independent],[folder]));
    } finally {
      if (db?.isInitialized) await db.destroy();
      await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.destroy();
    }
  });
});
