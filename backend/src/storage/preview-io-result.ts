import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { FilePlacement } from "./storage-placement";
import type {
  PreviewIoInput,
  PreviewIoResult,
} from "./preview-io-contract";

export type PreviewIoFile = FilePlacement & {
  size: unknown;
};

export type PreviewIoSnapshot = {
  data: Buffer;
  binding: string;
  sha256: string;
  truncated: boolean;
};

export function previewIoInput(
  file: PreviewIoFile,
  mode: PreviewIoInput["mode"],
): PreviewIoInput {
  return {
    placement: {
      storageLocationId: file.storageLocationId,
      relativeObjectKey: file.relativeObjectKey,
      storagePath: file.storagePath,
    },
    size: String(file.size),
    mode,
  };
}

export function previewIoSnapshot(
  result: PreviewIoResult,
): PreviewIoSnapshot {
  if (!result.ok) {
    if (result.status === 400) {
      throw new BadRequestException("Preview changed or exceeds limits");
    }

    if (result.status === 404) {
      throw new NotFoundException("File not found");
    }

    throw new ServiceUnavailableException("Preview unavailable");
  }

  return {
    data: Buffer.from(result.data),
    binding: result.binding,
    sha256: result.sha256,
    truncated: result.truncated,
  };
}
