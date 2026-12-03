# Isolated native Job Object experiment. Creates only its own dummy processes;
# it does not open DSH, register tasks, or read the real profile.
$ErrorActionPreference = 'Stop'
$workspace = [IO.Path]::GetFullPath('C:\Users\cy\Documents\Codex')
$root = Join-Path $workspace ('.dsh-job-fixture-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root -ErrorAction Stop | Out-Null
$oldTemp = $env:TEMP; $oldTmp = $env:TMP
try {
    $env:TEMP = $root; $env:TMP = $root
    $source = @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.ComponentModel;
using System.Threading;
public static class DshJobFixture {
  const uint CREATE_SUSPENDED=4, CREATE_NO_WINDOW=0x08000000, KILL_ON_CLOSE=0x2000;
  [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr Min, Max;
    public uint ActiveLimit; public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a,b,c,d,e,f; }
  [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT {
    public BASIC_LIMIT Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct STARTUPINFO {
    public uint cb; public string reserved, desktop, title; public uint x,y,xs,ys,xc,yc,fill,flags;
    public ushort show,cbReserved; public IntPtr reserved2,input,output,error;
  }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION {
    public IntPtr process,thread; public uint pid,tid;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int type, IntPtr data, uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int type, IntPtr data, uint size, out uint returned);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateProcess(string app, StringBuilder command, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO startup, out PROCESS_INFORMATION process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateProcess(IntPtr process, uint code);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32.dll", SetLastError=true)] static extern uint WaitForSingleObject(IntPtr handle, uint millis);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  static void Must(bool result, string step) { if (!result) throw new Win32Exception(Marshal.GetLastWin32Error(), step); }
  static uint[] Members(IntPtr job) {
    int bytes=8+IntPtr.Size*32; IntPtr p=Marshal.AllocHGlobal(bytes);
    try {
      uint returned; Must(QueryInformationJobObject(job,3,p,(uint)bytes,out returned),"query job");
      int count=Marshal.ReadInt32(p,4); if(count<0||count>32) throw new Exception("invalid fixture membership");
      var result=new uint[count]; for(int i=0;i<count;i++) result[i]=checked((uint)Marshal.ReadIntPtr(p,8+i*IntPtr.Size).ToInt64()); return result;
    } finally { Marshal.FreeHGlobal(p); }
  }
  public static string Run(string encoded) {
    IntPtr job=IntPtr.Zero, block=IntPtr.Zero; PROCESS_INFORMATION pi=new PROCESS_INFORMATION(); bool assigned=false;
    var handles=new System.Collections.Generic.List<IntPtr>();
    try {
      job=CreateJobObject(IntPtr.Zero,"Local\\codex-dsh-fixture-"+Guid.NewGuid().ToString("N"));
      if(job==IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(),"create job");
      var limits=new EXTENDED_LIMIT(); limits.Basic.Flags=KILL_ON_CLOSE;
      int size=Marshal.SizeOf(typeof(EXTENDED_LIMIT)); block=Marshal.AllocHGlobal(size); Marshal.StructureToPtr(limits,block,false);
      Must(SetInformationJobObject(job,9,block,(uint)size),"set kill-on-close");
      var si=new STARTUPINFO(); si.cb=(uint)Marshal.SizeOf(typeof(STARTUPINFO));
      var command=new StringBuilder("\"C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe\" -NoLogo -NoProfile -NonInteractive -EncodedCommand "+encoded);
      Must(CreateProcess(null,command,IntPtr.Zero,IntPtr.Zero,false,CREATE_SUSPENDED|CREATE_NO_WINDOW,IntPtr.Zero,null,ref si,out pi),"create suspended fixture");
      Must(AssignProcessToJobObject(job,pi.process),"assign fixture to job"); assigned=true;
      bool inJob; Must(IsProcessInJob(pi.process,job,out inJob),"check job membership"); if(!inJob)throw new Exception("fixture not assigned");
      if(ResumeThread(pi.thread)==0xffffffff)throw new Win32Exception(Marshal.GetLastWin32Error(),"resume fixture");
      uint[] members=null;
      for(int i=0;i<50;i++){ members=Members(job); if(members.Length>=2)break; Thread.Sleep(200); }
      if(members==null||members.Length<2)throw new Exception("fixture child did not inherit Job Object");
      foreach(uint pid in members){IntPtr h=OpenProcess(0x00100000,false,pid);if(h==IntPtr.Zero)throw new Win32Exception(Marshal.GetLastWin32Error(),"open own fixture child");handles.Add(h);}
      Must(CloseHandle(job),"close job");job=IntPtr.Zero;
      foreach(IntPtr h in handles)if(WaitForSingleObject(h,10000)!=0)throw new Exception("fixture Job member did not exit");
      return "SUSPENDED_ASSIGN=true CHILD_INHERITED=true KILL_ON_CLOSE=true MEMBERS="+members.Length;
    } finally {
      if(block!=IntPtr.Zero)Marshal.FreeHGlobal(block);
      if(job!=IntPtr.Zero)CloseHandle(job);
      if(pi.process!=IntPtr.Zero){if(!assigned)TerminateProcess(pi.process,1);CloseHandle(pi.process);}
      if(pi.thread!=IntPtr.Zero)CloseHandle(pi.thread);
      foreach(IntPtr h in handles)CloseHandle(h);
    }
  }
}
'@
    Add-Type -TypeDefinition $source -ErrorAction Stop
    $child = "Start-Process -FilePath 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -ArgumentList '-NoLogo','-NoProfile','-NonInteractive','-Command','Start-Sleep -Seconds 60' -WindowStyle Hidden | Out-Null; Start-Sleep -Seconds 60"
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($child))
    [DshJobFixture]::Run($encoded)
} finally {
    $env:TEMP = $oldTemp; $env:TMP = $oldTmp
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ([IO.Path]::GetDirectoryName($resolved) -ne $workspace -or
        -not [IO.Path]::GetFileName($resolved).StartsWith('.dsh-job-fixture-')) { throw 'Unsafe fixture cleanup' }
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
