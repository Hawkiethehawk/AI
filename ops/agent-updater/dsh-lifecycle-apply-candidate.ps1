param([ValidateSet('Status','Stop','Start')][string]$Action = 'Status', [string]$ExpectedPidsCsv = '')
$ErrorActionPreference = 'Stop'
$taskExe = 'E:\dsh\DeepSeek Harness.exe'
. (Join-Path $PSScriptRoot 'dsh-process-safety.ps1')
. (Join-Path $PSScriptRoot 'dsh-session-decision-candidate.ps1')
function Get-DesktopMain {
    $taskCandidates = @(Get-CimInstance Win32_Process -Filter "name='DeepSeek Harness.exe'" -ErrorAction Stop)
    @(Select-VerifiedDshMain -Processes $taskCandidates -ExpectedExecutable $taskExe)
}
$taskNative = @'
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class DshLifecycle {
  [StructLayout(LayoutKind.Sequential)] public struct UniqueProcess { public uint pid; public System.Runtime.InteropServices.ComTypes.FILETIME start; }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint nFiles, string[] files, uint nApps, UniqueProcess[] apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] static extern int RmShutdown(uint session, uint flags, IntPtr callback);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
  public static int CloseGracefully(int pid) {
    uint session; int result=RmStartSession(out session,0,new StringBuilder(64)); if(result!=0) return result;
    try {
      long start=Process.GetProcessById(pid).StartTime.ToFileTime();
      var app=new UniqueProcess { pid=(uint)pid, start=new System.Runtime.InteropServices.ComTypes.FILETIME { dwLowDateTime=(int)start, dwHighDateTime=(int)(start>>32) } };
      result=RmRegisterResources(session,0,null,1,new[]{app},0,null);
      return result==0 ? RmShutdown(session,0,IntPtr.Zero) : result;
    } finally { RmEndSession(session); }
  }
  delegate bool EnumProc(IntPtr window, IntPtr unused);
  delegate void WinEventProc(IntPtr hook,uint eventId,IntPtr window,int objectId,int childId,uint thread,uint time);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback,IntPtr data);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr window,int mode);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint first,uint last,IntPtr module,WinEventProc callback,uint pid,uint thread,uint flags);
  [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
  [StructLayout(LayoutKind.Sequential)] struct Msg { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int x,y; public uint priv; }
  [DllImport("user32.dll")] static extern bool PeekMessage(out Msg msg,IntPtr window,uint first,uint last,uint remove);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref Msg msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessage(ref Msg msg);
  static int tracked;
  static bool Owns(IntPtr window) { uint pid; GetWindowThreadProcessId(window,out pid); return pid==tracked; }
  static void HideAll() { EnumWindows((w,d)=>{if(Owns(w)) ShowWindow(w,0); return true;},IntPtr.Zero); }
  public static int VisibleWindows(int pid) { tracked=pid; int count=0; EnumWindows((w,d)=>{if(Owns(w)&&IsWindowVisible(w))count++; return true;},IntPtr.Zero); return count; }
  public static void GuardHidden(int pid,int milliseconds) {
    tracked=pid;
    WinEventProc callback=(h,e,w,o,c,t,ms)=>{if(o==0 && Owns(w))ShowWindow(w,0);};
    IntPtr hook=SetWinEventHook(0x8002,0x8002,IntPtr.Zero,callback,(uint)pid,0,0);
    try {
      var watch=Stopwatch.StartNew();
      while(watch.ElapsedMilliseconds<milliseconds) {
        HideAll(); Msg message; while(PeekMessage(out message,IntPtr.Zero,0,0,1)){TranslateMessage(ref message);DispatchMessage(ref message);} Thread.Sleep(20);
      }
      HideAll();
    } finally {if(hook!=IntPtr.Zero)UnhookWinEvent(hook);GC.KeepAlive(callback);}
  }
}
'@
Add-Type -TypeDefinition $taskNative
$taskMain = @(Get-DesktopMain)
if ($Action -eq 'Stop') { throw 'Stop disabled: exact process creation identity and independent recovery are not verified' }
if ($Action -eq 'Start') {
    $taskExisting = @(Get-CimInstance Win32_Process -Filter "name='DeepSeek Harness.exe'" -ErrorAction Stop)
    # Validate all candidate identities before using command-line classification.
    $null = @(Select-VerifiedDshMain -Processes $taskExisting -ExpectedExecutable $taskExe)
    $taskExistingHosts = @($taskExisting | Where-Object { $_.ExecutablePath -eq $taskExe -and $_.CommandLine -match 'dsh-desktop-host.+lib[\\/]index\.js' })
    if (-not (Test-DshStartPermit -Main $taskMain -Hosts $taskExistingHosts)) {
        @{action='start'; ready=$false; sessionAppeared=$true; preserved=$true} | ConvertTo-Json -Depth 4 -Compress
        exit 1
    }
    if (-not $taskMain.Count) {
        $taskEnv = @{ELECTRON_RUN_AS_NODE=$null; CI=$null; NODE_OPTIONS=$null}
        $taskLogDir = if ($env:AGENT_UPDATER_RUN_DIR) { $env:AGENT_UPDATER_RUN_DIR } else { Join-Path $PSScriptRoot 'state/dsh' }
        $taskProcess = Start-Process -FilePath $taskExe -WorkingDirectory 'E:\dsh' -WindowStyle Hidden -Environment $taskEnv -PassThru -RedirectStandardOutput (Join-Path $taskLogDir 'desktop-start.stdout.log') -RedirectStandardError (Join-Path $taskLogDir 'desktop-start.stderr.log')
        $taskWaitPid = [int]$taskProcess.Id
    }

    # DSH may initialize its backend after the GUI process exists. Keep the
    # window hidden while polling the same readiness signals used below.
    $taskDeadline = [DateTime]::UtcNow.AddSeconds(90)
    do {
        $taskMain = @(Get-DesktopMain)
        if (-not (Test-DshOnlyOwnedMain -Main $taskMain -OwnedPid $taskWaitPid)) {
            @{action='start'; ready=$false; sessionAppeared=$true; preserved=$true; ownedPid=$taskWaitPid} | ConvertTo-Json -Depth 4 -Compress
            exit 1
        }
        if (Get-Process -Id $taskWaitPid -ErrorAction SilentlyContinue) {
            [DshLifecycle]::GuardHidden($taskWaitPid, 500)
        }
        $taskMain = @(Get-DesktopMain)
        $taskAll = @(Get-CimInstance Win32_Process -Filter "name='DeepSeek Harness.exe'")
        $taskHosts = @($taskAll | Where-Object {$_.CommandLine -match 'dsh-desktop-host.+lib[\\/]index\.js'})
        $taskRenderers = @($taskAll | Where-Object {$_.CommandLine -match '--type=renderer'})
        $taskPorts = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -in $taskHosts.ProcessId} | Select-Object -ExpandProperty LocalPort -Unique)
        $taskVisible = 0
        foreach ($taskProcess in $taskMain) { $taskVisible += [DshLifecycle]::VisibleWindows([int]$taskProcess.ProcessId) }
        $taskReady = $taskMain.Count -gt 0 -and $taskHosts.Count -gt 0 -and $taskRenderers.Count -gt 0 -and $taskPorts.Count -gt 0
        if ($taskReady -and $taskVisible -eq 0) { break }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $taskDeadline)
}
$taskAll = @(Get-CimInstance Win32_Process -Filter "name='DeepSeek Harness.exe'")
$taskHosts = @($taskAll | Where-Object {$_.CommandLine -match 'dsh-desktop-host.+lib[\\/]index\.js'})
$taskRenderers = @($taskAll | Where-Object {$_.CommandLine -match '--type=renderer'})
$taskPorts = @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object {$_.OwningProcess -in $taskHosts.ProcessId} | Select-Object -ExpandProperty LocalPort -Unique)
$taskVisible = 0
foreach ($taskProcess in $taskMain) { $taskVisible += [DshLifecycle]::VisibleWindows([int]$taskProcess.ProcessId) }
$taskReady = $taskMain.Count -gt 0 -and $taskHosts.Count -gt 0 -and $taskRenderers.Count -gt 0 -and $taskPorts.Count -gt 0
@{action=$Action.ToLower(); running=($taskMain.Count -gt 0); ready=$taskReady; pids=@($taskMain | ForEach-Object { [int]$_.ProcessId }); hostPids=@($taskHosts | ForEach-Object { [int]$_.ProcessId }); listeningPorts=$taskPorts; visibleWindows=$taskVisible; hidden=($taskVisible -eq 0)} | ConvertTo-Json -Depth 4 -Compress
if ($Action -eq 'Start' -and (-not $taskReady -or $taskVisible -gt 0)) { exit 1 }
