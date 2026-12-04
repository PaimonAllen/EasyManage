# PowerShell 7. The fixed executable is the DiskSpd shipped with CrystalDiskMark 8.0.5.
$ErrorActionPreference = 'Stop'
function Send-Event($fields) { [Console]::WriteLine(($fields | ConvertTo-Json -Compress)) }
function Check-Stop {
    if ([BenchmarkGuard]::Disconnected) { throw 'cancelled' }
    if ($timer.Elapsed.TotalSeconds -ge 180) { throw 'timeout' }
}
$reason = 'io'
$released = $true
$owned = $false
$stream = $null
$mapping = $null
$child = $null
$mutex = $null
$ownsMutex = $false
try {
    $line = [Console]::ReadLine()
    if (-not $line.StartsWith('EMB1 ')) { throw 'engine' }
    $cfg = $line.Substring(5) | ConvertFrom-Json
    $drive = [IO.DriveInfo]::new([string]$cfg.mount)
    if ($cfg.mount -notmatch '^[A-Za-z]:[\\/]$' -or !$drive.IsReady -or $drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -notin @('NTFS','ReFS')) { throw 'target' }
    if ($drive.AvailableFreeSpace -lt (([long]$cfg.size_mib + 2048) * 1MB)) { throw 'space' }
    Add-Type -TypeDefinition @"
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
public static class BenchmarkGuard {
    public static volatile bool Disconnected;
    public static void Watch() {
        new Thread(() => { try { while (Console.Read() >= 0) {} } finally { Disconnected = true; } }) { IsBackground = true }.Start();
    }
    [StructLayout(LayoutKind.Sequential)] struct SA { public int size; public IntPtr descriptor; public int inherit; }
    [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint rev, out IntPtr desc, IntPtr length);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateDirectory(string path, ref SA security);
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool MoveFileEx(string path, string destination, uint flags);
    public static bool CreatePrivate(string path, bool allowExisting) {
        IntPtr desc;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor("D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)", 1, out desc, IntPtr.Zero)) throw new IOException();
        try {
            var attrs = new SA { size=Marshal.SizeOf(typeof(SA)), descriptor=desc };
            if (CreateDirectory(path, ref attrs)) return true;
            if (allowExisting && Marshal.GetLastWin32Error() == 183) return false;
            throw new IOException();
        } finally { LocalFree(desc); }
    }
    public static void AtBoot(string path) { if (!MoveFileEx(path, null, 4)) throw new IOException(); }
}
"@
    [BenchmarkGuard]::Watch()
    [Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'Idle'
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $mutex = [Threading.Mutex]::new($false,'Global\EasyManageDiskBenchmarkV1')
    try { $ownsMutex = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
    if (!$ownsMutex) { throw 'busy' }
    # A stable private parent prevents re-use of scheduled cleanup paths by
    # other accounts after a normally completed run removes its GUID folder.
    $privateRoot = [IO.Path]::Combine($drive.RootDirectory.FullName,'.EasyManage-DiskBenchmark')
    if (![BenchmarkGuard]::CreatePrivate($privateRoot,$true)) {
        $parent = [IO.DirectoryInfo]::new($privateRoot)
        if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'target' }
        $acl = [IO.FileSystemAclExtensions]::GetAccessControl($parent)
        $sidType = [Security.Principal.SecurityIdentifier]
        $trusted = @('S-1-5-18','S-1-5-32-544')
        if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -notin ($trusted + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) { throw 'target' }
        foreach ($rule in $acl.GetAccessRules($true,$true,$sidType)) {
            if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin $trusted) { throw 'target' }
        }
    }
    $dir = [IO.Path]::Combine($privateRoot,[Guid]::NewGuid().ToString('N'))
    $test = [IO.Path]::Combine($dir, 'test.bin')
    $exe = [IO.Path]::Combine($dir, 'diskspd.exe')
    [void][BenchmarkGuard]::CreatePrivate($dir,$false)
    $owned = $true
    $stream = [IO.FileStream]::new($test,'CreateNew','ReadWrite','ReadWrite')
    [IO.File]::Open($exe,'CreateNew').Dispose()
    # Register only these newly created empty objects, before allocating test data.
    foreach ($path in @($test,$exe,$dir)) { [BenchmarkGuard]::AtBoot($path) }
    # The independent guard survives an SSH worker termination. Its private pipes
    # do not hold the SSH channel open. The boot disposition also covers power loss.
    $guardSource = @'
$dir = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__DIR__'))
try {
    $owner = [Diagnostics.Process]::GetProcessById(__PID__)
    if ($owner.StartTime.ToUniversalTime().Ticks -eq __START__) {
        while ([IO.Directory]::Exists($dir) -and !$owner.WaitForExit(1000)) {}
    }
} catch {}
for ($i=0; $i -lt 60 -and [IO.Directory]::Exists($dir); $i++) {
    try {
        [IO.File]::Delete([IO.Path]::Combine($dir,'test.bin'))
        [IO.File]::Delete([IO.Path]::Combine($dir,'diskspd.exe'))
        [IO.Directory]::Delete($dir)
    } catch { Start-Sleep -Milliseconds 500 }
}
'@
    $ownerProcess = [Diagnostics.Process]::GetCurrentProcess()
    $guardSource = $guardSource.Replace('__DIR__',[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($dir))).Replace('__PID__',[string]$PID).Replace('__START__',[string]$ownerProcess.StartTime.ToUniversalTime().Ticks)
    $info = [Diagnostics.ProcessStartInfo]::new([IO.Path]::Combine($PSHOME,'pwsh.exe'))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
    foreach ($arg in @('-NoProfile','-NonInteractive','-EncodedCommand',[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($guardSource)))) { $info.ArgumentList.Add($arg) }
    $guard = [Diagnostics.Process]::Start($info)
    $guard.StandardInput.Close()
    $guard.Dispose()
    $compressed = [IO.MemoryStream]::new([Convert]::FromBase64String($cfg.engine))
    $gzip = $binary = $null
    try {
        # Select the CompressionMode overload explicitly on PowerShell 7.
        $gzip = [IO.Compression.GZipStream]::new($compressed,[IO.Compression.CompressionMode]::Decompress)
        $binary = [IO.File]::Open($exe,'Open','Write','None')
        $gzip.CopyTo($binary)
    } finally {
        if ($null -ne $binary) { $binary.Dispose() }
        if ($null -ne $gzip) { $gzip.Dispose() }
        $compressed.Dispose()
    }
    $buf = [byte[]]::new(1MB)
    for ($i=0; $i -lt $cfg.size_mib; $i++) {
        Check-Stop
        [Security.Cryptography.RandomNumberGenerator]::Fill($buf)
        $stream.Write($buf,0,$buf.Length)
    }
    $stream.Flush($true)
    $mapping = [IO.MemoryMappedFiles.MemoryMappedFile]::CreateNew(('CrystalDiskMark{0:X8}' -f $PID),8)
    for ($row=0; $row -lt $cfg.profiles.Count; $row++) {
        if ($null -ne $cfg.row -and $row -ne $cfg.row) { continue }
        $profile = $cfg.profiles[$row]
        foreach ($direction in @('read','write')) {
            for ($round=1; $round -le $cfg.rounds; $round++) {
                Check-Stop
                $fields = @{event='phase';row=$row;direction=$direction;round=$round}
                Send-Event $fields
                $proc = [Diagnostics.ProcessStartInfo]::new($exe)
                $proc.UseShellExecute = $false
                $proc.CreateNoWindow = $true
                $proc.RedirectStandardOutput = $proc.RedirectStandardError = $true
                foreach ($arg in @("-b$($profile.kib)K","-o$($profile.queue)","-t$($profile.threads)",'-W0','-S','-d2','-L',"-A$PID")) { $proc.ArgumentList.Add($arg) }
                if ($profile.random) { $proc.ArgumentList.Add('-r') }
                if ($direction -eq 'read') { $proc.ArgumentList.Add('-w0') }
                else { $proc.ArgumentList.Add('-w100'); $proc.ArgumentList.Add("-Z$($profile.kib)K") }
                $proc.ArgumentList.Add($test)
                $child = [Diagnostics.Process]::Start($proc)
                $stdout = $child.StandardOutput.ReadToEndAsync()
                $stderr = $child.StandardError.ReadToEndAsync()
                while (!$child.WaitForExit(100)) { Check-Stop }
                $exitCode = $child.ExitCode
                $null = $stdout.GetAwaiter().GetResult()
                $errors = $stderr.GetAwaiter().GetResult()
                $child.Dispose()
                $child = $null
                if ($exitCode -le 1 -or $errors -match '(?i)error generating I/O requests') { throw 'engine' }
                $fields.event = 'sample'
                $fields.mb_s = $exitCode / 10000.0
                Send-Event $fields
            }
        }
    }
    $reason = 'complete'
} catch {
    if ($_.Exception.Message -in @('cancelled','timeout','space','target','engine','busy')) { $reason = $_.Exception.Message }
} finally {
    if ($null -ne $child) {
        try { if (!$child.HasExited) { $child.Kill($true) }; $child.WaitForExit() } finally { $child.Dispose() }
    }
    if ($null -ne $mapping) { $mapping.Dispose() }
    if ($null -ne $stream) { $stream.Dispose() }
    if ($owned) {
        try { [IO.File]::Delete($test); [IO.File]::Delete($exe); [IO.Directory]::Delete($dir) }
        catch { $released = $false; $reason = 'cleanup' }
    }
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    if ($null -ne $mutex) { $mutex.Dispose() }
    Send-Event @{event='done';reason=$reason;released=$released}
}
