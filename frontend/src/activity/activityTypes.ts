export const activityLabels = {
  upload:'Загружен',
  'public-upload':'Получен по ссылке',
  move:'Перемещён',
  'share-create':'Создана ссылка',
  'share-revoke':'Доступ по ссылке закрыт',
  replace:'Заменена версия',
  restore:'Восстановлена версия',
} as const
export type ActivityKind = keyof typeof activityLabels
export type ActivityItem = {
  id:string
  kind?:ActivityKind
  fileId:number
  folderId:number|null
  parentId:number|null
  isFolder:boolean
  name:string
  size:string
  mimeType:string|null
  updatedAt:string
  occurredAt:string
}
export type ActivityResult = {items:ActivityItem[];hasMore:boolean}
export type ActivityCount={day:string;kind:ActivityKind;count:number}
