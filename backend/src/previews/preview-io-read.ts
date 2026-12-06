import * as fs from "node:fs";
import { createHash } from "node:crypto";
import type {
  PreviewIoInput,
  PreviewIoResult,
} from "../storage/preview-io-contract";
import { INPUT_LIMIT } from "./isolated-preview/contract";

export type PreviewIoOperations = {
  open(input: PreviewIoInput): number;
  close(fd: number): void;
  assertActive(): void;
  readChunk(
    fd: number, data: Uint8Array, offset: number,
  ): number | Promise<number>;
  wait(delay: number): void | Promise<void>;
};

export class ReadRefusal extends Error {
  constructor(readonly status: 400 | 404 | 503) {
    super("Preview unavailable");
  }
}

function identify(
  stat: fs.BigIntStats,
  input: PreviewIoInput,
): string {
  return JSON.stringify([
    String(stat.dev),
    String(stat.ino),
    String(stat.size),
    String(stat.mtimeNs),
    String(stat.ctimeNs),
    String(stat.nlink),
    input.placement.storageLocationId ?? null,
    input.placement.relativeObjectKey ?? input.placement.storagePath,
  ]);
}

export async function readPreviewIo(
  input: PreviewIoInput,
  operations: PreviewIoOperations,
): Promise<PreviewIoResult> {
  const open = (input: PreviewIoInput): number => {
    try {
      return operations.open(input);
    } catch {
      throw new ReadRefusal(404);
    }
  };

  try {
    operations.assertActive();

    if (
      !["media", "text"].includes(input.mode) ||
      typeof input.size !== "string" ||
      !/^(0|[1-9][0-9]{0,18})$/.test(input.size)
    ) {
      throw new ReadRefusal(400);
    }

    const fd = open(input);

    try {
      operations.assertActive();

      const before = fs.fstatSync(fd, { bigint: true });

      if (
        !before.isFile() ||
        before.nlink !== 1n ||
        before.size < 0n ||
        String(before.size) !== input.size ||
        (input.mode === "media" &&
          (before.size === 0n || before.size > BigInt(INPUT_LIMIT)))
      ) {
        throw new ReadRefusal(400);
      }

      const length = Number(
        before.size > BigInt(INPUT_LIMIT)
          ? BigInt(INPUT_LIMIT)
          : before.size,
      );

      const data = new Uint8Array(length);
      let offset = 0;
      const started = Date.now();

      while (offset < data.length) {
        operations.assertActive();

        const count = await operations.readChunk(fd, data, offset);

        operations.assertActive();

        if (count <= 0) throw new ReadRefusal(400);

        offset += count;

        const delay = Math.ceil(
          offset * 1000 / (16 * 1024 * 1024),
        ) - (Date.now() - started);

        if (delay > 0) {
          await operations.wait(delay);
        }
      }

      operations.assertActive();

      const binding = identify(before, input);

      if (identify(fs.fstatSync(fd, { bigint: true }), input) !== binding) {
        throw new ReadRefusal(400);
      }

      operations.assertActive();

      const current = open(input);

      try {
        if (identify(fs.fstatSync(current, { bigint: true }), input) !== binding) {
          throw new ReadRefusal(400);
        }
      } finally {
        operations.close(current);
      }

      operations.assertActive();

      const sha256 = createHash("sha256")
        .update(data)
        .digest("hex");

      return {
        ok: true,
        data,
        binding,
        sha256,
        truncated: before.size > BigInt(length),
      };
    } finally {
      // The slot cannot complete before the descriptor closes.
      operations.close(fd);
    }
  } catch (error) {
    return {
      ok: false,
      status: error instanceof ReadRefusal ? error.status : 503,
    };
  }
}
