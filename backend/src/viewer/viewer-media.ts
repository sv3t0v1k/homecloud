import {
  NotFoundException,
  UnsupportedMediaTypeException,
} from "@nestjs/common";
import { readSync } from "node:fs";

import { fileTypeFromBuffer } from "../uploads/file-type.loader";
import {
  inspectViewerContent,
  viewerFingerprint,
} from "./viewer-content";

export const MAX_MEDIA_PROBE_BYTES = 4100;

type MediaFamily =
  | "mp4"
  | "webm"
  | "ogg"
  | "mpeg"
  | "wave"
  | "flac";

function mediaFamily(
  bytes: Buffer,
  size: number,
): MediaFamily | undefined {
  if (
    bytes.length >= 16 &&
    bytes.toString("latin1", 4, 8) === "ftyp"
  ) {
    const boxSize = bytes.readUInt32BE(0);

    if (
      boxSize >= 16 &&
      boxSize <= size &&
      boxSize <= bytes.length &&
      boxSize % 4 === 0
    ) {
      return "mp4";
    }

    return undefined;
  }

  if (
    bytes.length >= 8 &&
    bytes.readUInt32BE(0) === 0x1a45dfa3
  ) {
    return "webm";
  }

  if (
    bytes.length >= 27 &&
    bytes.toString("latin1", 0, 4) === "OggS" &&
    bytes[4] === 0
  ) {
    return "ogg";
  }

  if (
    bytes.length >= 12 &&
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WAVE" &&
    bytes.readUInt32LE(4) === size - 8
  ) {
    return "wave";
  }

  if (
    bytes.length >= 8 &&
    bytes.toString("latin1", 0, 4) === "fLaC"
  ) {
    return "flac";
  }

  if (
    bytes.length >= 10 &&
    bytes.toString("latin1", 0, 3) === "ID3" &&
    bytes[3] >= 2 &&
    bytes[3] <= 4 &&
    bytes.subarray(6, 10).every(byte => byte < 128)
  ) {
    return "mpeg";
  }

  if (
    bytes.length >= 4 &&
    bytes[0] === 0xff &&
    (bytes[1] & 0xe0) === 0xe0
  ) {
    return "mpeg";
  }

  return undefined;
}

function admittedMime(
  family: MediaFamily,
  mime: string,
): string | undefined {
  switch (family) {
    case "mp4":
      if (mime === "video/mp4") return mime;

      if (
        mime === "audio/mp4" ||
        mime === "audio/x-m4a"
      ) {
        return "audio/mp4";
      }

      return undefined;

    case "webm":
      if (
        mime === "video/webm" ||
        mime === "audio/webm"
      ) {
        return mime;
      }

      return undefined;

    case "ogg":
      if (
        mime === "audio/ogg" ||
        mime === "audio/opus" ||
        mime === "audio/ogg; codecs=opus"
      ) {
        return "audio/ogg";
      }

      if (mime === "video/ogg") return mime;

      return undefined;

    case "mpeg":
      return mime === "audio/mpeg"
        ? mime
        : undefined;

    case "wave":
      return [
        "audio/vnd.wave",
        "audio/wav",
        "audio/x-wav",
      ].includes(mime)
        ? "audio/wav"
        : undefined;

    case "flac":
      return mime === "audio/flac"
        ? mime
        : undefined;
  }
}

function readPrefix(fd: number, size: number): Buffer {
  const length = Math.min(size, MAX_MEDIA_PROBE_BYTES);
  const bytes = Buffer.alloc(length);

  let offset = 0;

  while (offset < length) {
    const count = readSync(
      fd,
      bytes,
      offset,
      length - offset,
      offset,
    );

    if (count === 0) {
      throw new NotFoundException(
        "Viewer content unavailable",
      );
    }

    offset += count;
  }

  return bytes;
}

/**
 * Preserve the existing strict image/PDF admission.
 *
 * Media recognition uses a bounded descriptor prefix,
 * a container-family gate and the existing file-type loader.
 * This is MIME classification, not codec or full-file validation.
 */
export async function inspectViewerOriginal(
  fd: number,
  generation: string | null,
) {
  try {
    return inspectViewerContent(fd, generation);
  } catch (originalError) {
    if (
      !(originalError instanceof UnsupportedMediaTypeException)
    ) {
      throw originalError;
    }

    const snapshot = viewerFingerprint(fd, generation);
    const prefix = readPrefix(fd, snapshot.size);

    const family = mediaFamily(prefix, snapshot.size);

    if (!family) throw originalError;

    let detected: Awaited<
      ReturnType<typeof fileTypeFromBuffer>
    >;

    try {
      detected = await fileTypeFromBuffer(prefix);
    } catch {
      throw originalError;
    }

    const mimeType = detected
      ? admittedMime(family, detected.mime)
      : undefined;

    if (!mimeType) throw originalError;

    if (
      viewerFingerprint(fd, generation).identity !==
      snapshot.identity
    ) {
      throw new NotFoundException(
        "Viewer content unavailable",
      );
    }

    return {
      ...snapshot,
      mimeType,
    };
  }
}
