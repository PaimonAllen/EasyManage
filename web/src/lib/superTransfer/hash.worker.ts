import {createSHA256} from "hash-wasm";
const scope=self as unknown as {onmessage:((event:MessageEvent<{id:string;file:File}>)=>void)|null;postMessage:(message:unknown)=>void};
const ready=createSHA256();
scope.onmessage=async({data})=>{try{const hash=await ready;hash.init();let offset=0,last=0;while(offset<data.file.size){const bytes=new Uint8Array(await data.file.slice(offset,offset+4*1024*1024).arrayBuffer());hash.update(bytes);offset+=bytes.byteLength;if(performance.now()-last>200){scope.postMessage({id:data.id,progress:offset});last=performance.now();}}scope.postMessage({id:data.id,sha256:hash.digest("hex"),progress:offset});}catch(error){scope.postMessage({id:data.id,error:error instanceof Error?error.message:"文件读取或 SHA-256 失败"});}};
