import {createSHA256} from "hash-wasm";
import {entryLine,safePath,type TransferEntry} from "./types";
interface Job {id:string;file:File;progress?:(bytes:number)=>void;signal?:AbortSignal;resolve:(hash:string)=>void;reject:(e:Error)=>void;cleanup?:()=>void}
class HashPool {
 private queue:Job[]=[]; private slots:{worker:Worker;job?:Job}[]=[];
 private add(){
  const slot:{worker:Worker;job?:Job}={worker:new Worker(new URL("./hash.worker.ts",import.meta.url),{type:"module"})};
  slot.worker.onmessage=({data})=>{const job=slot.job;if(!job||data.id!==job.id)return;if(typeof data.progress==="number")job.progress?.(data.progress);if(data.sha256||data.error){job.cleanup?.();slot.job=undefined;if(data.error)job.reject(new Error(data.error));else job.resolve(data.sha256);this.pump();}};
  slot.worker.onerror=()=>{slot.job?.reject(new Error("SHA-256 工作线程失败"));slot.job?.cleanup?.();slot.job=undefined;slot.worker.terminate();this.slots=this.slots.filter(s=>s!==slot);this.pump();};
  this.slots.push(slot);return slot;
 }
 private pump(){
  while(this.queue.length){
   let slot=this.slots.find(s=>!s.job);if(!slot){if(this.slots.length>=2)return;slot=this.add();}
   const job=this.queue.shift()!;job.cleanup?.();
   if(job.signal?.aborted){job.reject(new DOMException("已暂停","AbortError"));continue;}
   slot.job=job;const current=slot;
   const abort=()=>{job.cleanup?.();current.worker.terminate();current.job=undefined;this.slots=this.slots.filter(s=>s!==current);job.reject(new DOMException("已暂停","AbortError"));this.pump();};
   job.signal?.addEventListener("abort",abort,{once:true});job.cleanup=()=>job.signal?.removeEventListener("abort",abort);
   slot.worker.postMessage({id:job.id,file:job.file});
  }
 }
 run(file:File,progress?:(bytes:number)=>void,signal?:AbortSignal):Promise<string>{
  return new Promise((resolve,reject)=>{
   if(signal?.aborted){reject(new DOMException("已暂停","AbortError"));return;}
   const job:Job={id:crypto.randomUUID(),file,progress,signal,resolve,reject};
   const abort=()=>{this.queue=this.queue.filter(item=>item!==job);job.cleanup?.();reject(new DOMException("已暂停","AbortError"));};
   signal?.addEventListener("abort",abort,{once:true});job.cleanup=()=>signal?.removeEventListener("abort",abort);
   this.queue.push(job);this.pump();
  });
 }
}
export const hashes=new HashPool();
export async function manifestHash(entries:TransferEntry[]):Promise<string>{const hash=await createSHA256();const paths=new Set<string>(),files=new Set<string>(),parents=new Set<string>();let total=0;for(let i=0;i<entries.length;i++){const e=entries[i];if(e.index!==i||safePath(e.path)!==e.path||!Number.isSafeInteger(e.size)||e.size<0||!['file','directory'].includes(e.kind)||(e.kind==='file'&&!/^[a-f0-9]{64}$/.test(e.sha256??''))||(e.kind==='directory'&&(e.size!==0||e.sha256!==null)))throw new Error("清单包含无效条目");const folded=e.path.toLowerCase();if(paths.has(folded))throw new Error("清单存在重复或仅大小写不同的路径");paths.add(folded);const parts=folded.split('/');for(let depth=1;depth<parts.length;depth++){const parent=parts.slice(0,depth).join('/');if(files.has(parent))throw new Error("清单存在文件与目录层级冲突");parents.add(parent);}if(e.kind==='file'){if(parents.has(folded))throw new Error("清单存在文件与目录层级冲突");files.add(folded);}total+=e.size;if(!Number.isSafeInteger(total))throw new Error("任务过大，超出浏览器整数范围");hash.update(new TextEncoder().encode(entryLine(e)));if(i%500===0)await new Promise(r=>setTimeout(r,0));}return hash.digest("hex");}
