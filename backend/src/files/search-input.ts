import { BadRequestException } from "@nestjs/common";

export function searchQuery(value: unknown, minimum = 2): string {
  if (typeof value !== "string") throw new BadRequestException("Invalid search query");
  const query = value.trim();
  if (query.length < minimum || query.length > 100 || [...query].some((char) => {
    const code = char.charCodeAt(0);
    return code < 32 || code === 127;
  })) {
    throw new BadRequestException("Invalid search query");
  }
  return query;
}

export function searchPageNumber(value: unknown, fallback: number, maximum: number, minimum = 0): number {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^(0|[1-9]\d*)$/.test(value)) {
    throw new BadRequestException("Invalid search pagination");
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > maximum || number < minimum) {
    throw new BadRequestException("Invalid search pagination");
  }
  return number;
}

export const SEARCH_TYPE_EXTENSIONS = {
  document: "doc docx docm dot dotx odt ott rtf txt text md markdown log pages wpd epub pdf xls xlsx xlsm xlsb xlt xltx ods ots csv tsv numbers ppt pptx pptm pps ppsx pot potx odp otp key",
  image: "jpg jpeg jpe jfif png gif webp avif heic heif tiff tif bmp ico svg psd psb ai eps dng raw cr2 cr3 nef arw raf orf rw2",
  video: "mp4 m4v mov webm mkv avi mpg mpeg m2v m2ts wmv flv 3gp 3g2 ogv vob",
  audio: "mp3 wav wave flac aac m4a m4b ogg oga opus ape wma aiff aif alac ac3 mid midi",
  archive: "zip rar 7z tar gz tgz bz2 tbz tbz2 xz txz zst lz lzma cab arj iso dmg",
  code: "js jsx mjs cjs ts tsx cts mts py pyw rb php pl sh bash zsh fish ps1 bat cmd c h cpp cxx cc hpp cs java kt kts swift go rs lua r sql html htm css scss sass less xml json jsonl yaml yml toml ini conf cfg env vue svelte ipynb asm",
  cad: "dwg dxf dgn vwx mcd ifc rvt rfa skp step stp iges igs stl obj glb gltf fbx blend 3ds max usd usdz usda usdc sldprt sldasm slddrw fcstd",
} as const;
export type SearchType = keyof typeof SEARCH_TYPE_EXTENSIONS | "folder";
export interface SearchFilters {
  type?: SearchType;
  ext?: string;
  minBytes?: string;
  maxBytes?: string;
  modifiedFrom?: string;
  modifiedBefore?: string;
}
const filterKeys = ["type", "ext", "minBytes", "maxBytes", "modifiedFrom", "modifiedBefore"] as const;
const invalidFilters = () => new BadRequestException("Invalid search filters");

function byteBound(value: unknown): string {
  if (typeof value !== "string" || !/^(0|[1-9]\d{0,18})$/.test(value) || BigInt(value) > 9223372036854775807n) throw invalidFilters();
  return value;
}
function dateBound(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      value.startsWith("0000") || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw invalidFilters();
  return value;
}

export function searchFilters(raw: Record<string, unknown>): SearchFilters {
  const filters: SearchFilters = {};
  if (Object.keys(raw).some(key => !filterKeys.includes(key as typeof filterKeys[number]))) throw invalidFilters();
  for (const key of filterKeys) {
    const value = raw[key];
    if (value === undefined) continue;
    if (key === "type") {
      if (typeof value !== "string" || (value !== "folder" && !Object.prototype.hasOwnProperty.call(SEARCH_TYPE_EXTENSIONS, value))) throw invalidFilters();
      filters.type = value as SearchType;
    } else if (key === "ext") {
      if (typeof value !== "string" || !/^[a-z0-9]{1,16}$/.test(value)) throw invalidFilters();
      filters.ext = value;
    } else if (key === "minBytes" || key === "maxBytes") filters[key] = byteBound(value);
    else filters[key] = dateBound(value);
  }
  if ((filters.minBytes !== undefined && filters.maxBytes !== undefined && BigInt(filters.minBytes) > BigInt(filters.maxBytes)) ||
      (filters.modifiedFrom !== undefined && filters.modifiedBefore !== undefined && filters.modifiedFrom >= filters.modifiedBefore) ||
      (filters.type === "folder" && (filters.ext !== undefined || filters.minBytes !== undefined || filters.maxBytes !== undefined))) throw invalidFilters();
  return filters;
}

export function globalSearchInput(raw: Record<string, unknown>) {
  const { q, limit, offset, ...filterValues } = raw;
  const filters = searchFilters(filterValues);
  const query = q === undefined && Object.keys(filters).length > 0 ? null : searchQuery(q);
  return { query, filters, limit: searchPageNumber(limit, 20, 50, 1), offset: searchPageNumber(offset, 0, 10000) };
}
