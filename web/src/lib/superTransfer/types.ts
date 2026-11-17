export const BLOCK_BYTES=8*1024*1024;
export const MAX_ENTRIES=200_000;
export interface TransferEntry {index:number;path:string;kind:"file"|"directory";size:number;sha256:string|null}
export interface TransferTask {id:string;title:string;sender_label:string;key_commitment:string;status:"scanning"|"ready"|"closed";file_count:number;directory_count:number;total_bytes:number;entry_count:number;manifest_sha256:string|null;manifest_bytes:number;scan_progress:{phase?:string;files?:number;total_files?:number;bytes?:number;total_bytes?:number};created_at:string;published_at:string|null;expires_at:string;sender_online:boolean;receivers:number;cache_bytes:number;cache_limit:number}
export interface TaskList {tasks:TransferTask[];limits:{retention_days:number;cache_bytes:number;cache_storage:string;block_bytes:number;max_entries:number;max_manifest_bytes:number;max_receivers:number};offset:number;has_more:boolean}
export interface PickedRoot {name:string;handle?:FileSystemHandle;file?:File}
export interface Source {entry:TransferEntry;file?:File;handle?:FileSystemFileHandle}
export type Phase="idle"|"enumerating"|"hashing"|"publishing"|"sharing"|"connecting"|"receiving"|"assembling"|"verifying"|"paused"|"waiting"|"complete"|"failed";
export interface RecipientView {id:string;bytes:number;total:number;speed:number;files:number;phase:string;transport:string}
export interface TransferView {recipients?:RecipientView[];id:string;role:"sender"|"receiver";title:string;phase:Phase;message:string;bytes:number;total:number;files:number;totalFiles:number;speed:number;wireBytes:number;resumedBytes:number;transport:"waiting"|"webrtc"|"relay"|"cache";currentPath:string;hashBytes:number;hashTotal:number;peers:number;updated:number}
export interface LocalRecord {id:string;role:"sender"|"receiver";task:TransferTask;token?:string;key?:CryptoKey;roots?:PickedRoot[];destination?:FileSystemDirectoryHandle;outputName?:string;confirmedHash?:string;forceRelay?:boolean;updated:number}
export type PickerWindow=Window&{showOpenFilePicker?:(options?:{multiple?:boolean})=>Promise<FileSystemFileHandle[]>;showDirectoryPicker?:(options?:{mode?:"read"|"readwrite"})=>Promise<FileSystemDirectoryHandle>};
export function safePath(path:string):string {const normalized=path.normalize("NFC");if(!normalized||new TextEncoder().encode(normalized).length>4096||normalized.startsWith("/")||/[\\:\p{Cc}]/u.test(normalized)||normalized.split("/").length>64||normalized.split("/").some(p=>!p||p==="."||p===".."||new TextEncoder().encode(p).length>255))throw new Error("不安全或过长的相对路径："+path);return normalized;}
export const entryLine=(e:TransferEntry)=>JSON.stringify([e.index,e.path,e.kind,e.size,e.sha256])+"\n";
export const delay=(ms:number)=>new Promise<void>(resolve=>setTimeout(resolve,ms));
export const errorText=(e:unknown)=>e instanceof Error?e.message:String(e);
export function aborted(signal?:AbortSignal):void{if(signal?.aborted)throw new DOMException("已暂停，已完成分块将保留","AbortError");}
export async function permission(handle:FileSystemHandle,mode:"read"|"readwrite",request=false):Promise<boolean>{const h=handle as FileSystemHandle&{queryPermission?:(v:{mode:string})=>Promise<PermissionState>;requestPermission?:(v:{mode:string})=>Promise<PermissionState>};if(!h.queryPermission)return true;if(await h.queryPermission({mode})==="granted")return true;return request&&!!h.requestPermission&&await h.requestPermission({mode})==="granted";}
