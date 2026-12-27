import { apiRequest } from '../api/client'
export type Usage={count:string;bytes:string}
export type Category='images'|'video'|'audio'|'documents'|'archives'|'other'
export type LocationState='active'|'trash'|'unclassified'
export type Aggregate={sampledAt:string;active:Usage;trash:Usage;unclassified:Usage;categories:({category:Category}&Usage)[];history:Usage|null}
export type PersonalSummary=Aggregate&{quota:{limit:string;used:string;reserved:string;available:string};verified:Usage;unknown:Usage;duplicateExtraBytes:string}
export type AdminSummary=Aggregate&{locations:({locationId:string;label:string;state:LocationState}&Usage)[];moreLocations:boolean}
export type FileRow={id:number;name:string;parentId:number|null;parentName:string|null;size:string;mimeType:string|null;updatedAt:string}
export type DuplicateRow={representativeId:number;size:string;count:string;extraBytes:string}
export type Cursor={afterId:number;afterSize?:string;afterExtra?:string}
export type Page<T>={items:T[];next:Cursor|null}
export const labels:Record<Category,string>={images:'Изображения',video:'Видео',audio:'Аудио',documents:'Документы',archives:'Архивы',other:'Прочее'}
const states=['active','trash','unclassified']
const decimal=(v:unknown):v is string=>typeof v==='string'&&/^(0|[1-9][0-9]{0,39})$/.test(v)&&BigInt(v).toString()===v
const positiveId=(v:unknown):v is number=>typeof v==='number'&&Number.isInteger(v)&&v>0&&v<=2147483647
const date=(v:unknown):v is string=>typeof v==='string'&&v.length<=32&&Number.isFinite(Date.parse(v))
const validUsage=(v:Usage|null|undefined):boolean=>!!v&&decimal(v.count)&&decimal(v.bytes)
function invalid():never{throw new Error('Invalid storage analysis')}
const validAggregate=(v:Aggregate)=>!!v&&date(v.sampledAt)&&validUsage(v.active)&&validUsage(v.trash)&&validUsage(v.unclassified)&&
  (v.history===null||validUsage(v.history))&&Array.isArray(v.categories)&&v.categories.length<=6&&v.categories.every(c=>validUsage(c)&&Object.prototype.hasOwnProperty.call(labels,c.category))
export function decodePersonal(value:unknown):PersonalSummary{
  const v=value as PersonalSummary
  if(!validAggregate(v)||!v.quota||![v.quota.limit,v.quota.used,v.quota.reserved,v.quota.available,v.duplicateExtraBytes].every(decimal)||!validUsage(v.verified)||!validUsage(v.unknown))invalid()
  return v
}
export function decodeAdmin(value:unknown):AdminSummary{
  const v=value as AdminSummary
  if(!validAggregate(v)||typeof v.moreLocations!=='boolean'||!Array.isArray(v.locations)||v.locations.length>150||!v.locations.every(l=>validUsage(l)&&typeof l.label==='string'&&l.label.length<=255&&typeof l.locationId==='string'&&l.locationId.length<=36&&states.includes(l.state)))invalid()
  return v
}
function validFile(v:FileRow){return !!v&&positiveId(v.id)&&typeof v.name==='string'&&v.name.length<=255&&(v.parentId===null||positiveId(v.parentId))&&(v.parentName===null||(typeof v.parentName==='string'&&v.parentName.length<=255))&&decimal(v.size)&&date(v.updatedAt)&&(v.mimeType===null||typeof v.mimeType==='string')}
function validDuplicate(v:DuplicateRow){return !!v&&positiveId(v.representativeId)&&decimal(v.size)&&decimal(v.count)&&BigInt(v.count)>1n&&decimal(v.extraBytes)}
function decodePage<T>(value:unknown, item:(v:T)=>boolean, cursor:'size'|'extra'|'id'):Page<T>{
  const v=value as Page<T>
  if(!v||!Array.isArray(v.items)||v.items.length>50||!v.items.every(item)||!(v.next===null||(v.next&&positiveId(v.next.afterId)&&(cursor==='id'||decimal(cursor==='size'?v.next.afterSize:v.next.afterExtra)))))invalid()
  return v
}
export const decodeLarge=(value:unknown)=>decodePage(value,validFile,'size')
export const decodeMembers=(value:unknown)=>decodePage(value,validFile,'id')
export const decodeDuplicates=(value:unknown)=>decodePage(value,validDuplicate,'extra')
export function readAnalysis<T>(url:string,decode:(value:unknown)=>T,signal:AbortSignal,cursor?:Cursor){
  return apiRequest<unknown>({method:'GET',url,signal,timeout:10_000,...(cursor?{params:cursor}:{})}).then(decode)
}
