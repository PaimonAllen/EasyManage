"""Disposable PostgreSQL/HTTPS + native Chromium file/crypto/transport workflow."""
import hashlib,json,os,subprocess,urllib.error,urllib.request,uuid
from pathlib import Path

def exercise(root,base,context,require,restart,host_net,host_mnt,previous_binary=None):
 op=urllib.request.build_opener(urllib.request.ProxyHandler({}),urllib.request.HTTPSHandler(context=context))
 def call(path,body=None,token=None,origin=None):
  headers={'Content-Type':'application/json','Origin':origin or base}
  if token:headers['Authorization']='Bearer '+token
  request=urllib.request.Request(base+path,data=None if body is None else json.dumps(body).encode(),headers=headers)
  try:response=op.open(request,timeout=30)
  except urllib.error.HTTPError as error:response=error
  with response:
   data=response.read()
   try:value=json.loads(data)
   except ValueError:value=data.decode(errors='replace')
   return response.status,value
 route='/api/v1/super-transfer/tasks'
 require(call(route)[0]==200,'public browser task list is available without administrator credentials')
 body={'title':'metadata fixture','sender_label':'isolated sender','key_commitment':'a'*64}
 require(call(route,body,origin='https://foreign.invalid')[0]==403,'foreign origin cannot create transfer metadata')
 code,created=call(route,body);require(code==200,'metadata draft creation returns an owner-only capability')
 task=created['task'];ident=task['id'];token=created['owner_token'];path=route+'/'+ident
 require('owner_hash' not in task and len(token)==64,'owner capability hash and plaintext token never appear in public task data')
 require(call(path+'/entries',{'entries':[]},'b'*64)[0]==401,'a different browser cannot modify another sender manifest')
 entry={'index':0,'path':'folder/hello.bin','kind':'file','size':3,'sha256':hashlib.sha256(b'abc').hexdigest()}
 for unsafe in ['/etc/passwd','../file','a/../file','C:/file','a\\file','a//file']:
  require(call(path+'/entries',{'entries':[entry|{'path':unsafe}]},token)[0]==400,'unsafe destination path is rejected before storage')
 require(call(path+'/entries',{'entries':[entry|{'content':'plaintext payload'}]},token)[0] in (400,422),'payload fields are forbidden in metadata endpoints')
 require(call(path+'/entries',{'entries':[entry,entry|{'index':1,'path':'FOLDER/HELLO.BIN'}]},token)[0]==400,'case-colliding destination paths are atomically refused')
 require(call(path)[1]['entry_count']==0,'rejected manifest batch has no partially committed entries')
 require(call(path+'/entries',{'entries':[entry]},token)[0]==200,'valid metadata batch is accepted')
 require(call(path+'/entries',{'entries':[entry]},token)[0]==200,'identical manifest retry is idempotent')
 canonical=json.dumps([0,entry['path'],'file',3,entry['sha256']],ensure_ascii=False,separators=(',',':'))+'\n'
 digest=hashlib.sha256(canonical.encode()).hexdigest()
 require(call(path+'/publish',{'entry_count':1,'manifest_sha256':'0'*64},token)[0]==400,'platform independently verifies manifest SHA-256 before publication')
 require(call(path+'/publish',{'entry_count':1,'manifest_sha256':digest},token)[0]==200,'immutable published task records verified count size and manifest digest')
 require(call(path+'/entries',{'entries':[entry]},token)[0]==409,'published task manifest cannot be overwritten')
 require(call(path+'/receive',{'manifest_sha256':digest,'confirmed':False})[0]==409,'recipient must explicitly confirm the reviewed JSON digest')
 require(call(path+'/receive',{'manifest_sha256':'f'*64,'confirmed':True})[0]==409,'stale or changed recipient manifest is refused')
 code,conflict=call(route,body|{'title':'file-directory conflict'});require(code==200,'a separate sender task can be prepared concurrently')
 conflict_entries=[entry|{'index':0,'path':'collision'},entry|{'index':1,'path':'collision/child'}]
 conflict_path=route+'/'+conflict['task']['id'];conflict_token=conflict['owner_token']
 require(call(conflict_path+'/entries',{'entries':conflict_entries},conflict_token)[0]==200,'syntactically valid metadata is staged without accepting a conflicting destination tree')
 conflict_digest=hashlib.sha256(''.join(json.dumps([e['index'],e['path'],e['kind'],e['size'],e['sha256']],ensure_ascii=False,separators=(',',':'))+'\n' for e in conflict_entries).encode()).hexdigest()
 require(call(conflict_path+'/publish',{'entry_count':2,'manifest_sha256':conflict_digest},conflict_token)[0]==400,'platform refuses file-versus-directory hierarchy conflicts before publication')
 subprocess.run(['node','/tmp/work/web/tests/super-transfer-crypto.mjs',host_net,host_mnt],check=True,timeout=30)
 report=root/'browser-result.json'
 subprocess.run(['node','/tmp/work/web/tests/super-transfer-browser.mjs',base,host_net,host_mnt,str(report)],check=True,timeout=300)
 result=json.loads(report.read_text());ident=result['relay_task'];path=route+'/'+ident
 before=call(path)[1];require(before['cache_bytes']>0 and before['cache_bytes']<=512*1024*1024,'relayed ciphertext uses at most 512 MiB task RAM cache')
 require(before['file_count']==result['file_count'] and before['total_bytes']==result['total_bytes'],'platform summary matches the recursively scanned browser manifest')
 code,cache=call(path+'/cache/'+str(result['first_file'])+'/0')
 require(code==200,'encrypted cached block can be recovered while task remains valid')
 require('PRIVATE_TRANSFER_SENTINEL' not in str(cache),'cached payload is opaque ciphertext, not plaintext file content')
 psql=['/usr/lib/postgresql/18/bin/psql','-h','127.0.0.1','-p','55432','-U','smoke','-d','easymanage_smoke','-v','ON_ERROR_STOP=1','-Atc']
 metadata_bytes=int(subprocess.check_output(psql+["SELECT pg_total_relation_size('super_transfer_tasks')+pg_total_relation_size('super_transfer_entries')"],text=True))
 require(metadata_bytes<4*1024*1024,'PostgreSQL contains metadata only, not the transferred payload')
 restart()
 restored=call(path)[1]
 require(restored['manifest_sha256']==before['manifest_sha256'] and restored['entry_count']==before['entry_count'],'task manifests survive a controller restart')
 require(restored['cache_bytes']==0 and not restored['sender_online'],'ciphertext cache and live peers are RAM-only and disappear on restart')
 if previous_binary is not None:
  # Retain the schema/data while removing only the checksum-matched ledger
  # entries absent from the schema-26 production baseline.
  for version,name in [(28,'0028_proxy_monitoring_tristate.sql'),(27,'0027_super_transfer.sql')]:
   checksum=hashlib.sha384((Path('/tmp/work/migrations')/name).read_bytes()).hexdigest()
   changed=subprocess.check_output(psql+["DELETE FROM _sqlx_migrations WHERE version="+str(version)+" AND checksum=decode('"+checksum+"','hex') RETURNING version"],text=True)
   require(changed.splitlines()[0]==str(version),'rollback removes only checksum-matched migration '+str(version)+' tracking while retaining its schema')
  restart(previous_binary)
  require(call(route)[0]==404,'previous production binary starts against retained transfer metadata tables')
  require(int(subprocess.check_output(psql+["SELECT COUNT(*) FROM super_transfer_tasks WHERE id='"+ident+"'"],text=True))==1,'rollback retains published task metadata rather than dropping tables')
  restart()
  require(call(path)[1]['manifest_sha256']==before['manifest_sha256'],'idempotent re-upgrade restores migration tracking and the original manifest')
 subprocess.run(psql+["UPDATE super_transfer_tasks SET expires_at=NOW()-INTERVAL '1 second' WHERE id='"+ident+"'"],check=True,stdout=subprocess.DEVNULL)
 require(call(path)[0]==404 and call(path+'/entries')[0]==404,'expired seven-day metadata is immediately unavailable even before cleanup tick')
 print('PASS isolated Super Transfer metadata security, two-browser workflows, RAM cache, restart persistence and seven-day expiry',flush=True)
