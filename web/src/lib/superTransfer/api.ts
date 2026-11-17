import type {TransferEntry,TransferTask,TaskList} from "./types";
const base="/api/v1/super-transfer/tasks";
async function call<T>(path:string,body?:unknown,token?:string,signal?:AbortSignal):Promise<T>{const response=await fetch(base+path,{method:body===undefined?"GET":"POST",headers:{...(body===undefined?{}:{"Content-Type":"application/json"}),...(token?{Authorization:"Bearer "+token}:{})},body:body===undefined?undefined:JSON.stringify(body),cache:"no-store",signal:signal??AbortSignal.timeout(30000)});if(!response.ok){let text="传输接口异常（HTTP "+response.status+"）";try{text=(await response.json()).message??text;}catch{/* fixed fallback */}throw new Error(text);}return response.json() as Promise<T>;}
export const listTasks=(offset=0)=>call<TaskList>("?offset="+offset);
export const getTask=(id:string)=>call<TransferTask>("/"+encodeURIComponent(id));
export const createTask=(title:string,label:string,key:string)=>call<{task:TransferTask;owner_token:string}>("",{title,sender_label:label,key_commitment:key});
export const appendEntries=(id:string,entries:TransferEntry[],token:string)=>call<{entry_count:number}>("/"+id+"/entries",{entries},token);
export const publishTask=(id:string,count:number,hash:string,token:string)=>call<TransferTask>("/"+id+"/publish",{entry_count:count,manifest_sha256:hash},token);
export const scanProgress=(id:string,progress:{phase:string;files:number;total_files:number;bytes:number;total_bytes:number},token:string)=>call("/"+id+"/progress",progress,token);
export const closeTask=(id:string,token:string)=>call("/"+id+"/close",{},token);
export const createReceiver=(task:TransferTask)=>call<{session:string;token:string}>("/"+task.id+"/receive",{manifest_sha256:task.manifest_sha256,confirmed:true});
export async function getEntries(task:TransferTask):Promise<TransferEntry[]>{const entries:TransferEntry[]=[];while(entries.length<task.entry_count){const page=await call<{entries:TransferEntry[];total:number}>("/"+task.id+"/entries?offset="+entries.length);if(!page.entries.length)throw new Error("任务清单不完整，请刷新后重试");entries.push(...page.entries);}return entries;}
export async function getCachedBlock(id:string,file:number,block:number,signal?:AbortSignal):Promise<Uint8Array|null>{const response=await fetch(base+"/"+id+"/cache/"+file+"/"+block,{cache:"no-store",signal:signal??AbortSignal.timeout(30000)});if(response.status===404)return null;if(!response.ok)throw new Error("读取内存缓存失败（HTTP "+response.status+"）");return new Uint8Array(await response.arrayBuffer());}
