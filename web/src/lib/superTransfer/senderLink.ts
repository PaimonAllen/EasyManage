import {PeerLink,TaskSocket} from "./peer";
import {b64,sealBlock} from "./crypto";
import {BLOCK_BYTES,aborted,type TransferTask,type Source,type RecipientView} from "./types";
export class SenderLink{
 private socket!:TaskSocket;private peers=new Map<string,{link:PeerLink;abort:AbortController;pending:Set<string>;view:RecipientView;last:number;lastBytes:number}>();private slots=0;private waiters:(()=>void)[]=[];private closed=false;private receipts:RecipientView[]=[];
 constructor(private task:TransferTask,private key:CryptoKey,private sources:Source[],token:string,private update:(peers:RecipientView[],wire:number)=>void,offline:()=>void){
  this.socket=new TaskSocket(task.id,"sender",token,undefined,{joined:()=>{},packet:()=>{},event:event=>{const id=String(event.session??"");if(event.type==="peer"){if(event.online===true)this.add(id);else this.remove(id);}else if(event.type==="signal")this.peers.get(id)?.link.receive(event.payload);},closed:()=>{this.stop();offline();}});
 }
 get ready(){return this.socket.ready;}
 private add(id:string){this.remove(id);const abort=new AbortController();const view:RecipientView={id,bytes:0,total:this.task.total_bytes,speed:0,files:0,phase:"密钥交换",transport:"waiting"};const pending=new Set<string>();
  const link=new PeerLink(this.task,id,true,false,{signal:(session,payload)=>this.socket.signal(session,payload),packet:()=>{},closed:()=>{abort.abort();view.phase="已断开";view.speed=0;this.publish(0);},control:async data=>{
   if(data.kind==="handshake"){const raw=new Uint8Array(await crypto.subtle.exportKey("raw",this.key));await link.send({kind:"key",raw:b64(raw),manifest:this.task.manifest_sha256,files:this.task.file_count,bytes:this.task.total_bytes});view.phase="等待接收";this.publish(0);}
   else if(data.kind==="need"){const file=Number(data.file),block=Number(data.block),name=file+":"+block;
    if(!Number.isSafeInteger(file)||!Number.isSafeInteger(block)||file<0||block<0||pending.has(name)||pending.size>=4){link.close("分块请求无效或超过窗口");return;}
    const source=this.sources[file];if(!source||source.entry.kind!=="file"||block*BLOCK_BYTES>=source.entry.size){link.close("分块请求超出清单");return;}pending.add(name);void this.send(id,source,block,abort.signal).catch(async()=>{await link.send({kind:"block-error",file,block}).catch(()=>{});}).finally(()=>pending.delete(name));
   }else if(data.kind==="progress"||data.kind==="complete"){
    const bytes=Number(data.bytes),files=Number(data.files);if(!Number.isSafeInteger(bytes)||bytes<0||bytes>this.task.total_bytes||!Number.isSafeInteger(files)||files<0||files>this.task.file_count)return;
    view.bytes=bytes;view.files=files;view.phase=data.kind==="complete"&&data.manifest===this.task.manifest_sha256&&bytes===this.task.total_bytes&&files===this.task.file_count?"SHA-256 已全部校验":({receiving:"接收中",verifying:"校验中",assembling:"装配中"}[String(data.phase)]??"接收中");this.publish(0);
   }
  }});
  this.peers.set(id,{link,abort,pending,view,last:performance.now(),lastBytes:0});this.publish(0);
 }
 private async acquire(signal:AbortSignal){while(this.slots>=4){await new Promise<void>(resolve=>this.waiters.push(resolve));aborted(signal);}this.slots++;}
 private release(){this.slots--;for(const resolve of this.waiters.splice(0))resolve();}
 private async send(id:string,source:Source,block:number,signal:AbortSignal){await this.acquire(signal);try{aborted(signal);const peer=this.peers.get(id);if(!peer)throw new Error("接收端已断开");const file=source.file??await source.handle?.getFile();if(!file||file.size!==source.entry.size)throw new Error("源文件已发生变化");const offset=block*BLOCK_BYTES;const plain=new Uint8Array(await file.slice(offset,offset+BLOCK_BYTES).arrayBuffer());if(plain.length!==Math.min(BLOCK_BYTES,source.entry.size-offset))throw new Error("源文件长度变化");const cipher=await sealBlock(this.task,this.key,source.entry,block,plain);viewState(peer.view,"传输中");await peer.link.sendBlock(source.entry.index,block,cipher,p=>this.socket.packet(id,p,signal),signal,(bytes,route)=>{peer.view.transport=route;this.publish(bytes);});}finally{this.release();}}
 private publish(wire:number){const now=performance.now();for(const peer of this.peers.values()){if(now-peer.last>=500){const rate=Math.max(0,(peer.view.bytes-peer.lastBytes)*1000/(now-peer.last));peer.view.speed=peer.view.speed?peer.view.speed*.5+rate*.5:rate;peer.last=now;peer.lastBytes=peer.view.bytes;}}this.update([...this.receipts,...[...this.peers.values()].map(p=>({...p.view}))],wire);}
 private remove(id:string){const peer=this.peers.get(id);if(peer){const done=peer.view.phase==="SHA-256 已全部校验";const saved={...peer.view,speed:0};peer.abort.abort();peer.link.close();this.peers.delete(id);if(done){this.receipts.push(saved);this.receipts=this.receipts.slice(-100);}this.publish(0);}}
 stop(){if(this.closed)return;this.closed=true;for(const id of [...this.peers.keys()])this.remove(id);this.socket.close();}
}
function viewState(view:RecipientView,phase:string){view.phase=phase;}
