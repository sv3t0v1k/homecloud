import { PreviewIoTestFixture } from "./preview-io-test-fixture";
import { DataSource } from "typeorm";
import { randomUUID, createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PreviewContentIdentity1792831800000 } from "../migrations/1792831800000-PreviewContentIdentity";
import { PreviewSources } from "./preview-sources";

const databaseUrl = process.env.HOMECLOUD_TEST_DATABASE_URL;
const describePostgres = databaseUrl ? describe : describe.skip;

describePostgres("Безопасный снимок содержимого — PostgreSQL", () => {
  let db: DataSource;
  let sources: PreviewSources;
  let root: string;
  let filePath: string;
  let storage: any;
  let io: PreviewIoTestFixture;
  const schema = `preview_source_${randomUUID().replace(/-/g, '')}`;
  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-preview-source-'));
    filePath = path.join(root, 'input');
    db = new DataSource({ type: 'postgres', url: databaseUrl, extra: {
      max: 20,
      connectionTimeoutMillis: 2000,
      options: `-c search_path=${schema}`,
    } });
    await db.initialize(); await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`CREATE TABLE users (id integer PRIMARY KEY, "isActive" boolean DEFAULT true, "sessionVersion" bigint NOT NULL DEFAULT 1)`);
    await db.query(`CREATE TABLE files (id integer PRIMARY KEY, "userId" integer NOT NULL, "parentId" integer, "folderId" integer, "isDeleted" boolean DEFAULT false, "isFolder" boolean DEFAULT false, "mimeType" text DEFAULT 'image/png', "storagePath" text, "storageLocationId" uuid, "relativeObjectKey" text, size bigint, checksum text)`);
    await db.query(`CREATE TABLE folders (id integer PRIMARY KEY, "userId" integer NOT NULL, "parentId" integer, "isDeleted" boolean DEFAULT false)`);
    const runner = db.createQueryRunner(); await runner.startTransaction();
    try { await new PreviewContentIdentity1792831800000().up(runner); await runner.commitTransaction(); }
    catch (error) { await runner.rollbackTransaction(); throw error; } finally { await runner.release(); }
    // Этот adapter не заменяет native openat2 security qualification.
    // Здесь проверяются реальная БД/идентичность/TOCTOU; native adapter проверяется отдельно.
    storage = {
      resolveFilePath: (file: any) => file.storagePath,
      openReadOnlyFileSecure: (file: string) => fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK),
    };
    io = new PreviewIoTestFixture(storage);

    Object.assign(storage, {
      readPreviewSnapshot: io.readPreviewSnapshot.bind(io),
    });

    sources = new PreviewSources({ manager: db.manager } as any, storage);
  });
  afterAll(async () => {
    if (db?.isInitialized) { await db.query(`DROP SCHEMA "${schema}" CASCADE`); await db.destroy(); }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });
  beforeEach(async () => {
    fs.rmSync(filePath, { force: true }); fs.writeFileSync(filePath, 'legacy');
    await db.query('TRUNCATE files, folders, users CASCADE');
    await db.query('INSERT INTO users (id) VALUES (1),(2)');
    await db.query(`INSERT INTO files (id,"userId","storagePath",size) VALUES (10,1,$1,6)`, [filePath]);
  });
  it('регистрирует legacy SHA256 и поколение по запросу и дедуплицирует параллельные чтения', async () => {
    const pending = Promise.all(
      Array.from({ length: 16 }, () => sources.capture(1, 10)),
    );

    // Один физический snapshot не допускает неограниченного fan-out.
    const observed = pending.then(
      result => ({ result }),
      error => ({ error }),
    );

    await expect(sources.capture(1, 10))
      .rejects.toMatchObject({ status: 503 });

    const completed = await observed;

    if ("error" in completed) throw completed.error;

    const values = completed.result;
    expect(new Set(values.map(value => value.generation)).size).toBe(1);
    expect(values[0].sha256).toBe(createHash('sha256').update('legacy').digest('hex'));
    expect(values[0].data.toString()).toBe('legacy');
    expect(values[0].generation).toMatch(/^[a-f0-9-]{36}$/);
    const [row] = await db.query('SELECT "contentGeneration", "contentSha256", "contentSize", "previewBinding" FROM files WHERE id=10');
    expect(row.contentGeneration).toBe(values[0].generation); expect(row.contentSize).toBe('6');
    expect(row.contentSha256).toBe(values[0].sha256); expect(row.previewBinding).not.toBeNull();
  });
  it('отказывает чужому владельцу и неактивному пользователю', async () => {
    await expect(sources.capture(2, 10)).rejects.toMatchObject({ status: 404 });
    await db.query('UPDATE users SET "isActive"=false WHERE id=1');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 404 });
  });
  it('отказывает удалённому файлу и скрытому предку', async () => {
    await db.query('UPDATE files SET "isDeleted"=true WHERE id=10');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 404 });
    await db.query('INSERT INTO folders (id,"userId","isDeleted") VALUES (20,1,true)');
    await db.query('UPDATE files SET "isDeleted"=false,"parentId"=20 WHERE id=10');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 404 });
  });
  it('не принимает подменённое содержимое того же размера как прежнее поколение', async () => {
    const before = await sources.capture(1, 10);
    fs.writeFileSync(filePath, 'forged');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 400 });
    expect(before.data.toString()).toBe('legacy');
  });
  it('разрешённая замена получает новое поколение', async () => {
    const before = await sources.capture(1, 10);
    const replacement = path.join(root, 'replacement'); fs.writeFileSync(replacement, 'second');
    await db.query('UPDATE files SET "storagePath"=$1 WHERE id=10', [replacement]);
    const after = await sources.capture(1, 10);
    expect(after.generation).not.toBe(before.generation); expect(after.sha256).not.toBe(before.sha256);
    await expect(sources.recheck(before, undefined, "1")).rejects.toMatchObject({ status: 404 });
  });
  it('повторная проверка отказывает после утраты доступа и изменения видимости', async () => {
    const before = await sources.capture(1, 10);
    await db.query('UPDATE files SET "isDeleted"=true WHERE id=10');
    await expect(sources.recheck(before, undefined, "1")).rejects.toMatchObject({ status: 404 });
    await db.query('UPDATE files SET "isDeleted"=false WHERE id=10');
    await expect(sources.recheck(before, undefined, "1")).rejects.toMatchObject({ status: 404 });
  });
  it('сверяет DB размер, отказывает симлинку и не читает файл более 5 МиБ', async () => {
    await db.query('UPDATE files SET size=7 WHERE id=10');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 400 });
    await db.query('UPDATE files SET size=6 WHERE id=10');
    fs.unlinkSync(filePath); fs.symlinkSync('/etc/passwd', filePath);
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 404 });
    fs.unlinkSync(filePath); fs.writeFileSync(filePath, Buffer.alloc(5242881));
    await db.query('UPDATE files SET size=5242881 WHERE id=10');
    await expect(sources.capture(1, 10)).rejects.toMatchObject({ status: 400 });
  });
  it('обнаруживает реальную подмену во время descriptor-based чтения', async () => {
    fs.writeFileSync(filePath, Buffer.alloc(1048576, 65));
    await db.query('UPDATE files SET size=1048576 WHERE id=10');
    const pending = sources.capture(1, 10);
    const observed = pending.then(value => ({ value }), error => ({ error }));
    const timer = setTimeout(() => fs.writeFileSync(filePath, Buffer.alloc(1048576, 66)), 20);
    try { expect(await observed).toMatchObject({ error: { status: 400 } }); } finally { clearTimeout(timer); }
  });
  it('новый экземпляр после restore не принимает прежний снимок', async () => {
    const before = await sources.capture(1, 10);
    const restarted = new PreviewSources({ manager: db.manager } as any, storage);
    await expect(restarted.recheck(before, undefined, "1")).rejects.toMatchObject({ status: 404 });
  });
  it('отмена ожидающих запросов немедленно освобождает очередь и не регистрирует их содержимое', async () => {
    await db.query(`INSERT INTO files(id,"userId","storagePath",size) SELECT id,1,$1,6 FROM generate_series(11,26) id`, [filePath]);
    await db.query(`INSERT INTO files(id,"userId","storagePath",size) VALUES(99,1,$1,6)`, [filePath]);
    const lock = db.createQueryRunner(); await lock.startTransaction();
    await lock.query('SELECT id FROM users WHERE id=1 FOR UPDATE');
    const first = sources.capture(1, 10);
    const controllers = Array.from({ length: 16 }, () => new AbortController());
    const waiting = controllers.map((controller, index) => {
      const capture = sources.capture(1, index + 11, controller.signal);
      return expect(capture).rejects.toMatchObject({ status: 503 });
    });
    controllers.forEach(controller => controller.abort());
    // Успех нового capture до снятия блокировки доказывается отсутствием queue-full отказа.
    const next = sources.capture(1, 99);
    const observed = next.then(value => ({ value }), error => ({ error }));
    try { await lock.commitTransaction(); } finally { await lock.release(); }
    await first; await Promise.all(waiting);
    const result = await observed; expect(result).not.toHaveProperty('error');
    const [row] = await db.query('SELECT count(*) FROM files WHERE id BETWEEN 11 AND 26 AND "contentGeneration" IS NOT NULL');
    expect(row.count).toBe('0');
  });
  it('отмена одного подписчика не отменяет общее чтение для другого', async () => {
    const controller = new AbortController();
    const cancelled = sources.capture(1, 10, controller.signal).then(() => null, error => error);
    const live = sources.capture(1, 10);
    controller.abort(); expect(await cancelled).toMatchObject({ status: 503 });
    expect((await live).data.toString()).toBe('legacy');
  });

  it("M-04: ограничивает реальный SQL admission, очередь и отмену при отзыве сессии", async () => {
    const snapshot = await sources.capture(1, 10);

    // Для этой проверки физический snapshot уже квалифицирован.
    // Изолируем нагрузку именно финальных SQL-транзакций.
    const capture = jest.spyOn(sources, "capture")
      .mockResolvedValue(snapshot);

    const lock = db.createQueryRunner();

    const controllers = Array.from(
      { length: 16 },
      () => new AbortController(),
    );

    const pending: Array<Promise<unknown>> = [];

    const observe = (signal?: AbortSignal) =>
      sources.recheck(snapshot, signal, "1").then(
        () => ({ accepted: true }),
        error => ({ error }),
      );

    try {
      await lock.startTransaction();

      await lock.query(
        'SELECT id FROM users WHERE id=1 FOR UPDATE',
      );

      controllers.forEach(controller => {
        pending.push(observe(controller.signal));
      });

      // Все 16 admission slots заняты: четыре active и 12 queued.
      await expect(sources.recheck(snapshot, undefined, "1"))
        .rejects.toMatchObject({ status: 503 });

      const activeAdmissions = async () => {
        const [row] = await db.query(
          `SELECT count(*)::integer AS count
             FROM pg_stat_activity
            WHERE datname=current_database()
              AND pid<>pg_backend_pid()
              AND wait_event_type='Lock'
              AND query LIKE $1`,
          ['%SELECT "previewVisibilityVersion", "sessionVersion"%FOR SHARE%'],
        );

        return Number(row.count);
      };

      let active = 0;

      // Не ждём бесконечно и не превышаем штатный lock_timeout.
      for (let attempt = 0; attempt < 30; attempt++) {
        active = await activeAdmissions();

        if (active === 4) break;

        await new Promise(resolve => setTimeout(resolve, 20));
      }

      expect(active).toBe(4);
      expect(capture).toHaveBeenCalledTimes(4);

      // Независимое чтение списка файлов не вытеснено
      // нагрузкой финального admission.
      const files = await db.query(
        'SELECT id FROM files WHERE "userId"=1 AND "isDeleted"=false ORDER BY id LIMIT 50',
      );

      expect(files).toEqual([{ id: 10 }]);

      // Отмена активного клиента не должна освободить
      // выполняющуюся SQL-транзакцию.
      controllers[0].abort();

      await expect(sources.recheck(snapshot, undefined, "1"))
        .rejects.toMatchObject({ status: 503 });

      expect(await activeAdmissions()).toBe(4);

      // Отмена queued клиента освобождает именно очередь.
      controllers[15].abort();

      await expect(pending[15]).resolves.toMatchObject({
        error: { status: 503 },
      });

      pending.push(observe());

      await expect(sources.recheck(snapshot, undefined, "1"))
        .rejects.toMatchObject({ status: 503 });

      // Отзыв версии сессии фиксируется до допуска всех ожидающих.
      await lock.query(
        'UPDATE users SET "sessionVersion"=2 WHERE id=1',
      );

      await lock.commitTransaction();

      const results = await Promise.all(pending);

      expect(results).toHaveLength(17);
      expect(results[15]).toMatchObject({ error: { status: 503 } });

      for (let index = 0; index < results.length; index++) {
        if (index === 0 || index === 15) continue;

        expect(results[index]).toMatchObject({
          error: { status: 401 },
        });
      }

      // Успех новой сессии после завершения всех старых операций.
      await expect(sources.recheck(snapshot, undefined, "2"))
        .resolves.toBeUndefined();

      expect(await activeAdmissions()).toBe(0);
    } finally {
      controllers.forEach(controller => controller.abort());

      if (lock.isTransactionActive) await lock.rollbackTransaction();

      await lock.release();
      await Promise.allSettled(pending);

      capture.mockRestore();
    }
  }, 15000);

  // P-M02-R03: границы физического снимка и SQL admission.

  it.each([false, true])(
    "отказывает штатной смене размещения перед регистрацией; registered=%s",
    async registered => {
      if (registered) await sources.capture(1, 10);

      const replacement = path.join(root, "replacement");
      fs.writeFileSync(replacement, "second");

      const original = storage.readPreviewSnapshot.bind(storage);

      const spy = jest.spyOn(storage, "readPreviewSnapshot")
        .mockImplementationOnce(async (...args: any[]) => {
          const result = await original(...args);

          await db.query(
            'UPDATE files SET "storagePath"=$1 WHERE id=10',
            [replacement],
          );

          return result;
        });

      try {
        await expect(sources.capture(1, 10))
          .rejects.toMatchObject({ status: 404 });

        const [row] = await db.query(
          'SELECT "contentSha256" FROM files WHERE id=10',
        );

        expect(row.contentSha256).toBeNull();

        const current = await sources.capture(1, 10);

        expect(current.data.toString()).toBe("second");
        expect(current.sha256).toBe(
          createHash("sha256").update("second").digest("hex"),
        );
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "внешняя подмена после физической проверки не меняет SHA; registered=%s",
    async registered => {
      const expected = createHash("sha256")
        .update("legacy").digest("hex");

      if (registered) await sources.capture(1, 10);

      const original = storage.readPreviewSnapshot.bind(storage);

      const spy = jest.spyOn(storage, "readPreviewSnapshot")
        .mockImplementationOnce(async (...args: any[]) => {
          const result = await original(...args);

          // Внешний писатель не участвует в SQL-протоколе.
          fs.writeFileSync(filePath, "forged");

          return result;
        });

      try {
        const captured = await sources.capture(1, 10);

        expect(captured.data.toString()).toBe("legacy");
        expect(captured.sha256).toBe(expected);

        const [row] = await db.query(
          'SELECT "contentSha256" FROM files WHERE id=10',
        );

        expect(row.contentSha256).toBe(expected);

        await expect(sources.capture(1, 10))
          .rejects.toMatchObject({ status: 400 });

        const [after] = await db.query(
          'SELECT "contentSha256" FROM files WHERE id=10',
        );

        expect(after.contentSha256).toBe(expected);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("отказывает смене поколения после capture перед admission", async () => {
    const before = await sources.capture(1, 10);

    const replacement = path.join(root, "replacement");
    fs.writeFileSync(replacement, "second");

    const original = sources.capture.bind(sources);

    const spy = jest.spyOn(sources, "capture")
      .mockImplementationOnce(async (...args) => {
        const result = await original(...args);

        await db.query(
          'UPDATE files SET "storagePath"=$1 WHERE id=10',
          [replacement],
        );

        return result;
      });

    try {
      await expect(sources.recheck(before, undefined, "1"))
        .rejects.toMatchObject({ status: 404 });

      const current = await sources.capture(1, 10);

      expect(current.generation).not.toBe(before.generation);
      expect(current.data.toString()).toBe("second");
    } finally {
      spy.mockRestore();
    }
  });

  it("фиксирует границу внешней подмены перед окончательным admission", async () => {
    const before = await sources.capture(1, 10);

    const original = sources.capture.bind(sources);

    const spy = jest.spyOn(sources, "capture")
      .mockImplementationOnce(async (...args) => {
        const result = await original(...args);

        // После последней физической проверки:
        // внешний писатель не изменяет DB generation.
        fs.writeFileSync(filePath, "forged");

        return result;
      });

    try {
      // Допускается только уже прочитанный исходный снимок.
      // Это НЕ гарантия актуальности pathname в момент COMMIT.
      await expect(sources.recheck(before, undefined, "1"))
        .resolves.toBeUndefined();

      expect(before.data.toString()).toBe("legacy");

      // Следующее обращение обнаруживает нарушение SHA.
      await expect(sources.recheck(before, undefined, "1"))
        .rejects.toMatchObject({ status: 400 });

      const [row] = await db.query(
        'SELECT "contentSha256" FROM files WHERE id=10',
      );

      expect(row.contentSha256).toBe(before.sha256);
    } finally {
      spy.mockRestore();
    }
  });

  // P-M02: управляемая задержка I/O.
  function holdSourceRead() {
    const reader = io;
    const original = reader.readChunk.bind(reader);

    let release!: () => void;
    let notify!: () => void;
    let descriptor = -1;

    const hold = new Promise<void>(resolve => {
      release = resolve;
    });

    const entered = new Promise<void>(resolve => {
      notify = resolve;
    });

    const spy = jest.spyOn(reader, "readChunk")
      .mockImplementationOnce(async (fd, data, offset) => {
        descriptor = fd;
        notify();
        await hold;
        return original(fd, data, offset);
      });

    return {
      release,
      entered,
      spy,
      descriptor: () => descriptor,
    };
  }

  it.each([
    'UPDATE files SET "isDeleted"=true WHERE id=10',
    'UPDATE users SET "isActive"=false WHERE id=1',
    'UPDATE files SET "mimeType"=\'image/jpeg\' WHERE id=10',
  ])(
    "не удерживает SQL-блокировки при чтении: %s",
    async mutation => {
      const delayed = holdSourceRead();

      const pending = sources.capture(1, 10);

      const observed = pending.then(
        result => ({ result }),
        error => ({ error }),
      );

      try {
        await delayed.entered;

        // Изменение должно завершиться до освобождения I/O.
        await db.manager.transaction(async manager => {
          await manager.query("SET LOCAL lock_timeout='500ms'");
          await manager.query("SET LOCAL statement_timeout='1000ms'");
          await manager.query(mutation);
        });

        expect(delayed.spy).toHaveBeenCalledTimes(1);

        delayed.release();

        expect(await observed).toMatchObject({
          error: { status: 404 },
        });

        const [row] = await db.query(
          'SELECT "contentGeneration" FROM files WHERE id=10',
        );

        expect(row.contentGeneration).toBeNull();
      } finally {
        delayed.release();
        await Promise.allSettled([pending]);
        delayed.spy.mockRestore();
      }
    },
    15000,
  );

  it("отмена не освобождает активный I/O-слот и FD преждевременно", async () => {
    await db.query(
      'INSERT INTO files(id,"userId","storagePath",size) VALUES(11,1,$1,6)',
      [filePath],
    );

    const delayed = holdSourceRead();
    const controller = new AbortController();

    const pending = sources.capture(
      1, 10, controller.signal,
    );

    const observed = pending.then(
      result => ({ result }),
      error => ({ error }),
    );

    let next: Promise<unknown> | undefined;

    try {
      await delayed.entered;

      controller.abort();

      expect(await observed).toMatchObject({
        error: { status: 503 },
      });

      // Дескриптор остаётся открытым, пока чтение не завершилось.
      expect(fs.fstatSync(delayed.descriptor()).isFile()).toBe(true);

      next = sources.capture(1, 11);
      void next.catch(() => {});

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(delayed.spy).toHaveBeenCalledTimes(1);

      // Даже при задержанном чтении обе SQL-блокировки свободны.
      await db.manager.transaction(async manager => {
        await manager.query("SET LOCAL lock_timeout='500ms'");
        await manager.query("SET LOCAL statement_timeout='1000ms'");
        await manager.query(
          'SELECT id FROM users WHERE id=1 FOR UPDATE',
        );
        await manager.query(
          'SELECT id FROM files WHERE id=10 FOR UPDATE',
        );
      });

      delayed.release();

      await expect(next).resolves.toMatchObject({
        fileId: 11,
      });

      const rows = await db.query(
        'SELECT id,"contentGeneration" FROM files ORDER BY id',
      );

      expect(rows[0].contentGeneration).toBeNull();
      expect(rows[1].contentGeneration).not.toBeNull();
    } finally {
      controller.abort();
      delayed.release();

      await Promise.allSettled(
        [pending, ...(next ? [next] : [])],
      );

      delayed.spy.mockRestore();
    }
  }, 15000);


  it("deadline не освобождает зависшее чтение до фактического завершения", async () => {
    await db.query(
      'INSERT INTO files(id,"userId","storagePath",size) VALUES(11,1,$1,6)',
      [filePath],
    );

    const delayed = holdSourceRead();
    const started = Date.now();

    // Намеренно без внешнего AbortController.
    const pending = sources.capture(1, 10);

    const observed = pending.then(
      result => ({ result }),
      error => ({ error }),
    );

    let next: Promise<unknown> | undefined;

    try {
      await delayed.entered;

      expect(await observed).toMatchObject({
        error: { status: 503 },
      });

      expect(Date.now() - started).toBeGreaterThanOrEqual(9500);

      // Deadline завершает ожидание клиента, а не физический I/O.
      expect(fs.fstatSync(delayed.descriptor()).isFile()).toBe(true);

      next = sources.capture(1, 11);
      void next.catch(() => {});

      await new Promise(resolve => setTimeout(resolve, 50));

      expect(delayed.spy).toHaveBeenCalledTimes(1);

      // PostgreSQL остаётся доступен, несмотря на истекший deadline.
      await db.manager.transaction(async manager => {
        await manager.query("SET LOCAL lock_timeout='500ms'");
        await manager.query("SET LOCAL statement_timeout='1000ms'");

        await manager.query(
          'SELECT id FROM users WHERE id=1 FOR UPDATE',
        );

        await manager.query(
          'SELECT id FROM files WHERE id=10 FOR UPDATE',
        );
      });

      delayed.release();

      await expect(next).resolves.toMatchObject({
        fileId: 11,
      });

      const rows = await db.query(
        'SELECT id,"contentGeneration" FROM files ORDER BY id',
      );

      expect(rows[0].contentGeneration).toBeNull();
      expect(rows[1].contentGeneration).not.toBeNull();
    } finally {
      delayed.release();

      await Promise.allSettled(
        [pending, ...(next ? [next] : [])],
      );

      delayed.spy.mockRestore();
    }
  }, 20000);

});
