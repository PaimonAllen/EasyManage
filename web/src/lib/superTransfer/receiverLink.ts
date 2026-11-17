import {createReceiver} from "./api";
import {PeerLink,TaskSocket} from "./peer";
import {from64,digest} from "./crypto";
import {BLOCK_BYTES,aborted,type TransferTask} from "./types";
interface Pending {resolve:(v:Uint8Array)=>void;reject:(e:Error)=>void;timer:ReturnType<typeof setTimeout>;message?:string;buffer?:Uint8Array;offset:number}
export class ReceiverLink{
 private socket?:TaskSocket;private peer?:PeerLink;private pending=new Map<string,Pending>();private keyResolve!:(key:CryptoKey)=>void;private keyReject!:(e:Error)=>void;private keyReady:Promise<CryptoKey>;private session="";private closed=false;
 constructor(private task:TransferTask,private relay:boolean,private signal:AbortSignal,private onKey:(key:CryptoKey)=>Promise<void>,private onBytes:(bytes:number,route:"webrtc"|"relay",inflight:number)=>void){this.keyReady=new Promise((resolve,reject)=>{this.keyResolve=resolve;this.keyReject=reject;});void this.keyReady.catch(()=>{});}
 async connect():Promise<CryptoKey>{const grant=await createReceiver(this.task);aborted(this.signal);this.session=grant.session;
  this.socket=new TaskSocket(this.task.id,"receiver",grant.token,grant.session,{joined:()=>{},packet:data=>this.packet(data,"relay"),event:event=>{if(event.type==="sender"){if(event.online===true&&!this.peer)this.createPeer();else if(event.online===false)this.fail("发送端已离线，已校验分块已保留，可继续接收恢复");}else if(event.type==="signal")this.peer?.receive(event.payload);},closed:()=>this.fail("平台连接中断，已完成分块已保留")});
  await this.socket.ready;const timeout=setTimeout(()=>this.fail("发送端未在线或密钥交换超时，请稍后继续接收"),20000);
  try{const key=await this.keyReady;await this.peer?.choose(this.signal);return key;}finally{clearTimeout(timeout);}
 }
 private createPeer(){this.peer=new PeerLink(this.task,this.session,false,this.relay,{signal:(id,payload)=>this.socket?.signal(id,payload),packet:(bytes,route)=>this.packet(bytes,route),closed:reason=>this.fail(reason),control:async data=>{if(data.kind==="key"){
   if(data.manifest!==this.task.manifest_sha256||data.files!==this.task.file_count||data.bytes!==this.task.total_bytes)throw new Error("发送端清单与已确认 JSON 不一致");const raw=from64(String(data.raw));if(raw.length!==32||await digest(raw)!==this.task.key_commitment)throw new Error("任务密钥指纹不匹配");const key=await crypto.subtle.importKey("raw",raw,"AES-GCM",false,["decrypt"]);await this.onKey(key);this.keyResolve(key);
  }else if(data.kind==="block-error"){const key=Number(data.file)+":"+Number(data.block);const pending=this.pending.get(key);if(pending){clearTimeout(pending.timer);this.pending.delete(key);pending.reject(new Error("发送端源文件无法读取，请发送端恢复授权或重新扫描"));}}
 }});}
 private packet(packet:Uint8Array,route:"webrtc"|"relay"){
  if(this.closed||packet.length<24)return;const view=new DataView(packet.buffer,packet.byteOffset,packet.byteLength);const file=view.getUint32(0),block=view.getUint32(4),offset=view.getUint32(16),total=view.getUint32(20);const pending=this.pending.get(file+":"+block);if(!pending||total<77||total>BLOCK_BYTES+128||offset+packet.length-24>total)return;
  const message=Array.from(packet.subarray(8,16)).join('-');if(!pending.message){if(offset!==0)return;pending.message=message;pending.buffer=new Uint8Array(total);}if(pending.message!==message||!pending.buffer||pending.offset!==offset||pending.buffer.length!==total)return;
  pending.buffer.set(packet.subarray(24),offset);pending.offset+=packet.length-24;this.onBytes(packet.length-24,route,[...this.pending.values()].reduce((n,p)=>n+p.offset,0));
  if(pending.offset===total){clearTimeout(pending.timer);this.pending.delete(file+":"+block);pending.resolve(pending.buffer);}
 }
 block(file:number,block:number):Promise<Uint8Array>{aborted(this.signal);if(this.closed||!this.peer)throw new Error("发送端已断开，请继续接收恢复");return new Promise((resolve,reject)=>{const name=file+":"+block;const timer=setTimeout(()=>{this.pending.delete(name);reject(new Error("等待分块超时，已完成分块已保留"));},60000);this.pending.set(name,{resolve,reject,timer,offset:0});void this.peer!.send({kind:"need",file,block}).catch(error=>{clearTimeout(timer);this.pending.delete(name);reject(error);});});}
 report(bytes:number,files:number,phase:string){if(this.peer)void this.peer.send({kind:"progress",bytes,files,phase}).catch(()=>{});}
 async done(){if(this.peer)await this.peer.send({kind:"complete",bytes:this.task.total_bytes,files:this.task.file_count,manifest:this.task.manifest_sha256}).catch(()=>{});}
 private fail(reason:string){if(this.closed)return;this.closed=true;this.socket?.close();this.peer?.close();this.keyReject(new Error(reason));for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error(reason));}this.pending.clear();}
 close(){if(this.closed){this.peer?.close();this.socket?.close();return;}this.closed=true;this.peer?.close();this.socket?.close();this.keyReject(new Error("已暂停"));for(const p of this.pending.values()){clearTimeout(p.timer);p.reject(new Error("已暂停"));}this.pending.clear();}
}
