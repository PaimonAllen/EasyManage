// Run in the same private namespaces as the native browser integration test.
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {readlink} from "node:fs/promises";
import {fileURLToPath} from "node:url";
import {createServer} from "vite";
const [hostNet,hostMount]=process.argv.slice(2);
assert.notEqual(await readlink('/proc/self/ns/net'),hostNet);
assert.notEqual(await readlink('/proc/self/ns/mnt'),hostMount);
const vite=await createServer({configFile:false,root:fileURLToPath(new URL('..',import.meta.url)),cacheDir:'/tmp/transfer-crypto-vite',server:{middlewareMode:true,watch:null}});
try {
 const c=await vite.ssrLoadModule('/src/lib/superTransfer/crypto.ts');
 const {manifestHash}=await vite.ssrLoadModule('/src/lib/superTransfer/hash.ts');
 const sha=value=>createHash('sha256').update(value).digest('hex');
 const plaintext=new TextEncoder().encode('Private binary payload \0 中文');
 const entry={index:0,path:'文件.bin',kind:'file',size:plaintext.length,sha256:sha(plaintext)};
 const task={id:crypto.randomUUID(),manifest_sha256:await manifestHash([entry])};
 const key=await c.contentKey();assert.equal(key.commitment,sha(new Uint8Array(await crypto.subtle.exportKey('raw',key.key))));
 const sealed=await c.sealBlock(task,key.key,entry,0,plaintext);
 assert.deepEqual(await c.openBlock(task,key.key,entry,0,sealed),plaintext);
 for(const position of [0,5,12,16,28,60,sealed.length-1]){const corrupt=sealed.slice();corrupt[position]^=1;await assert.rejects(()=>c.openBlock(task,key.key,entry,0,corrupt));}
 await assert.rejects(()=>c.openBlock({...task,id:crypto.randomUUID()},key.key,entry,0,sealed));
 await assert.rejects(()=>c.openBlock({...task,manifest_sha256:'f'.repeat(64)},key.key,entry,0,sealed));
 const wrong=await c.contentKey();await assert.rejects(()=>c.openBlock(task,wrong.key,entry,0,sealed));
 const a=await c.keyPair(),b=await c.keyPair(),session=crypto.randomUUID();
 const raw=async pair=>c.b64(new Uint8Array(await crypto.subtle.exportKey('raw',pair.publicKey)));
 const sender=await c.sessionKeys(a,await raw(b),task.id,session,true);
 const receiver=await c.sessionKeys(b,await raw(a),task.id,session,false);
 const control=await c.sealControl(sender.send,{kind:'key',raw:'example'},1);
 assert.equal((await c.openControl(receiver.receive,control)).kind,'key');
 await assert.rejects(()=>c.openControl(receiver.receive,{...control,seq:2}));
 await assert.rejects(()=>c.openControl(receiver.send,control));
 await assert.rejects(()=>c.sessionKeys(a,'invalid',task.id,session,true));
 assert.equal(task.manifest_sha256,sha(JSON.stringify([0,entry.path,'file',entry.size,entry.sha256])+'\n'));
 const item=(index,path,kind='file')=>({...entry,index,path,kind,...(kind==='directory'?{size:0,sha256:null}:{})});
 for(const entries of [[item(0,'../x')],[item(0,'a\\b')],[item(0,'/x')],[item(1,'x')],[item(0,'A'),item(1,'a')],[item(0,'a'),item(1,'a/b')],[item(0,'a/b'),item(1,'a')],[{...entry,sha256:null}],[{...item(0,'dir','directory'),size:1}]])await assert.rejects(()=>manifestHash(entries));
 console.log('PASS real WebCrypto ECDH/HKDF directions, AES-GCM tamper and task binding, canonical SHA-256 and unsafe manifest rejection');
} finally {await vite.close();}
