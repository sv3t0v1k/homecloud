import type { SVGProps } from 'react'
import {
  Search,
  Eye,
  ArrowLeft,
  Lock,
  Key,
  Cloud,
  Home,
  Menu,
  Trash2,
  User,
  LogOut,
  Folder,
  Server,
  File,
  Image,
  FileText,
  FileType,
  FileSpreadsheet,
  Presentation,
  FileArchive,
  FileMusic,
  FileVideoCamera,
  FileCode,
  FileBox,
  MoreHorizontal,
  Upload,
  Download,
  Plus,
  X,
  ChevronRight,
  ChevronLeft,
  Check,
  CheckCheck,
  Link,
  Copy,
  Edit2,
  Move,
  Grid,
  List,
  AlertTriangle,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  Undo2,
  ZoomIn,
  ZoomOut,
  QrCode,
  Keyboard,
  RotateCw,
  Star,
  Clock,
  Maximize,
  Minimize,
  MoveHorizontal,
  Rows2,
  Square,
  Ratio,
  CornerDownLeft,
} from 'lucide-react'

type IconName =
  | 'search'
  | 'preview'
  | 'arrow-left'
  | 'lock'
  | 'key'
  | 'cloud'
  | 'home'
  | 'menu'
  | 'trash'
  | 'user'
  | 'logout'
  | 'folder'
  | 'server'
  | 'file'
  | 'image'
  | 'text'
  | 'file-pdf'
  | 'file-spreadsheet'
  | 'file-presentation'
  | 'file-archive'
  | 'file-audio'
  | 'file-video'
  | 'file-code'
  | 'file-cad'
  | 'more'
  | 'upload'
  | 'download'
  | 'plus'
  | 'close'
  | 'chevron'
  | 'chevron-left'
  | 'check'
  | 'check-check'
  | 'link'
  | 'copy'
  | 'edit'
  | 'move'
  | 'grid'
  | 'list'
  | 'warning'
  | 'sort'
  | 'sort-asc'
  | 'sort-desc'
  | 'undo'
  | 'zoom-in'
  | 'zoom-out'
  | 'qr'
  | 'keyboard'
  | 'refresh'
  | 'star'
  | 'clock'
  | 'fullscreen'
  | 'fullscreen-exit'
  | 'fit-width'
  | 'pages-continuous'
  | 'page-single'
  | 'actual-size'
  | 'enter'

const iconMap: Record<IconName, React.ComponentType<SVGProps<SVGSVGElement>>> = {
  star: Star,
  clock: Clock,
  fullscreen: Maximize,
  'fullscreen-exit': Minimize,
  'fit-width': MoveHorizontal,
  'pages-continuous': Rows2,
  'page-single': Square,
  'actual-size': Ratio,
  enter: CornerDownLeft,
  search: Search,
  preview: Eye,
  'arrow-left': ArrowLeft,
  lock: Lock,
  key: Key,
  cloud: Cloud,
  home: Home,
  menu: Menu,
  trash: Trash2,
  user: User,
  logout: LogOut,
  folder: Folder,
  server: Server,
  file: File,
  image: Image,
  text: FileText,
  'file-pdf': FileType,
  'file-spreadsheet': FileSpreadsheet,
  'file-presentation': Presentation,
  'file-archive': FileArchive,
  'file-audio': FileMusic,
  'file-video': FileVideoCamera,
  'file-code': FileCode,
  'file-cad': FileBox,
  more: MoreHorizontal,
  upload: Upload,
  download: Download,
  plus: Plus,
  close: X,
  chevron: ChevronRight,
  'chevron-left': ChevronLeft,
  check: Check,
  "check-check": CheckCheck,
  link: Link,
  copy: Copy,
  edit: Edit2,
  move: Move,
  grid: Grid,
  list: List,
  warning: AlertTriangle,
  sort: ArrowUpDown,
  'sort-asc': ArrowUp,
  'sort-desc': ArrowDown,
  undo: Undo2,
  'zoom-in': ZoomIn,
  'zoom-out': ZoomOut,
  qr: QrCode,
  keyboard: Keyboard,
  refresh: RotateCw,
}

export function Icon({ name, ...props }: { name: IconName } & SVGProps<SVGSVGElement>) {
  const Component = iconMap[name]
  return <Component aria-hidden="true" strokeWidth={1.7} width={20} height={20} {...props} />
}