$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$out = @{}
$issues = [Collections.Generic.List[object]]::new()
function Section([string]$name, [scriptblock]$body) {
    try { $result = & $body; if($name -in @('users','proxy','diskio','sockets')) { $out[$name]=@($result) } else { $out[$name]=$result } } catch { $issues.Add(@{component=$name;message='Windows observation unavailable or access denied; cached timestamp retained'}) }
}
if ($request.identity) { Section 'identity' {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    @{platform='windows';principal=$id.User.Value;username=$id.Name;administrator=([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator);capabilities=@('metrics','users','software','network','permissions','terminal','service','disk_space')}
} }
if ($request.users) { Section 'users' {
    $groups = @{}
    $adminSids=[Collections.Generic.HashSet[string]]::new()
    foreach ($g in @(Get-LocalGroup)) {
        foreach ($m in @(Get-LocalGroupMember -Group $g.Name -ErrorAction Stop)) {
            if (!$groups.ContainsKey($m.SID.Value)) { $groups[$m.SID.Value]=[Collections.Generic.List[string]]::new() }
            $groups[$m.SID.Value].Add($g.Name)
            if($g.SID.Value -eq 'S-1-5-32-544'){[void]$adminSids.Add($m.SID.Value)}
        }
    }
    $sessionCounts=@{};$sessionsKnown=$true
    try {
        foreach($session in @(Get-CimInstance Win32_LogonSession -Filter 'LogonType = 2 OR LogonType = 10 OR LogonType = 11')) {
            foreach($account in @(Get-CimAssociatedInstance -InputObject $session -ResultClassName Win32_Account)) {if($account.SID){$sessionCounts[$account.SID]=1+[int]$sessionCounts[$account.SID]}}
        }
    }catch{$sessionsKnown=$false;$issues.Add(@{component='users_sessions';message='Windows interactive logon observations unavailable'})}
    $counts=@{};$countsKnown=$false
    if(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)){
        try{foreach($process in Get-Process -IncludeUserName){if($process.UserName){$counts[$process.UserName]++}};$countsKnown=$true}catch{}
    }
    $profiles=@{};foreach($profile in @(Get-CimInstance Win32_UserProfile)){$profiles[$profile.SID]=$profile.LocalPath}
    @((Get-LocalUser) | ForEach-Object {
        $sid=$_.SID.Value
        @{administrator=$adminSids.Contains($sid);native_id=$sid;username=$_.Name;uid=[uint32]::MaxValue;gid=[uint32]::MaxValue;home=[string]$profiles[$sid];shell='pwsh';groups=@($groups[$sid] | Where-Object {$_});sessions=$(if($sessionsKnown){[uint32]$sessionCounts[$sid]}else{$null});session_sources=@('windows_logon');session_evidence=$null;process_count=$(if($countsKnown){[uint32]$counts["$env:COMPUTERNAME\$($_.Name)"]});locked=(!$_.Enabled);account_status=$(if($_.Enabled){'normal'}else{'restricted'})}
    })
} }
if ($request.network) { Section 'network' {
    $addresses=@(Get-NetIPAddress)
    $ipInterfaces=@(Get-NetIPInterface -AddressFamily IPv4 -ErrorAction SilentlyContinue)
    @{interfaces=@(Get-NetAdapter -IncludeHidden | ForEach-Object {
        $adapter=$_
        @{name=$adapter.Name;kind=$(if($adapter.InterfaceDescription -match 'Tailscale'){'tailscale'}elseif($adapter.InterfaceDescription -match 'ZeroTier'){'zerotier'}else{switch([int]$adapter.InterfaceType){24{'loopback'};71{'wifi'};131{'tunnel'};default{'ethernet'}}});state=$adapter.Status.ToString().ToLowerInvariant();addresses=@($addresses|Where-Object InterfaceIndex -EQ $adapter.ifIndex|ForEach-Object{"$($_.IPAddress)/$($_.PrefixLength)"});mac_address=$adapter.MacAddress;mtu=$($ipInterfaces|Where-Object InterfaceIndex -EQ $adapter.ifIndex|Select-Object -First 1 -ExpandProperty NlMtu);vlan_id=$(if($adapter.VlanID -gt 0 -and $adapter.VlanID -le 4094){$adapter.VlanID});master=$null;connection_name=$adapter.Name}
    });routes=@(Get-NetRoute | Where-Object {$_.State -ne 'Unreachable'} | Select-Object -First 2048 | ForEach-Object {@{destination=$_.DestinationPrefix;gateway=$_.NextHop;interface=$_.InterfaceAlias;metric=[uint32]$_.RouteMetric}})}
} }
if ($request.sockets) { Section 'sockets' {
    Get-CimInstance Win32_Processor | Where-Object {
        $_.DeviceID -match '^CPU[0-9]{1,5}$' -and $_.NumberOfLogicalProcessors -ge 1 -and $_.NumberOfLogicalProcessors -le 4096
    } | Select-Object -First 64 | ForEach-Object {
        @{id=[uint32]$_.DeviceID.Substring(3);model=[string]$_.Name;logical_cpus=$_.NumberOfLogicalProcessors
          physical_cores=$(if($_.NumberOfCores -gt 0 -and $_.NumberOfCores -le $_.NumberOfLogicalProcessors){$_.NumberOfCores})}
    }
} }
if ($request.temperatures) { Section 'temperatures' {
    $cpu=$null
    # Optional, already-running hardware sensor providers. ACPI zones do not identify CPU packages.
    foreach($provider in @('LibreHardwareMonitor','OpenHardwareMonitor')){
        $sensors=@(Get-CimInstance -Namespace "root/$provider" -ClassName Sensor -Filter "SensorType='Temperature'" -ErrorAction SilentlyContinue |
            Where-Object { $_.Identifier -match '^/(intelcpu|amdcpu)/\d+/temperature/' -and $_.Name -match '^CPU Package$|^Core \(Tctl/Tdie\)$' -and $_.Value -gt 0 -and $_.Value -le 150 })
        if($sensors.Count){$cpu=($sensors.Value | Measure-Object -Maximum).Maximum;break}
    }
    $ssds=@(Get-PhysicalDisk -ErrorAction SilentlyContinue | Where-Object { $_.MediaType -eq 'SSD' -and $_.DeviceId -match '^\d{1,12}$' } | Select-Object -First 128 | ForEach-Object {
        $disk=$_
        $temp=($disk | Get-StorageReliabilityCounter -ErrorAction SilentlyContinue).Temperature
        if($temp -gt 0 -and $temp -le 150){@{device="Disk $($disk.DeviceId)";temperature_celsius=$temp}}
    })
    @{collected_at=[DateTime]::UtcNow.ToString('o');cpu_celsius=$cpu;ssds=$ssds}
} }
if ($request.diskio) { Section 'diskio' {
 @(Get-CimInstance Win32_PerfRawData_PerfDisk_LogicalDisk | Where-Object Name -Match '^[A-Za-z]:$' | ForEach-Object {@{name=$_.Name;read=[uint64]$_.DiskReadBytesPersec;written=[uint64]$_.DiskWriteBytesPersec;timestamp=[uint64]$_.Timestamp_PerfTime;frequency=[uint64]$_.Frequency_PerfTime}})
} }
if ($request.storage) { Section 'storage' {
 # Match only a unique native disk identifier; missing media stays unknown.
 $physical=@();try{$physical=@(Get-PhysicalDisk -ErrorAction Stop)}catch{}
 @{block_devices=@(Get-Disk | ForEach-Object {
  $disk=$_
  $mediaMatches=@($physical|Where-Object {$disk.UniqueId -and $_.UniqueId -eq $disk.UniqueId})
  $rotational=$null
  if($mediaMatches.Count -eq 1){switch([string]$mediaMatches[0].MediaType){'SSD'{$rotational=$false};'HDD'{$rotational=$true}}}
  $children=@(Get-Partition -DiskNumber $disk.Number | ForEach-Object {
   $partition=$_;$volume=$partition|Get-Volume -ErrorAction SilentlyContinue
   $mounts=@($partition.AccessPaths|Where-Object {$_ -match '^[A-Za-z]:[\\/]'})
   $path=if($mounts.Count){$mounts[0]}else{$partition.AccessPaths|Select-Object -First 1}
   $type=if($partition.GptType -eq '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'){'EFI System Partition'}else{[string]$partition.Type}
   @{name="Disk $($disk.Number) partition $($partition.PartitionNumber)";path=$path;kind='part';size_bytes=[uint64]$partition.Size;filesystem=[string]$volume.FileSystemType;label=$volume.FileSystemLabel;mount_points=$mounts;model=$null;transport=$null;rotational=$null;removable=$null;read_only=$disk.IsReadOnly;partition_table=$null;partition_label=$type;start_bytes=[uint64]$partition.Offset;children=@()}
  })
  @{name="Disk $($disk.Number)";path=$disk.Path;kind='disk';size_bytes=[uint64]$disk.Size;filesystem=$null;label=$null;mount_points=@();model=$disk.FriendlyName;transport=$disk.BusType.ToString();rotational=$rotational;removable=$null;read_only=$disk.IsReadOnly;partition_table=$disk.PartitionStyle.ToString();partition_label=$null;start_bytes=$null;children=$children}
 })}
} }
if ($request.software -or $request.programming) {
    $paths=@('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*','HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*','HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*')
    $installed=@(Get-ItemProperty -Path $paths -ErrorAction SilentlyContinue | Where-Object DisplayName |
        Sort-Object DisplayName,DisplayVersion | Select-Object -First 10000 DisplayName,DisplayVersion,InstallLocation)
}
if ($request.software) { Section 'software' {
    # Registry metadata only: Win32_Product is deliberately never queried (MSI repair side effects).
    @{software_packages=@($installed | Select-Object DisplayName,DisplayVersion -Unique | ForEach-Object{@{name=$_.DisplayName;version=[string]$_.DisplayVersion}});running_services=@(Get-Service | Where-Object Status -EQ Running | ForEach-Object{@{name=$_.Name;state='running'}})}
} }
if ($request.hardware) { Section 'hardware' {
    @{collected_at=[DateTime]::UtcNow.ToString('o');processors=@(Get-CimInstance Win32_Processor|ForEach-Object{$_.Name});motherboard=@(Get-CimInstance Win32_BaseBoard|ForEach-Object{"$($_.Manufacturer) $($_.Product)"});memory=@(Get-CimInstance Win32_PhysicalMemory|ForEach-Object{"$($_.Manufacturer) $($_.PartNumber) $($_.Capacity) bytes $($_.Speed) MHz"});graphics=@(Get-CimInstance Win32_VideoController|ForEach-Object{$_.Name});displays=@(Get-CimInstance -Namespace root/wmi -ClassName WmiMonitorID -ErrorAction SilentlyContinue | Where-Object Active | ForEach-Object {
        if($_.UserFriendlyName){-join ($_.UserFriendlyName | Where-Object {$_ -gt 0} | ForEach-Object {[char]$_})}
    } | Where-Object {$_});disks=@(Get-CimInstance Win32_DiskDrive|ForEach-Object{"$($_.Model) $($_.Size) bytes"});audio=@(Get-CimInstance Win32_SoundDevice|ForEach-Object{$_.Name});network=@(Get-NetAdapter|ForEach-Object{$_.InterfaceDescription});notes=@('Only hardware metadata; serial numbers and machine secrets are not collected')}
} }
if ($request.permissions) { Section 'permissions' {
    $checks=[Collections.Generic.List[object]]::new()
    $base=$request.base
    if ($base) {
        $allowed=@('S-1-5-18','S-1-5-32-544',[Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
        $writeMask=[Security.AccessControl.FileSystemRights]'Write,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership'
        foreach($leaf in @('','bin','config','state','logs')){
            $path=if($leaf){Join-Path $base $leaf}else{$base}
            $status='unknown';$observation='Directory unavailable'
            try{
                $dir=Get-Item -LiteralPath $path -ErrorAction Stop
                if($dir.PSIsContainer -and !($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)){
                    $acl=Get-Acl -LiteralPath $path
                    $rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])
                    $broad=@($rules | Where-Object {$_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $allowed -and ($_.FileSystemRights -band $writeMask)})
                    $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
                    $status=if($broad.Count -or $owner -notin $allowed){'warning'}else{'ok'}
                    $observation="Owner: $owner; other write grants: $($broad.Count)"
                }
            }catch{}
            $checks.Add(@{category='windows_acl';title='Agent directory ACL';path=$path;status=$status
                observed=$observation;expected='Restricted owner and write grants';detail='NTFS owner and allow rules on the managed directory'})
        }
    }
    function Observe([string]$category,[string]$title,[string]$source,[scriptblock]$read){
        $value=$null
        try{$value=& $read}catch{}
        $status=if($value -isnot [bool]){'unknown'}elseif($value){'ok'}else{'warning'}
        $checks.Add(@{category=$category;title=$title;path=$source;status=$status
            observed=$(if($status -eq 'unknown'){'Unavailable'}elseif($value){'Enabled'}else{'Disabled'})
            expected='Enabled';detail='Read-only native configuration observation'})
    }
    Observe 'windows_firewall' 'Windows Firewall' 'Windows Firewall profiles' {
        $profiles=@(Get-NetFirewallProfile)
        if($profiles.Count){@($profiles|Where-Object {!$_.Enabled}).Count -eq 0}
    }
    Observe 'windows_security' 'User Account Control' 'EnableLUA' {
        $lua=Get-ItemPropertyValue -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -Name EnableLUA
        if($lua -in @(0,1)){$lua -eq 1}
    }
    Observe 'windows_security' 'Secure Boot' 'UEFI Secure Boot' { Confirm-SecureBootUEFI }
    Observe 'windows_security' 'Microsoft Defender real-time protection' 'Defender antivirus status' {
        (Get-MpComputerStatus).RealTimeProtectionEnabled
    }
    @{collected_at=[DateTime]::UtcNow.ToString('o');checks=$checks.ToArray();truncated=$false}
} }
# Resolve local installation metadata only. Never run discovered user tools or follow
# redirected profile directories into network shares.
if($request.programming -or $request.ai_tools){
    $fixed=@([IO.DriveInfo]::GetDrives() | Where-Object DriveType -EQ Fixed | ForEach-Object Name)
    $checked=@{}
    function Local-Directory([string]$path){
        if(!$path -or $path -notmatch '^[A-Za-z]:[\\/]'){return $false}
        if($checked.ContainsKey($path)){return $checked[$path]}
        try {
            $info=[IO.DirectoryInfo]::new($path)
            $valid=$info.Root.FullName -in $fixed -and (!$info.Parent -or (Local-Directory $info.Parent.FullName)) -and $info.Exists -and !($info.Attributes -band [IO.FileAttributes]::ReparsePoint)
        }catch{$valid=$false}
        $checked[$path]=$valid
        return $valid
    }
    $bins=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    function Add-Bin([string]$directory){if(Local-Directory $directory){[void]$bins.Add($directory)}}
    foreach($directory in @($env:PATH -split ';' | Select-Object -First 128)){Add-Bin $directory.Trim('"')}
    $profiles=@(Get-CimInstance Win32_UserProfile -ErrorAction SilentlyContinue | Where-Object { !$_.Special } | Select-Object -First 64)
    foreach($profile in $profiles){
        foreach($relative in @('.cargo\bin','.local\bin','AppData\Roaming\npm','AppData\Local\Programs\Ollama','AppData\Local\pnpm','miniconda3\Scripts','anaconda3\Scripts')){
            Add-Bin ([IO.Path]::Combine($profile.LocalPath,$relative))
        }
    }
    foreach($relative in @('Git\cmd','nodejs','CMake\bin','LLVM\bin','dotnet','Go\bin','PowerShell\7','NVIDIA Corporation\NVSMI')){
        Add-Bin (Join-Path $env:ProgramFiles $relative)
    }
    # Standard Python and Visual Studio compilers are often absent from the service PATH.
    foreach($profile in $profiles){
        $python=[IO.Path]::Combine($profile.LocalPath,'AppData\Local\Programs\Python')
        if(Local-Directory $python){
            foreach($version in Get-ChildItem -LiteralPath $python -Directory -Filter 'Python3*' -ErrorAction SilentlyContinue | Select-Object -First 12){
                Add-Bin $version.FullName
                Add-Bin ([IO.Path]::Combine($version.FullName,'Scripts'))
            }
        }
    }
    foreach($base in @($env:ProgramFiles,${env:ProgramFiles(x86)}) | Where-Object {$_}){
        $studio=Join-Path $base 'Microsoft Visual Studio'
        if(!(Local-Directory $studio)){continue}
        foreach($year in Get-ChildItem -LiteralPath $studio -Directory -ErrorAction SilentlyContinue | Select-Object -First 8){
            if(!(Local-Directory $year.FullName)){continue}
            foreach($edition in @('Community','Professional','Enterprise','BuildTools')){
                $install=[IO.Path]::Combine($year.FullName,$edition)
                Add-Bin ([IO.Path]::Combine($install,'MSBuild\Current\Bin'))
                $tools=[IO.Path]::Combine($install,'VC\Tools\MSVC')
                if(Local-Directory $tools){
                    foreach($version in Get-ChildItem -LiteralPath $tools -Directory -ErrorAction SilentlyContinue | Select-Object -First 12){
                        Add-Bin ([IO.Path]::Combine($version.FullName,'bin\Hostx64\x64'))
                        Add-Bin ([IO.Path]::Combine($version.FullName,'bin\Hostarm64\arm64'))
                    }
                }
            }
        }
    }
    foreach($family in @('MATLAB','NVIDIA GPU Computing Toolkit\CUDA','AMD\ROCm','Java')){
        $directory=Join-Path $env:ProgramFiles $family
        if(Local-Directory $directory){
            foreach($release in Get-ChildItem -LiteralPath $directory -Directory -ErrorAction SilentlyContinue | Select-Object -First 32 -ExpandProperty FullName){
                Add-Bin ([IO.Path]::Combine($release,'bin'))
            }
        }
    }
    function Tool-Paths([string]$name){
        foreach($directory in $bins){
            foreach($ext in @('.exe','.cmd','.bat')){
                $path=[IO.Path]::Combine($directory,$name+$ext)
                if([IO.File]::Exists($path)){ $path }
            }
        }
    }
}
if ($request.programming) { Section 'programming' {
    # Attribute package versions only to executables under one registered installation.
    $versions=@{}
    foreach($package in $installed){
        $root=([string]$package.InstallLocation).Trim('"').TrimEnd('\')
        if($root -notmatch '^[A-Za-z]:\\[^\\]+\\[^\\]+' -or !$package.DisplayVersion){continue}
        if($versions.ContainsKey($root)){$versions[$root]=$null}else{$versions[$root]=$package.DisplayVersion}
    }
    function Registered-Version([string[]]$paths){
        $known=$null
        foreach($path in $paths){
            $dir=[IO.Path]::GetDirectoryName($path)
            while($dir -and !$versions.ContainsKey($dir)){$dir=[IO.Path]::GetDirectoryName($dir)}
            if(!$dir -or !$versions[$dir] -or ($known -and $known -ne $versions[$dir])){return $null}
            $known=$versions[$dir]
        }
        return $known
    }
    $families=[ordered]@{
        'Rust'=@('cargo','rustc','rustup');'C/C++'=@('cl','gcc','g++','clang','clang++')
        'GPU'=@('nvidia-smi','rocminfo','rocm-smi','clinfo');'C++(GPU)'=@('nvcc','compute-sanitizer','hipcc','hipconfig','amdclang++')
        'MATLAB'=@('matlab','mex','mcc');'Python'=@('python','python3','pip','uv','conda')
        'JavaScript'=@('node','npm','pnpm','corepack');'Go'=@('go');'Java'=@('java','javac')
        '构建工具'=@('cmake','make','ninja','msbuild');'通用工具'=@('pwsh','git','git-lfs','dotnet')
    }
    $programming=foreach($family in $families.GetEnumerator()){
        foreach($name in $family.Value){
            $found=@(Tool-Paths $name | Sort-Object -Unique)
            @{name=$name;category=$family.Key;executable_paths=$found;package_version=(Registered-Version $found)}
        }
    }
    @{programming_tools=@($programming)}
} }
if ($request.ai_tools) { Section 'ai_tools' {
    $ai=[Collections.Generic.List[object]]::new()
    foreach ($name in @('codex','claude','gemini','ollama','aider','opencode')) {
        $paths=@(Tool-Paths $name | Sort-Object -Unique)
        $canReadOwners=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        $processes=if($canReadOwners){@(Get-Process -Name $name -IncludeUserName -ErrorAction SilentlyContinue)}else{@(Get-Process -Name $name -ErrorAction SilentlyContinue)}
        if($paths.Count -or $processes.Count){$ai.Add(@{name=$name;category='AI tools';executable_paths=$paths;processes=@($processes|ForEach-Object{@{pid=[uint32]$_.Id;uid=[uint32]::MaxValue;username=$(if($_.UserName){$_.UserName}else{'unknown'})}});service_units=@()})}
    }
    @{ai_tools=$ai.ToArray()}
} }
if ($request.proxy) { Section 'proxy' {
    $canReadOwners=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $observedProcesses=if($canReadOwners){Get-Process -IncludeUserName}else{Get-Process}
    $processes=@($observedProcesses|Where-Object ProcessName -Match '^(mihomo|clash|clash-verge|sing-box|v2ray|xray)$')
    $listeners=@(Get-NetTCPConnection -State Listen)
    @($processes|ForEach-Object {
        $proc=$_
        @{name=$proc.ProcessName;pid=[uint32]$proc.Id;username=$(if($proc.UserName){$proc.UserName}else{'unknown'});uid=[uint32]::MaxValue;listen_addresses=@($listeners|Where-Object OwningProcess -EQ $proc.Id|ForEach-Object{"$($_.LocalAddress):$($_.LocalPort)"})}
    })
} }
$out.issues=$issues.ToArray()
ConvertTo-Json -InputObject $out -Depth 12 -Compress
