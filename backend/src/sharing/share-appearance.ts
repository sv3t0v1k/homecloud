import { BadRequestException, ServiceUnavailableException } from "@nestjs/common";
import { EntityManager } from "typeorm";
import { renderIsolatedPreview } from "../previews/isolated-preview/client";
import { assertPreviewPng, OUTPUT_LIMIT } from "../previews/isolated-preview/contract";

export const SHARE_COVER_MAX_INPUT_LENGTH = 90000;
export const SHARE_COVER_MAX_BYTES = OUTPUT_LIMIT;
export const SHARE_COVER_PRESETS = ["bay", "night-city", "graphite"] as const;
export type ShareCoverPreset = typeof SHARE_COVER_PRESETS[number];
export type SharePresentation = { systemCover: ShareCoverPreset; coverImage?: string };

function isPreset(raw: unknown): raw is ShareCoverPreset {
  return SHARE_COVER_PRESETS.some((preset) => preset === raw);
}

/** Only an authenticated creation request reaches here, never a public landing. */
export async function normalizeShareCover(input: string): Promise<Buffer> {
  const prefix = "data:image/jpeg;base64,";
  const bad = () => new BadRequestException({ code: "INVALID_SHARE_COVER", message: "Invalid share cover image" });
  if (typeof input !== "string" || input.length > SHARE_COVER_MAX_INPUT_LENGTH || !input.startsWith(prefix))
    throw bad();
  const base64 = input.slice(prefix.length);
  const bytes = Buffer.from(base64, "base64");
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff ||
      bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9 ||
      bytes.toString("base64") !== base64) throw bad();
  try {
    // All untrusted codec work uses the existing sandbox RPC. The API only
    // verifies the returned PNG container; it never decodes input locally.
    const normalized = await renderIsolatedPreview(bytes);
    assertPreviewPng(normalized);
    return normalized;
  } catch {
    // Never log source bytes, EXIF, or codec diagnostics.
    throw new ServiceUnavailableException({ code: "SHARE_COVER_UNAVAILABLE", message: "Share cover could not be processed" });
  }
}

export async function readSharePresentation(manager: EntityManager, shareId: number): Promise<SharePresentation> {
  const [row] = await manager.query(
    'SELECT (SELECT preset FROM public_share_appearance WHERE id = 0) AS preset, ' +
    '(SELECT cover FROM public_share_appearance WHERE "shareId" = $1) AS cover',
    [shareId],
  ) as Array<{ preset: string | null; cover: Buffer | null }>;
  const systemCover = isPreset(row?.preset) ? row.preset : "bay";
  return {
    systemCover,
    ...(Buffer.isBuffer(row?.cover) && row.cover.length > 0 && row.cover.length <= SHARE_COVER_MAX_BYTES
      ? { coverImage: "data:image/png;base64," + row.cover.toString("base64") } : {}),
  };
}

export async function readShareDefault(manager: EntityManager): Promise<{ defaultCover: ShareCoverPreset }> {
  const [row] = await manager.query("SELECT preset FROM public_share_appearance WHERE id = 0") as Array<{ preset: string }>;
  return { defaultCover: isPreset(row?.preset) ? row.preset : "bay" };
}

export async function setShareDefault(manager: EntityManager, preset: unknown): Promise<{ defaultCover: ShareCoverPreset }> {
  if (!isPreset(preset)) throw new BadRequestException("Unknown share cover preset");
  await manager.query(
    "INSERT INTO public_share_appearance (id, preset) VALUES (0, $1) " +
    "ON CONFLICT (id) DO UPDATE SET preset = EXCLUDED.preset", [preset],
  );
  return { defaultCover: preset };
}

export async function saveShareCover(manager: EntityManager, shareId: number, cover: Buffer): Promise<void> {
  await manager.query(
    'INSERT INTO public_share_appearance (id, "shareId", cover) VALUES ($1, $1, $2)',
    [shareId, cover],
  );
}
