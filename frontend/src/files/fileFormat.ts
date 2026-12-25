// Appearance only. Never use a filename guess to authorize preview, decoding or
// content access: those paths retain their existing MIME and server-side checks.
export type FileFormat = 'folder' | 'document' | 'pdf' | 'spreadsheet' | 'presentation' |
  'archive' | 'audio' | 'video' | 'image' | 'code' | 'cad' | 'file'

const extensions = new Map<string, FileFormat>()
const formats: Partial<Record<FileFormat, string>> = {
  document: 'doc docx docm dot dotx odt ott rtf txt text md markdown log pages wpd epub',
  pdf: 'pdf',
  spreadsheet: 'xls xlsx xlsm xlsb xlt xltx ods ots csv tsv numbers',
  presentation: 'ppt pptx pptm pps ppsx pot potx odp otp key',
  archive: 'zip rar 7z tar gz tgz bz2 tbz tbz2 xz txz zst lz lzma cab arj iso dmg',
  audio: 'mp3 wav wave flac aac m4a m4b ogg oga opus ape wma aiff aif alac ac3 mid midi',
  video: 'mp4 m4v mov webm mkv avi mpg mpeg m2v m2ts wmv flv 3gp 3g2 ogv vob',
  image: 'jpg jpeg jpe jfif png gif webp avif heic heif tiff tif bmp ico svg psd psb ai eps dng raw cr2 cr3 nef arw raf orf rw2',
  code: 'js jsx mjs cjs ts tsx cts mts py pyw rb php pl sh bash zsh fish ps1 bat cmd c h cpp cxx cc hpp cs java kt kts swift go rs lua r sql html htm css scss sass less xml json jsonl yaml yml toml ini conf cfg env vue svelte ipynb asm',
  cad: 'dwg dxf dgn vwx mcd ifc rvt rfa skp step stp iges igs stl obj glb gltf fbx blend 3ds max usd usdz usda usdc sldprt sldasm slddrw fcstd',
}
for (const [format, values] of Object.entries(formats)) {
  for (const extension of values.split(' ')) extensions.set(extension, format as FileFormat)
}
const codeBasenames = new Set(['.gitignore', '.gitattributes', '.gitmodules', '.env', '.npmrc', '.editorconfig', '.bashrc', '.zshrc', 'dockerfile', 'makefile', 'cmakelists.txt'])
const documentBasenames = new Set(['readme', 'license', 'licence', 'changelog', 'authors'])

const exactMimes = new Map<string, FileFormat>([
  ['application/pdf', 'pdf'],
  ['application/msword', 'document'],
  ['application/rtf', 'document'],
  ['application/epub+zip', 'document'],
  ['application/vnd.ms-excel', 'spreadsheet'],
  ['application/vnd.ms-powerpoint', 'presentation'],
  ['text/csv', 'spreadsheet'],
  ['text/tab-separated-values', 'spreadsheet'],
  ['application/zip', 'archive'],
  ['application/gzip', 'archive'],
  ['application/x-gzip', 'archive'],
  ['application/x-tar', 'archive'],
  ['application/x-7z-compressed', 'archive'],
  ['application/x-rar-compressed', 'archive'],
  ['application/vnd.rar', 'archive'],
  ['application/x-bzip2', 'archive'],
  ['application/x-xz', 'archive'],
  ['application/zstd', 'archive'],
  ['application/json', 'code'],
  ['application/xml', 'code'],
  ['application/javascript', 'code'],
  ['application/x-javascript', 'code'],
  ['application/x-sh', 'code'],
  ['application/sql', 'code'],
  ['application/yaml', 'code'],
  ['text/html', 'code'],
  ['text/css', 'code'],
  ['text/xml', 'code'],
  ['text/javascript', 'code'],
  ['text/x-python', 'code'],
  ['application/acad', 'cad'],
  ['application/dwg', 'cad'],
  ['application/dxf', 'cad'],
  ['application/x-dwg', 'cad'],
  ['application/x-dxf', 'cad'],
  ['image/vnd.dwg', 'cad'],
  ['image/vnd.dxf', 'cad'],
])

export function classifyFileFormat(name = '', mimeType?: string | null, isFolder = false): FileFormat {
  if (isFolder) return 'folder'
  const lower = name.toLowerCase()
  const mime = mimeType?.split(';', 1)[0].trim().toLowerCase() ?? ''
  if (codeBasenames.has(lower)) return 'code'
  if (documentBasenames.has(lower)) return 'document'
  const dot = lower.lastIndexOf('.')
  const extension = dot > 0 ? lower.slice(dot + 1) : ''
  // Some extensions are genuinely ambiguous (TypeScript vs transport stream,
  // Ogg audio vs video). Prefer the recorded media MIME for those only.
  if (['ts', 'mts', 'ogg'].includes(extension) && (mime.startsWith('video/') || mime.startsWith('audio/'))) {
    return mime.startsWith('video/') ? 'video' : 'audio'
  }
  const byExtension = extensions.get(extension)
  if (byExtension) return byExtension
  const exact = exactMimes.get(mime)
  if (exact) return exact
  if (mime.startsWith('application/vnd.openxmlformats-officedocument.wordprocessingml.') ||
      mime.startsWith('application/vnd.oasis.opendocument.text') || mime.startsWith('application/vnd.ms-word.')) return 'document'
  if (mime.startsWith('application/vnd.openxmlformats-officedocument.spreadsheetml.') ||
      mime.startsWith('application/vnd.oasis.opendocument.spreadsheet') || mime.startsWith('application/vnd.ms-excel.')) return 'spreadsheet'
  if (mime.startsWith('application/vnd.openxmlformats-officedocument.presentationml.') ||
      mime.startsWith('application/vnd.oasis.opendocument.presentation') || mime.startsWith('application/vnd.ms-powerpoint.')) return 'presentation'
  if (mime.startsWith('image/')) return 'image'
  if (mime.startsWith('audio/')) return 'audio'
  if (mime.startsWith('video/')) return 'video'
  if (mime.startsWith('model/')) return 'cad'
  if (mime.startsWith('text/')) return 'document'
  return 'file'
}
