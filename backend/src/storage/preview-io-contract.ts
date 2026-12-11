import type { FilePlacement } from "./storage-placement";

export type PreviewIoAuthority = {
  root: string;
  production: boolean;
  fingerprint: string;
  descriptor: number;
  identity: { dev: number; ino: number };
};

export type PreviewIoInput = {
  placement: FilePlacement;
  size: string;
  mode: "media" | "text";
};

export type ViewerProbeInput = {
  mode: "viewer";
  placement: FilePlacement;
  generation: string | null;
};

export type ViewerProbe = { identity: string; mimeType: string; size: number };
export type ViewerProbeResult =
  | ({ ok: true } & ViewerProbe)
  | { ok: false; status: 404 | 413 | 415 | 503 };

export type PreviewIoResult =
  | {
      ok: true;
      data: Uint8Array;
      binding: string;
      sha256: string;
      truncated: boolean;
    }
  | {
      ok: false;
      status: 400 | 404 | 503;
    };
