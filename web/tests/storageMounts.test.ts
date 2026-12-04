import assert from "node:assert/strict";
import {test} from "node:test";
import {isBootMount,isBootPartition,capacityKnown,collapseSharedMounts,sharedStorage,storageMountKey,scanDiskTargets,directoryScanMounts} from "../src/lib/storageMounts.ts";
import type {BlockDevice,DiskMetric} from "../src/types/monitoring.ts";
const disk=(name:string,mount_point:string):DiskMetric=>({name,mount_point,file_system:"ext4",total_bytes:100,available_bytes:50});
test("hide only confirmed boot partitions, never root or ordinary FAT data",()=>{
  assert.ok(isBootMount('/boot')&&isBootMount('/boot/efi')&&isBootMount('/efi'));
  assert.ok(!isBootMount('/')&&!isBootMount('/data/boot-backup')&&!isBootMount('/boot-data'));
  const part={kind:'part',mount_points:[],partition_label:'EFI System Partition',label:null,filesystem:'vfat'} as unknown as BlockDevice;
  assert.ok(isBootPartition(part));assert.ok(!isBootPartition({...part,mount_points:['/']}));
  assert.ok(!isBootPartition({...part,partition_label:'Data'}));
});
test("disk scan choices prefer whole filesystem mounts and exclude unsupported targets",()=>{
  const mount={device_id:'8:1',root:'/',source:'/dev/sda1',network:false,read_only:false,capacity_known:true};
  const original={...disk('/dev/sda1','/data'),mount};
  const alias={...disk('/dev/sda1','/home/user/bigdata'),mount:{...mount,root:'/users/user'}};
  const root=disk('/dev/nvme0n1p2','/');
  const boot={...disk('/dev/nvme0n1p1','/boot/efi'),file_system:'vfat'};
  const network={...disk('server:/data','/nfs'),file_system:'nfs4'};
  const overlay={...disk('overlay','/var/lib/docker/rootfs/overlayfs/abc'),file_system:'overlay'};
  const virtual={...disk('tmpfs','/run'),file_system:'tmpfs'};
  const options=scanDiskTargets([alias,network,overlay,virtual,original,boot,root],[],false);
  assert.deepEqual(options.map(o=>o.disk.mount_point),['/','/data']);
  assert.equal(options[1].aliases,1);assert.equal(options[1].subtree,false);
  assert.equal(scanDiskTargets([boot],[],true).length,1);
  assert.equal(scanDiskTargets([{...original,mount:{...mount,network:true}}]).length,0);
  assert.equal(scanDiskTargets([{...original,total_bytes:0,available_bytes:0}]).length,1);
  assert.notEqual(scanDiskTargets([original])[0].key,scanDiskTargets([{...original,mount:{...mount,device_id:'8:2'}}])[0].key);
});
test("disk scan choices preserve disjoint subvolumes and mark subtree-only mounts",()=>{
  const mount={device_id:'0:1',root:'/@',source:'/dev/sda1',network:false,read_only:false,capacity_known:true};
  const a={...disk('/dev/sda1','/'),file_system:'btrfs',mount};
  const b={...disk('/dev/sda1','/home'),file_system:'btrfs',mount:{...mount,root:'/@home'}};
  const alias={...b,mount_point:'/other-home'};
  const options=scanDiskTargets([alias,b,a]);
  assert.deepEqual(options.map(o=>o.disk.mount_point),['/','/home']);
  assert.ok(options.every(o=>o.subtree));assert.equal(options[1].aliases,1);
  const boot={kind:'part',path:'/dev/sdb1',mount_points:['/esp'],partition_label:'EFI System Partition',children:[]} as unknown as BlockDevice;
  assert.equal(scanDiskTargets([disk('/dev/sdb1','/esp')],[boot],false).length,0);
  assert.equal(scanDiskTargets([disk('/dev/sdb1','/')],[boot],false).length,1);
});
test("shared filesystem grouping uses identity, not matching capacity",()=>{
  const a=disk('/dev/sda1','/data');const b=disk('/dev/sda1','/home/tzr/bigdata');const other=disk('/dev/sdb1','/other');
  let groups=sharedStorage([a,b,other]);assert.equal(groups.get(storageMountKey(a))?.members.length,2);assert.ok(!groups.has(storageMountKey(other)));
  const meta={device_id:'8:1',root:'/',source:'/dev/sda1',network:false,read_only:false,capacity_known:true};
  const alias={...b,name:'/dev/disk/by-label/data',mount:{...meta,root:'/users/tzr/data'}};
  groups=sharedStorage([{...a,mount:meta},alias]);assert.equal(groups.get(storageMountKey(alias))?.primary.mount_point,'/data');
  assert.ok(!capacityKnown({...a,total_bytes:0,available_bytes:0}));
  assert.ok(!capacityKnown({...a,mount:{...meta,capacity_known:false}}));
  assert.ok(capacityKnown(a));
  assert.equal(sharedStorage([disk('overlay','/one'),disk('overlay','/two')]).size,0);
});

test("collapsed mount rows retain root, visible capacity and independent filesystems", () => {
  const boot = disk("/dev/sda1", "/boot/efi");
  const alias = disk("/dev/sda1", "/mnt/boot-copy");
  const visibleMount = disk("/dev/sda1", "/srv/firmware");
  const original = disk("/dev/sdb1", "/data");
  const bind = disk("/dev/sdb1", "/home/user/bigdata");
  const independent = disk("/dev/sdc1", "/other");
  const mount = { device_id: "0:1", root: "/@", source: "/dev/sdd1", network: false, read_only: false, capacity_known: true };
  const root = { ...disk("/dev/sdd1", "/"), mount };
  const rootAlias = { ...root, mount_point: "/mnt/root", mount: { ...mount, root: "/" } };
  const unknownCapacity = { ...original, mount_point: "/a", total_bytes: 0, available_bytes: 0 };
  const overlayOne = disk("overlay", "/one");
  const overlayTwo = disk("overlay", "/two");
  const visible = [rootAlias, root, bind, independent, original, unknownCapacity, alias, visibleMount, overlayOne, overlayTwo];
  const groups = sharedStorage([boot, ...visible]);
  assert.equal(groups.get(storageMountKey(alias))?.primary, boot);
  assert.deepEqual(collapseSharedMounts(visible, groups), [root, independent, original, visibleMount, overlayOne, overlayTwo]);
  assert.equal(groups.get(storageMountKey(original))?.members.length, 3);
});

test("Windows local drive paths and filesystem names are valid scan targets",()=>{
 const disk={name:"C:",mount_point:"C:\\",file_system:"NTFS",total_bytes:100,available_bytes:50,read_bytes_per_second:null,written_bytes_per_second:null};
 assert.equal(scanDiskTargets([disk]).length,1);
});

test("directory choices hide shared home bigdata aliases but retain original and independent data mounts",()=>{
  const mount={device_id:'8:1',root:'/',source:'/dev/sda1',network:false,read_only:false,capacity_known:true};
  const original={...disk('/dev/sda1','/data/data_hdd_2'),mount};
  const project={...original,mount_point:'/data/projects/bigdata',mount:{...mount,root:'/projects'}};
  const alias={...original,mount_point:'/home/ck/bigdata',mount:{...mount,root:'/users/ck/data'}};
  const alias2={...alias,mount_point:'/home/tzr/bigdata2'};
  const independent={...disk('/dev/sdb1','/home/unique/bigdata'),mount:{...mount,device_id:'8:2',source:'/dev/sdb1'}};
  const unknown=disk('/dev/sdc1','/home/unknown/bigdata');
  const unrelated={...original,mount_point:'/home/other/unrelated',mount:{...mount,root:'/other'}};
  assert.deepEqual(directoryScanMounts([alias,original,alias2,project,independent,unknown,unrelated]).map(d=>d.mount_point),
    ['/data/data_hdd_2','/data/projects/bigdata','/home/unique/bigdata','/home/unknown/bigdata','/home/other/unrelated']);
  // Equal capacity or one shared device without a covering original is not
  // evidence that a directory can be removed.
  assert.equal(directoryScanMounts([alias,{...project,mount:{...mount,root:'/separate'}}]).length,2);
  assert.equal(directoryScanMounts([alias]).length,1);
});
