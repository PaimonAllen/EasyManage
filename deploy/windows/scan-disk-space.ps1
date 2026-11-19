# Read-only, metadata-only directory scanner. Never opens file contents.
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
# This PowerShell process is dedicated to one scan; lower CPU before compilation.
[Diagnostics.Process]::GetCurrentProcess().PriorityClass=[Diagnostics.ProcessPriorityClass]::Idle
$source=@'
using System;
using System.IO;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Diagnostics;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;
using System.Security.Principal;
public static class EasyManageWindowsScan {
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool SetPriorityClass(IntPtr process,uint priority);
 [StructLayout(LayoutKind.Sequential)] struct Standard { public long allocation,end;public uint links;public byte delete,directory; }
 [StructLayout(LayoutKind.Sequential)] struct Attributes {public uint flags,tag;}
 [StructLayout(LayoutKind.Sequential)] struct Identity { public ulong volume;public Guid id; }
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
 static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr security,uint creation,uint flags,IntPtr template);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,int cls,out Standard value,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,int cls,out Identity value,uint size);
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,int cls,out Attributes value,uint size);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,System.Text.StringBuilder path,uint size,uint flags);
 [DllImport("advapi32.dll")] static extern uint GetSecurityInfo(SafeFileHandle handle, int type, uint information,
    out IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
 [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
 static string OwnerSid(SafeFileHandle handle){
  IntPtr owner, descriptor;
  uint status=GetSecurityInfo(handle,1,1,out owner,IntPtr.Zero,IntPtr.Zero,IntPtr.Zero,out descriptor);
  if(status!=0)return null;
  try{return owner==IntPtr.Zero?null:new SecurityIdentifier(owner).Value;}
  finally{LocalFree(descriptor);}
 }
 public sealed class Node {
  public long id {get;set;} public long? parent {get;set;} public string name {get;set;} public string kind {get;set;}="directory";
  public long allocated {get;set;} public long apparent {get;set;} public long files {get;set;} public long directories {get;set;}
  public bool incomplete {get;set;} public string issue {get;set;} public long mtime {get;set;} public string scan_path {get;set;}
 }
 sealed class Scan {
  public string root,scope,user,principal;public bool admin;public long max,visited,errors,next,symlinks,hardlinks,skipped_mounts=0;public int seconds;
  public Stopwatch watch=Stopwatch.StartNew();public string reason="";
  public HashSet<string> links=new HashSet<string>();public volatile bool cancelled, pauseRequested;public bool paused;public long lastProgress;public double completedWork;public bool sensitiveAuthorized;
  public string grouping, owner_sid;
  public Dictionary<string,string> localAccounts = new Dictionary<string,string>();
  Node Owner(string sid){
   string label;
   return Summary(sid,localAccounts.TryGetValue(sid,out label)?label+" (SID "+sid+")":sid,ownerRoot.id);
  }
  bool ByOwner => grouping=="users";
  Node ownerRoot;
  string driveRoot;
  readonly Dictionary<string,Node> aggregate=new Dictionary<string,Node>();
  readonly HashSet<Node> changed=new HashSet<Node>();
  Node Summary(string key,string name,long? parent){
   if(aggregate.TryGetValue(key,out var existing))return existing;
   if(aggregate.Count>=65536){reason="memory_limit";throw new InvalidOperationException();}
   var node=new Node{id=next++,parent=parent,name=name,incomplete=true};
   aggregate.Add(key,node);
   Emit(new{type="entries",nodes=new[]{node}});
   return node;
  }
  void Account(string sid,Standard data,bool directory){
   if(!ByOwner || (owner_sid!=null && sid!=owner_sid))return;
   var owner=Owner(sid);
   var disk=Summary(sid+"|"+driveRoot,driveRoot,owner.id);
   foreach(var row in new[]{ownerRoot,owner,disk}){
    row.allocated+=Math.Max(0,data.allocation);row.apparent+=Math.Max(0,data.end);
    if(directory)row.directories++;else row.files++;
    changed.Add(row);
   }
  }
  void Flush(IEnumerable<Node> rows,bool incomplete){
   var batch=new List<Node>(128);
   foreach(var row in rows){
    row.incomplete=incomplete;batch.Add(row);
    if(batch.Count==128){Emit(new{type="entries",nodes=batch});batch.Clear();}
   }
   if(batch.Count>0)Emit(new{type="entries",nodes=batch});
   changed.Clear();
  }
  void Emit(object value){Console.WriteLine(JsonSerializer.Serialize(value));Console.Out.Flush();}
  public bool Check(){
   while(pauseRequested&&!cancelled){
    if(!paused){watch.Stop();paused=true;Emit(new{type="control",paused=true});}
    System.Threading.Thread.Sleep(100);
   }
   if(paused&&!cancelled){watch.Start();paused=false;Emit(new{type="control",paused=false});}
   if(reason!="")return false;
   if(cancelled){reason="cancelled";return false;}
   if(seconds>0&&watch.Elapsed.TotalSeconds>=seconds){reason="time_limit";return false;}
   if(max>0&&visited>=max){reason="entry_limit";return false;}return true;
  }
  void Publish(Node node){if(!ByOwner)Emit(new{type="entries",nodes=new[]{node}});}
  void Progress(){if(watch.ElapsedMilliseconds-lastProgress>1000){lastProgress=watch.ElapsedMilliseconds;if(ByOwner)Flush(changed,true);Emit(new{type="progress",visited,errors,estimated_percent=Math.Min(99.9,completedWork*100),elapsed_seconds=watch.Elapsed.TotalSeconds});System.Threading.Thread.Sleep(1);}}
  bool Metadata(string path,string boundary,out Standard data,out string identity,out string sid){
   data=default;identity=null;sid=null;
   using(var handle=CreateFileW(path,ByOwner?0x20080u:128u,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero)){
    if(handle.IsInvalid)return false;
    Attributes attrs;if(!GetFileInformationByHandleEx(handle,9,out attrs,(uint)Marshal.SizeOf<Attributes>()) || (attrs.flags&0x400)!=0)return false;
    var final=new System.Text.StringBuilder(32768);
    if(GetFinalPathNameByHandleW(handle,final,32768,0)==0)return false;
    string canonical=final.ToString();if(canonical.StartsWith(@"\\?\"))canonical=canonical.Substring(4);
    string actual=canonical.Replace('\\','/').TrimEnd('/');
    string expected=Path.GetFullPath(path).Replace('\\','/').TrimEnd('/');
    if(!actual.Equals(expected,StringComparison.OrdinalIgnoreCase))return false;
    if(!actual.Equals(boundary,StringComparison.OrdinalIgnoreCase)&&!actual.StartsWith(boundary+"/",StringComparison.OrdinalIgnoreCase))return false;
    if(!GetFileInformationByHandleEx(handle,1,out data,(uint)Marshal.SizeOf<Standard>()))return false;
    if(ByOwner){sid=OwnerSid(handle);if(sid==null)return false;}
    if(data.links>1){Identity id;if(!GetFileInformationByHandleEx(handle,18,out id,(uint)Marshal.SizeOf<Identity>()))return false;identity=id.volume+":"+id.id;}
    return true;
   }
  }
  public Node Walk(string path,string name,long? parent,int depth,string boundary,string scanPath=null,double start=0,double weight=1){
   var node=new Node{id=ByOwner?-1:next++,parent=parent,name=name,scan_path=scanPath};visited++;Publish(node);
   try{
    var dir=new DirectoryInfo(path);
    if((dir.Attributes&FileAttributes.ReparsePoint)!=0){node.issue="reparse_point";node.incomplete=true;return node;}
    Standard meta;string ident,sid;if(!Metadata(path,boundary,out meta,out ident,out sid)){node.issue="unreadable";node.incomplete=true;errors++;return node;}
    Account(sid,meta,true);
    node.allocated=Math.Max(0,meta.allocation);node.apparent=Math.Max(0,meta.end);node.mtime=new DateTimeOffset(dir.LastWriteTimeUtc).ToUnixTimeSeconds();
    if(depth>=64){node.issue="depth_limit";node.incomplete=true;return node;}
    long count=0,index=0;
    foreach(var ignored in dir.EnumerateFileSystemInfos()){if(!Check()){node.incomplete=true;return node;}count++;if(count%256==0)Progress();}
    double step=weight/(count+1);
    foreach(var entry in dir.EnumerateFileSystemInfos()){
     if(!Check()){node.incomplete=true;break;}Progress();
     double entryStart=start+index++*step;
     try{
      if((entry.Attributes&FileAttributes.ReparsePoint)!=0){visited++;symlinks++;node.incomplete=true;continue;}
      if((entry.Attributes&FileAttributes.Directory)!=0){
       var child=Walk(entry.FullName,entry.Name,node.id,depth+1,boundary,null,entryStart,step);
       node.allocated+=child.allocated;node.apparent+=child.apparent;node.files+=child.files;node.directories+=child.directories+1;node.incomplete|=child.incomplete;
      }else{
       visited++;Standard file;string key;if(!Metadata(entry.FullName,boundary,out file,out key,out sid)){errors++;node.incomplete=true;continue;}
       node.files++;if(key!=null&&links.Count>=1000000){reason="memory_limit";node.incomplete=true;break;}
       if(key==null||links.Add(key)){Account(sid,file,false);node.allocated+=Math.Max(0,file.allocation);node.apparent+=Math.Max(0,file.end);}else{hardlinks++;}
      }
     }catch{errors++;node.incomplete=true;}
     finally{if(reason=="")completedWork=Math.Max(completedWork,Math.Min(start+weight,entryStart+step));}
    }
   }catch{errors++;node.incomplete=true;node.issue="unreadable";}
   finally{if(reason=="")completedWork=Math.Max(completedWork,start+weight);Publish(node);}
   return node;
  }
  static bool Sensitive(string path,string scanScope){
   if(scanScope=="all_local")return true;
   var parts=path.Replace('\\','/').Substring(3).Split(new[]{'/'},StringSplitOptions.RemoveEmptyEntries);
   if(parts.Length<=1)return true;
   string first=parts[0].ToLowerInvariant();
   return new HashSet<string>{"windows","program files","program files (x86)","programdata","system volume information","recovery","$recycle.bin"}.Contains(first);
  }
  public void Run(){
   if(!sensitiveAuthorized&&Sensitive(root,scope))throw new Exception("Administrator review required");
   var id=WindowsIdentity.GetCurrent();user=id.Name;principal=id.User.Value;admin=new WindowsPrincipal(id).IsInRole(WindowsBuiltInRole.Administrator);
   Task.Run(()=>{while(true){int c=Console.In.Read();if(c==112)pauseRequested=true;else if(c==114)pauseRequested=false;else{cancelled=true;break;}}});
   Emit(new{type="metadata",root,scope,grouping,owner_sid,uid=uint.MaxValue,username=user,platform="windows",native_id=principal,administrator=admin});
   if(ByOwner){ownerRoot=Summary("",root,null);if(owner_sid!=null)Owner(owner_sid);}
   Node top;var filesystems=new List<object>();
   if(scope=="all_local"){
    top=new Node{id=ByOwner?-1:next++,name=root};visited++;Publish(top);
    var targets=new List<DriveInfo>();foreach(var item in DriveInfo.GetDrives())if(item.DriveType==DriveType.Fixed&&item.IsReady)targets.Add(item);
    int targetIndex=0;foreach(var drive in targets){
     if(!Check()){top.incomplete=true;break;}
     if(drive.DriveType!=DriveType.Fixed||!drive.IsReady)continue;
     string path=drive.RootDirectory.FullName;string name=path.Replace('\\','/');
     driveRoot=name;
     var child=Walk(path,name,top.id,0,name.TrimEnd('/'),name,(double)targetIndex++/targets.Count,1.0/targets.Count);
     top.allocated+=child.allocated;top.apparent+=child.apparent;top.files+=child.files;top.directories+=child.directories+1;top.incomplete|=child.incomplete;
     if(!ByOwner)filesystems.Add(new{id=child.id,path=name,filesystem=drive.DriveFormat,incomplete=child.incomplete});
    }
    Publish(top);
   }else{
    string path=Path.GetFullPath(root);var drive=new DriveInfo(Path.GetPathRoot(path));
    if(drive.DriveType!=DriveType.Fixed||!drive.IsReady)throw new Exception("Local fixed drive required");
    var part=new DirectoryInfo(path);
    while(part!=null){if((part.Attributes&FileAttributes.ReparsePoint)!=0)throw new Exception("Reparse point refused");part=part.Parent;}
    driveRoot=drive.Name.Replace((char)92,'/');
    top=Walk(path,root,null,0,path.Replace('\\','/').TrimEnd('/'));
   }
   if(ByOwner){Flush(aggregate.Values,top.incomplete || reason!="");top=ownerRoot;}
   Emit(new{type="result",root,scope,grouping,owner_sid,uid=uint.MaxValue,username=user,platform="windows",native_id=principal,administrator=admin,
    status=reason=="cancelled"?"cancelled":reason!=""||top.incomplete?"partial":"complete",reason=reason!=""?reason:top.incomplete?"unreadable_entries":"",
    estimated_percent=reason==""&&!top.incomplete?100:Math.Min(99.9,completedWork*100),elapsed_seconds=watch.Elapsed.TotalSeconds,filesystem=scope=="all_local"?"multiple":new DriveInfo(Path.GetPathRoot(root)).DriveFormat,
    filesystems,visited,errors,symlinks,hardlinks,skipped_mounts,detail_level=ByOwner?"users":"directories",saved_directories=next,paged=true,nodes=new[]{top}});
  }
 }
 public static void Run(string root,string scope,string mode,int seconds,long max,bool approvedSensitive,string grouping,string ownerSid,Dictionary<string,string> localAccounts){
  bool admin=new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator);
  if(admin!=(mode=="full"))throw new Exception("Actual Windows privilege differs from scan mode");
  // Background mode also lowers I/O and memory priority; CPU Idle alone does not.
  using(var process=Process.GetCurrentProcess()){
   process.PriorityClass=ProcessPriorityClass.Idle;
   if(!SetPriorityClass(process.Handle,0x00100000))
    throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(),"Cannot lower scan resource priorities");
  }
  if(!string.IsNullOrEmpty(ownerSid) && (grouping!="users" || new SecurityIdentifier(ownerSid).Value!=ownerSid))throw new ArgumentException("Invalid owner SID");
  new Scan{localAccounts=localAccounts,grouping=string.IsNullOrEmpty(grouping)?"directory":grouping,owner_sid=string.IsNullOrEmpty(ownerSid)?null:ownerSid,root=root,scope=scope,seconds=seconds,max=max,sensitiveAuthorized=approvedSensitive}.Run();
 }
}
'@
try {
 $localAccounts=[Collections.Generic.Dictionary[string,string]]::new()
 if($request.grouping -eq 'users'){
    foreach($account in @(Get-LocalUser -ErrorAction SilentlyContinue) + @(Get-LocalGroup -ErrorAction SilentlyContinue)){
        $localAccounts[$account.SID.Value]=$account.Name
    }
 }
 Add-Type -TypeDefinition $source
 [EasyManageWindowsScan]::Run($request.path,$request.scope,$request.mode,[int]$request.seconds,[long]$request.max_entries,[bool]$request.approved_sensitive,[string]$request.grouping,[string]$request.owner_sid,$localAccounts)
} catch {[Console]::Error.WriteLine('Windows metadata scan failed or was refused; no source files changed');exit 1}
