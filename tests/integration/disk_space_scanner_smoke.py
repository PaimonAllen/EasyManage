#!/usr/bin/env python3
"""Read-only scanner behavior in private namespaces and synthetic files only."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from unittest.mock import patch

assert len(sys.argv) == 3
for kind, original in zip(('net', 'mnt'), sys.argv[1:]):
    assert os.readlink('/proc/self/ns/'+kind) != original
assert any(line.split()[4] == '/tmp' and ' - tmpfs ' in line for line in Path('/proc/self/mountinfo').read_text().splitlines())
module = runpy.run_path('deploy/linux/operations/scan-disk-space.py')
scan = module['scan']
parent_priority = (os.getpriority(os.PRIO_PROCESS,0),os.sched_getscheduler(0))
priority_probe = subprocess.run(['python3','-I','-B','-c',
    "import os,runpy; m=runpy.run_path('deploy/linux/operations/scan-disk-space.py'); m['lowest_priority'](); print(os.getpriority(os.PRIO_PROCESS,0),os.sched_getscheduler(0))"],
    capture_output=True,text=True,check=True)
assert priority_probe.stdout.strip() == '19 5', priority_probe.stdout
assert (os.getpriority(os.PRIO_PROCESS,0),os.sched_getscheduler(0)) == parent_priority
print('PASS scanner uses CPU idle scheduling and nice 19 without lowering the parent')
priority_refusal = """
import json,os,pwd,runpy,sys
from unittest.mock import Mock,patch
module=runpy.run_path('deploy/linux/operations/scan-disk-space.py')
main=module['main']
source_scan=Mock(side_effect=AssertionError('must not read source after priority failure'))
main.__globals__['scan']=source_scan
sys.argv=['scanner',json.dumps({'path':'/tmp/private-fixture','mode':'full' if os.geteuid()==0 else 'basic','username':pwd.getpwuid(os.geteuid()).pw_name,'seconds':0})]
with patch('os.sched_setscheduler',side_effect=PermissionError('synthetic priority refusal')):
    try:main()
    except PermissionError:pass
    else:raise AssertionError('priority refusal must abort scan')
source_scan.assert_not_called()
"""
subprocess.run(['python3','-I','-B','-c',priority_refusal],check=True)
print('PASS priority failure refuses traversal instead of continuing with ordinary CPU priority')
with tempfile.TemporaryDirectory(dir='/tmp') as temporary:
    root = Path(temporary)
    (root/'alpha').mkdir()
    (root/'alpha'/'real.bin').write_bytes(b'fixture-content'*1024)
    os.link(root/'alpha'/'real.bin', root/'hardlink')
    with (root/'sparse').open('wb') as stream:
        stream.truncate(8*1024*1024)
    (root/'link').symlink_to('/etc')
    (root/'empty').mkdir()
    os.mkfifo(root/'pipe')
    (root/'odd;$(touch nope)').write_text('fixture')
    before=hashlib.sha256((root/'alpha'/'real.bin').read_bytes()).hexdigest()
    def run(**kwargs):
        return scan(str(root), allowed_fs={'tmpfs'}, **kwargs)
    sensitive=module['sensitive_path']
    assert sensitive('/') and sensitive('/etc/ssh') and sensitive('/home')
    assert not sensitive('/home/user') and not sensitive('/data/disk')
    table=[{'id':1,'device':'1:1','filesystem':'tmpfs','path':'/','root':'/'},
           {'id':2,'device':'1:1','filesystem':'tmpfs','path':'/home/user/alias','root':'/etc'}]
    assert module['original_mount_path']('/home/user/alias/ssh',table,table[1])=='/etc/ssh'
    with patch.dict(scan.__globals__,{'mounts':lambda:table}):
        try:scan('/home/user/alias',allowed_fs={'tmpfs'},enforce_scope=True)
        except ValueError as error:assert str(error)=='administrator_review_required'
        else:raise AssertionError('public-looking bind alias of /etc must require administrator review')
    def source_metadata():
        values={}
        for path in [root,*root.rglob('*')]:
            meta=path.lstat()
            values[str(path)]=(meta.st_mode,meta.st_uid,meta.st_gid,meta.st_size,meta.st_mtime_ns,meta.st_ctime_ns)
        return values
    metadata_before=source_metadata()
    result=run()
    assert source_metadata()==metadata_before,'scan cannot change contents/size, ownership, permissions, mtime or ctime'
    assert result['status']=='complete',result
    assert result['estimated_percent']==100
    estimates=[]
    with patch('time.monotonic',side_effect=range(1000000)),patch('time.sleep'):
        estimated=run(stream=True,realtime=True,emit=estimates.append)
    values=[v['estimated_percent'] for v in estimates if v['type']=='progress']
    assert len(values)>3 and values==sorted(values) and values[0]==0
    assert any(0<v<99.9 for v in values) and all(0<=v<100 for v in values)
    assert estimated['estimated_percent']==100

    nodes=result['nodes'];by_name={node['name']:node for node in nodes}
    assert result['hardlinks']==1 and result['symlinks']==1
    assert set(by_name)=={str(root),'alpha','empty'}
    assert all(n['kind']=='directory' for n in nodes)
    # File names are transient, but all byte/file totals include them. Hard-link
    # placement can differ by enumeration order, so verify the whole subtree.
    stats=[root.stat(),(root/'alpha').stat(),(root/'empty').stat(),
           (root/'alpha/real.bin').stat(),(root/'sparse').stat(),
           (root/'link').lstat(),(root/'odd;$(touch nope)').stat()]
    assert nodes[0]['apparent']==sum(m.st_size for m in stats)
    assert nodes[0]['allocated']==sum(m.st_blocks*512 for m in stats)
    assert nodes[0]['files']==4 and result['saved_directories']==3
    assert result['detail_level']=='directories'
    assert before==hashlib.sha256((root/'alpha'/'real.bin').read_bytes()).hexdigest()
    batches=[]
    streamed=run(stream=True,emit=batches.append)
    merged={n['id']:n for batch in batches if batch['type']=='entries' for n in batch['nodes']}
    assert sorted(merged.values(),key=lambda n:n['id'])==nodes and streamed['nodes']==[nodes[0]]
    assert streamed['hardlinks']==1 and streamed['paged']
    assert all(n['kind']=='directory' for n in merged.values())
    assert not any(json.dumps(secret) in json.dumps(batches) for secret in ['real.bin','hardlink','sparse','odd;$(touch nope)'])
    assert not list(Path('/tmp').glob('easymanage-disk-links-*'))
    with patch('time.monotonic',side_effect=range(1000000)),patch('time.sleep'):
        timed=run(seconds=5)
    assert timed['status']=='partial' and timed['reason']=='time_limit'
    limited=run(max_nodes=3)
    assert limited['status']=='partial' and limited['reason']=='entry_limit' and limited['nodes'][0]['incomplete']
    assert 0<=limited['estimated_percent']<100
    assert run(max_depth=1)['status']=='partial'
    assert run(cancelled=lambda:True)['status']=='cancelled'
    real_open=os.open
    def denied(path, *args, **kwargs):
        if path=='alpha': raise PermissionError(13,'fixture denied')
        return real_open(path,*args,**kwargs)
    with patch('os.open',denied):
        denied_result=run()
    assert denied_result['status']=='partial' and denied_result['errors']>0
    assert next(n for n in denied_result['nodes'] if n['name']=='alpha')['issue']=='permission_denied'
    for invalid in ['relative',str(root)+'/../etc',str(root)+'/link',str(root)+'/link/ssl']:
        try: scan(invalid,allowed_fs={'tmpfs'})
        except (ValueError,OSError):pass
        else:raise AssertionError('Unsafe path accepted')
    try: scan(str(root))
    except ValueError:pass
    else:raise AssertionError('Virtual filesystem accepted by production default')
    # A replaced directory must not be followed after enumeration.
    def replaced(path,*args,**kwargs):
        if path=='alpha':
            (root/'alpha').rename(root/'original-alpha')
            (root/'alpha').symlink_to('/etc')
        return real_open(path,*args,**kwargs)
    with patch('os.open',replaced): raced=run()
    assert raced['status']=='partial' and not any(n['name']=='passwd' for n in raced['nodes'])
    print('PASS allocated/apparent totals, sparse files, hardlinks, symlinks/FIFO, unusual names, permission errors, cancellation, entry/depth limits and symlink replacement; content unchanged')

# Progressive totals must include an unfinished nested child without double
# counting it when traversal eventually folds that child into the parent.
with tempfile.TemporaryDirectory(dir='/tmp') as temporary:
    root=Path(temporary);(root/'nested').mkdir();(root/'nested/deeper').mkdir()
    for index in range(80):(root/'nested/deeper'/str(index)).write_bytes(b'x'*128)
    expected=scan(str(root),allowed_fs={'tmpfs'})
    events=[]
    with patch('time.monotonic',side_effect=range(1000000)),patch('time.sleep'):
        result=scan(str(root),allowed_fs={'tmpfs'},stream=True,realtime=True,emit=events.append)
    merged={};partial_sizes=[];seen=0
    for event in events:
        if event['type']=='entries':
            for entry in event['nodes']:
                assert entry['id']<=seen
                if entry['id']==seen:seen+=1
                merged[entry['id']]=entry
                if entry['id']==0 and entry['incomplete']:partial_sizes.append(entry['apparent'])
    assert result['status']=='complete'
    assert result['nodes'][0]==expected['nodes'][0]
    assert sorted(merged.values(),key=lambda n:n['id'])==expected['nodes']
    assert len(set(partial_sizes))>5 and max(partial_sizes)>128*10
    assert result['nodes'][0]['files']==80
    print('PASS realtime publishes growing unfinished ancestor totals and final totals match snapshot without double counting')

# Visit more than the old file limit without persisting any file metadata.
with tempfile.TemporaryDirectory(dir='/tmp') as temporary:
    root=Path(temporary)
    for index in range(32010):
        (root/(str(index).zfill(6)+'x'*230)).touch()
    count=wire_bytes=0
    def receive(value):
        global count,wire_bytes
        wire_bytes+=len(json.dumps(value).encode())
        if value['type']=='entries':
            assert 1<=len(value['nodes'])<=256
            for node in value['nodes']:
                if node['id']==count:count+=1
                else:assert node['id']==0  # final root totals
    # Advance the clock well past all previous deadlines, without waiting hours.
    with patch('time.monotonic',side_effect=range(1000000)),patch('time.sleep'):
        result=scan(str(root),seconds=0,max_nodes=0,stream=True,emit=receive,allowed_fs={'tmpfs'})
    assert result['status']=='complete' and result['visited']==32011 and count==1
    assert result['elapsed_seconds']>140 and wire_bytes<8*1024*1024
    assert result['saved_directories']==1
    assert len(result['nodes'])==1 and result['nodes'][0]['files']==32010
    assert not list(Path('/tmp').glob('easymanage-disk-links-*'))
    print('PASS unlimited traversal beyond 32,000 files and former deadlines; only one directory persisted, no temporary database')

# Nested private mount namespace proves same-device bind mounts are boundaries.
code='''import os,runpy,pathlib,subprocess,tempfile,json
m=runpy.run_path('/tmp/work/deploy/linux/operations/scan-disk-space.py')
root=pathlib.Path(tempfile.mkdtemp(dir='/tmp'));(root/'tree').mkdir();(root/'tree/other').mkdir();(root/'source').mkdir();(root/'source/hidden').write_text('fixture')
subprocess.run(['mount','--bind',str(root/'source'),str(root/'tree/other')],check=True)
r=m['scan'](str(root/'tree'),allowed_fs={'tmpfs'})
assert r['skipped_mounts']==1 and not any(n['name']=='hidden' for n in r['nodes'])
assert next(n for n in r['nodes'] if n['name']=='other')['issue']=='mount_boundary'
print('PASS same-device bind mount skipped without following it')
# Actual separate filesystems plus two overlapping bind aliases; all synthetic.
from unittest.mock import patch
a=root/'a';b=root/'b';a.mkdir();b.mkdir()
for disk in (a,b):subprocess.run(['mount','-t','tmpfs','-o','size=8m','tmpfs',str(disk)],check=True)
(a/'root-file').write_bytes(b'a'*100)
(b/'user').mkdir();(b/'user/payload').write_bytes(b'b'*4096)
for alias,source in [('bigdata',b/'user'),('mirror',b)]:
 (a/alias).mkdir();subprocess.run(['mount','--bind',str(source),str(a/alias)],check=True)
original=m['mounts']
table=[e for e in original() if e['path'] in {str(a),str(b),str(a/'bigdata'),str(a/'mirror')}]
globals=m['scan'].__globals__
globals['mounts']=lambda:table
batches=[]
r=m['scan']('/',scope='all_local',allowed_fs={'tmpfs'},stream=True,emit=batches.append)
entries={n['id']:n for batch in batches if batch['type']=='entries' for n in batch['nodes']}
assert r['status']=='complete' and r['scope']=='all_local'
assert {n['scan_path'] for n in entries.values() if n['scan_path']}=={str(a),str(b)}
assert not any(n['name']=='payload' for n in entries.values())
assert next(n for n in entries.values() if n['name']=='user')['files']==1
assert r['nodes'][0]['files']==2
assert sum(n['issue']=='duplicate_mount' for n in entries.values())==2
assert r['nodes'][0]['allocated']==sum(n['allocated'] for n in entries.values() if n['parent']==0)
assert all(n['incomplete'] is False for n in entries.values())
assert [n['id'] for n in entries.values()]==list(range(r['saved_directories']))
# Account files by their own inode owner, including data outside /home.
from types import SimpleNamespace
real_scandir=os.scandir
uids={(a/'root-file').stat().st_ino:12345,(b/'user/payload').stat().st_ino:12345}
class OwnedEntry:
 def __init__(self,entry):self.entry=entry;self.name=entry.name
 def stat(self,**kwargs):
  value=self.entry.stat(**kwargs)
  return SimpleNamespace(**{key:getattr(value,key) for key in dir(value) if key.startswith('st_')}|{'st_uid':uids.get(value.st_ino,value.st_uid)})
class OwnedDirectory:
 def __init__(self,fd):self.iterator=real_scandir(fd)
 def __enter__(self):return (OwnedEntry(e) for e in self.iterator)
 def __exit__(self,*args):self.iterator.close()
os.link(b/'user/payload',b/'hardlink-again')
with patch('os.scandir',side_effect=OwnedDirectory):
 messages=[]
 users=m['scan']('/',scope='all_local',grouping='users',allowed_fs={'tmpfs'},stream=True,realtime=True,emit=messages.append)
 all_users=m['scan']('/',scope='all_local',grouping='users',allowed_fs={'tmpfs'})
 selected=m['scan']('/',scope='all_local',grouping='users',owner_uid=12345,allowed_fs={'tmpfs'})
 empty_owner=m['scan']('/',scope='all_local',grouping='users',owner_uid=54321,allowed_fs={'tmpfs'})
assert selected['owner_uid']==12345 and selected['nodes'][0]['files']==2
assert len([n for n in selected['nodes'] if n['parent']==0])==1
assert selected['nodes'][0]['apparent']==4196
assert {n['name'] for n in selected['nodes'] if n['parent']==1}=={str(a),str(b)}
assert empty_owner['owner_uid']==54321 and empty_owner['nodes'][0]['allocated']==0
assert len(empty_owner['nodes'])==2 and 'UID 54321' in empty_owner['nodes'][1]['name']
for invalid in [-1,True,2**32-1]:
 try:m['scan']('/',scope='all_local',grouping='users',owner_uid=invalid,allowed_fs={'tmpfs'})
 except ValueError as error:assert str(error)=='invalid_owner_uid'
 else:raise AssertionError('invalid owner UID accepted')
print('PASS selected-user aggregation spans both disks, excludes other owners, deduplicates hardlinks and retains an explicit zero-usage result')

assert users['status']=='complete' and users['grouping']=='users' and users['detail_level']=='users'
rows={n['id']:n for message in messages if message['type']=='entries' for n in message['nodes']}
owner=next(n for n in rows.values() if n['parent']==0 and 'UID 12345' in n['name'])
assert owner['files']==2 and users['hardlinks']==1
assert owner['allocated']==sum(p.stat().st_blocks*512 for p in [a/'root-file',b/'user/payload'])
assert owner['apparent']==4196
assert {n['name'] for n in rows.values() if n['parent']==owner['id']}=={str(a),str(b)}
assert users['nodes'][0]['allocated']==sum(n['allocated'] for n in rows.values() if n['parent']==0)
assert all_users['nodes'][0]==users['nodes'][0]
assert len(rows)==users['saved_directories'] and list(rows)==list(range(len(rows)))
assert not any(name in json.dumps(messages) for name in ['root-file','payload','hardlink-again'])
partial=m['scan']('/',scope='all_local',grouping='users',allowed_fs={'tmpfs'},max_nodes=3)
assert partial['status']=='partial' and partial['reason']=='entry_limit' and all(n['incomplete'] for n in partial['nodes'])
try:m['scan'](str(a),grouping='users',allowed_fs={'tmpfs'})
except ValueError as error:assert str(error)=='invalid_grouping'
else:raise AssertionError('user scan must cover all local filesystems')
(b/'hardlink-again').unlink()
print('PASS user ownership across local filesystems outside home, per-disk breakdown, orphan UIDs, hardlink/bind deduplication, partial coverage and no file-name disclosure')
limited=m['scan']('/',scope='all_local',allowed_fs={'tmpfs'},max_nodes=3)
assert limited['status']=='partial' and limited['reason']=='entry_limit'
assert m['scan']('/',scope='all_local',allowed_fs={'tmpfs'},cancelled=lambda:True)['status']=='cancelled'
# If the canonical root is unreadable, a readable alias still contributes data.
real_open=globals['open_directory']
def denied(path):
 if path==str(b):raise PermissionError(13,'fixture')
 return real_open(path)
with patch.dict(globals,open_directory=denied):fallback=m['scan']('/',scope='all_local',allowed_fs={'tmpfs'})
assert fallback['status']=='partial' and fallback['nodes'][0]['files']==2
assert not any(n['name']=='payload' for n in fallback['nodes'])
# Network filesystems are not selected even if present in the mount snapshot.
with patch.dict(globals,mounts=lambda:[e|{'filesystem':'nfs4'} for e in table]):
 excluded=m['scan']('/',scope='all_local',allowed_fs={'tmpfs'})
assert excluded['status']=='partial' and excluded['nodes'][0]['files']==0
globals['mounts']=original
print('PASS all-local filesystem coverage, bind deduplication, original paths, global limits/cancel, unreadable-root alias fallback and network exclusion')
script=pathlib.Path('/tmp/work/deploy/linux/operations/scan-disk-space.py').read_text()
request={'path':'/tmp/work/tests/integration/fixtures','mode':'full','seconds':10,'username':'fixture'}
p=subprocess.Popen(['python3','-I','-B','-c',script,json.dumps(request)],stdin=subprocess.PIPE,stdout=subprocess.PIPE)
while True:
 line=p.stdout.readline()
 if not line:break
 value=json.loads(line)
 if value.get('type')=='result':break
p.stdin.close();assert p.wait(timeout=5)==0
assert value['uid']==0 and value['status']=='complete'
p=subprocess.run(['python3','-I','-B','-c',script,json.dumps(request|{'mode':'basic'})],capture_output=True)
assert p.returncode!=0 and b'"type":"error"' in p.stdout
print('PASS actual namespace-root scanner, Full identity and Basic/root mismatch refusal')
'''
subprocess.run(['bwrap','--unshare-user','--uid','0','--gid','0','--cap-add','CAP_SYS_ADMIN','--unshare-pid','--ro-bind','/','/',
                '--tmpfs','/tmp','--proc','/proc','--dev','/dev','--dir','/tmp/work','--ro-bind',os.getcwd(),'/tmp/work',
                'python3','-B','-c',code],check=True)
