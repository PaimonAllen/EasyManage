import {aborted,delay,type TransferTask} from "./types";
import {b64,keyPair,openControl,sealControl,sessionKeys,uuidBytes} from "./crypto";
type Control=Record<string,unknown>;
export interface PeerCallbacks {signal:(session:string,payload:unknown)=>void;control:(data:Control)=>Promise<void>|void;packet:(bytes:Uint8Array,route:"webrtc"|"relay")=>void;closed:(message:string)=>void}
export class PeerLink{
 private pair!:CryptoKeyPair;private keys?:{send:CryptoKey;receive:CryptoKey};private initialized:Promise<void>;private signalQueue=Promise.resolve();private sendQueue=Promise.resolve();private pendingSignals=0;private sequence=0;private receivedSequence=0;private remotePublic="";
 private pc?:RTCPeerConnection;private channel?:RTCDataChannel;private ice:RTCIceCandidateInit[]=[];private disposed=false;private remoteRelay=false;private openResolve!:()=>void;readonly directReady:Promise<void>;
 constructor(readonly task:TransferTask,readonly session:string,readonly owner:boolean,private relay:boolean,private callbacks:PeerCallbacks){this.directReady=new Promise(resolve=>this.openResolve=resolve);this.initialized=this.init();}
 private async init(){this.pair=await keyPair();if(this.disposed)return;const pub=b64(new Uint8Array(await crypto.subtle.exportKey("raw",this.pair.publicKey)));this.raw({op:"hello",public:pub,relay:this.relay});}
 private raw(payload:unknown){if(!this.disposed)this.callbacks.signal(this.session,payload);}
 receive(payload:unknown){if(this.disposed)return;if(++this.pendingSignals>128){this.close("对端控制消息过多");return;}this.signalQueue=this.signalQueue.then(async()=>{try{await this.initialized;await this.process(payload as Record<string,unknown>);}catch{this.close("加密握手或传输控制校验失败");}finally{this.pendingSignals--;}});}
 private async process(message:Record<string,unknown>){if(this.disposed)return;switch(message.op){
  case "hello":{const pub=String(message.public??"");if(this.remotePublic){if(pub!==this.remotePublic)throw new Error("对端公钥发生变化");return;}this.remotePublic=pub;this.remoteRelay=message.relay===true;this.keys=await sessionKeys(this.pair,pub,this.task.id,this.session,this.owner);if(this.owner){await this.callbacks.control({kind:"handshake"});if(!this.relay&&!this.remoteRelay&&typeof RTCPeerConnection!=="undefined"){const pc=this.connection();this.attach(pc.createDataChannel("super-transfer",{ordered:true}));await pc.setLocalDescription(await pc.createOffer());this.raw({op:"offer",description:pc.localDescription?.toJSON()});}}break;}
  case "offer":{if(this.owner||this.relay)return;const pc=this.connection();await pc.setRemoteDescription(message.description as RTCSessionDescriptionInit);for(const c of this.ice.splice(0))await pc.addIceCandidate(c);await pc.setLocalDescription(await pc.createAnswer());this.raw({op:"answer",description:pc.localDescription?.toJSON()});break;}
  case "answer":{if(!this.owner)return;const pc=this.connection();await pc.setRemoteDescription(message.description as RTCSessionDescriptionInit);for(const c of this.ice.splice(0))await pc.addIceCandidate(c);break;}
  case "ice":{const candidate=message.candidate as RTCIceCandidateInit;if(this.pc?.remoteDescription)await this.pc.addIceCandidate(candidate);else if(this.ice.length<128)this.ice.push(candidate);break;}
  case "secure":{if(!this.keys||!Number.isSafeInteger(message.seq)||Number(message.seq)<=this.receivedSequence)throw new Error("重复控制消息");const data=await openControl(this.keys.receive,message as unknown as {nonce:string;cipher:string;seq:number});this.receivedSequence=Number(message.seq);await this.callbacks.control(data);break;}
  default:throw new Error("未知控制类型");
 }}
 private connection(){if(this.pc)return this.pc;const pc=new RTCPeerConnection({iceServers:[]});pc.onicecandidate=e=>{if(e.candidate)this.raw({op:"ice",candidate:e.candidate.toJSON()});};pc.ondatachannel=e=>this.attach(e.channel);this.pc=pc;return pc;}
 private attach(channel:RTCDataChannel){channel.binaryType="arraybuffer";channel.bufferedAmountLowThreshold=512*1024;channel.onopen=()=>this.openResolve();channel.onmessage=e=>{if(this.owner||!(e.data instanceof ArrayBuffer)||e.data.byteLength>65536){channel.close();return;}this.callbacks.packet(new Uint8Array(e.data),"webrtc");};this.channel=channel;}
 send(data:Control):Promise<void>{this.sendQueue=this.sendQueue.then(async()=>{await this.initialized;if(!this.keys||this.disposed)throw new Error("加密通道尚未就绪");const encrypted=await sealControl(this.keys.send,data,++this.sequence);this.raw({op:"secure",...encrypted});});return this.sendQueue;}
 get direct(){return this.channel?.readyState==="open";}
 async choose(signal?:AbortSignal){if(this.relay||this.remoteRelay)return;await Promise.race([this.directReady,delay(3500)]);aborted(signal);}
 async sendBlock(file:number,block:number,cipher:Uint8Array,relay:(packet:Uint8Array)=>Promise<void>,signal:AbortSignal,progress:(bytes:number,route:"webrtc"|"relay")=>void){const message=crypto.getRandomValues(new Uint8Array(8));const direct=this.direct;let offset=0;while(offset<cipher.length){aborted(signal);if(this.disposed)throw new Error("接收端已断开");const end=Math.min(cipher.length,offset+16360);const packet=new Uint8Array(24+end-offset),view=new DataView(packet.buffer);view.setUint32(0,file);view.setUint32(4,block);packet.set(message,8);view.setUint32(16,offset);view.setUint32(20,cipher.length);packet.set(cipher.subarray(offset,end),24);if(direct){const channel=this.channel!;while(channel.bufferedAmount>4*1024*1024){aborted(signal);if(channel.readyState!=="open")throw new Error("直连已断开，请继续接收以恢复");await delay(4);}if(channel.readyState!=="open")throw new Error("直连已断开");channel.send(packet);}else await relay(packet);progress(end-offset,direct?"webrtc":"relay");offset=end;}}
 close(reason="对端已离线"){if(this.disposed)return;this.disposed=true;this.channel?.close();this.pc?.close();this.callbacks.closed(reason);}
}
export class TaskSocket{
 private ws:WebSocket;private readyResolve!:()=>void;private readyReject!:(e:Error)=>void;readonly ready:Promise<void>;closed=false;
 constructor(task:string,role:"sender"|"receiver",token:string,session:string|undefined,callbacks:{joined:()=>void;event:(data:Record<string,unknown>)=>void;packet:(data:Uint8Array)=>void;closed:()=>void}){
  this.ready=new Promise((resolve,reject)=>{this.readyResolve=resolve;this.readyReject=reject;});
  const url=new URL("/api/v1/super-transfer/tasks/"+task+"/socket",location.href);url.protocol=location.protocol==="https:"?"wss:":"ws:";this.ws=new WebSocket(url);this.ws.binaryType="arraybuffer";
  const timer=setTimeout(()=>{this.readyReject(new Error("平台连接超时"));this.close();},15000);
  this.ws.onopen=()=>this.ws.send(JSON.stringify({role,token,session}));this.ws.onmessage=e=>{if(e.data instanceof ArrayBuffer){callbacks.packet(new Uint8Array(e.data));return;}try{const message=JSON.parse(e.data);if(message.type==="joined"){clearTimeout(timer);this.readyResolve();callbacks.joined();}else callbacks.event(message);}catch{this.close();}};
  this.ws.onclose=()=>{clearTimeout(timer);if(!this.closed){this.closed=true;this.readyReject(new Error("平台传输连接已中断"));callbacks.closed();}};this.ws.onerror=()=>{};
 }
 signal(session:string,payload:unknown){if(this.ws.readyState===WebSocket.OPEN)this.ws.send(JSON.stringify({type:"signal",session,payload}));}
 async packet(session:string,packet:Uint8Array,signal:AbortSignal){while(this.ws.bufferedAmount>4*1024*1024){aborted(signal);if(this.ws.readyState!==WebSocket.OPEN)throw new Error("平台中转已断开");await delay(4);}aborted(signal);if(this.ws.readyState!==WebSocket.OPEN)throw new Error("平台中转已断开");const out=new Uint8Array(16+packet.length);out.set(uuidBytes(session));out.set(packet,16);this.ws.send(out);}
 close(){if(this.closed)return;this.closed=true;this.readyReject(new Error("连接已关闭"));this.ws.close();}
}
