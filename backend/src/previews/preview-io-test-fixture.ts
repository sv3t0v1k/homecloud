import * as fs from "node:fs";
import {
  PreviewIoFile,
  PreviewIoSnapshot,
  previewIoInput,
  previewIoSnapshot,
} from "../storage/preview-io-result";
import type { PreviewIoInput } from "../storage/preview-io-contract";
import { ReadRefusal, readPreviewIo } from "./preview-io-read";

/**
 * Только тестовый адаптер.
 * Не заменяет native worker/openat2 qualification.
 * Не импортируется production pipeline.
 */
export class PreviewIoTestFixture {
  constructor(private readonly storage: {
    resolveFilePath(file: PreviewIoFile): string;
    openReadOnlyFileSecure(absolute: string): number;
  }) {}

  readChunk(
    fd: number,
    data: Uint8Array,
    offset: number,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      fs.read(
        fd,
        data,
        offset,
        Math.min(256 * 1024, data.length - offset),
        offset,
        (error, count) => {
          if (error) reject(error);
          else resolve(count);
        },
      );
    });
  }

  async readPreviewSnapshot(
    file: PreviewIoFile,
    mode: PreviewIoInput["mode"],
    signal?: AbortSignal,
  ): Promise<PreviewIoSnapshot> {
    const result = await readPreviewIo(
      previewIoInput(file, mode),
      {
        open: () => this.storage.openReadOnlyFileSecure(
          this.storage.resolveFilePath(file),
        ),

        close: fd => fs.closeSync(fd),

        assertActive() {
          if (signal?.aborted) throw new ReadRefusal(503);
        },

        readChunk: (fd, data, offset) =>
          this.readChunk(fd, data, offset),

        wait: delay => new Promise<void>(
          resolve => setTimeout(resolve, delay),
        ),
      },
    );

    return previewIoSnapshot(result);
  }
}
