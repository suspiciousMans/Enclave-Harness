import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Windows sandbox: the command runs in an AppContainer, the same isolation Windows uses for Store
 * apps and browser renderers, and needs no admin rights.
 *  - Each workspace gets its own container identity, granted write access to that workspace only.
 *    Everything else the user owns (home folder, documents, the app's data) is unreadable to it.
 *  - Without the network capabilities it has no network at all.
 *  - A job object ties every process it starts to the launcher: stop or time out, and all of them end.
 * The small launcher that sets this up is compiled on first use with the C# compiler that ships with
 * Windows (.NET Framework 4), and kept in the app's local data folder, where the sandbox cannot reach it.
 */

const LAUNCHER_CS = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;

static class Box {
  [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
    public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
    public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io;
    public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
  }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string desc, IntPtr caps, uint count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode)] static extern int GetAppContainerFolderPath(string sid, out IntPtr path);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertSidToStringSid(IntPtr sid, out IntPtr str);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSidToSid(string str, out IntPtr sid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr retSize);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr sa, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint rev, out IntPtr sd, IntPtr size);
  [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool SetFileSecurity(string name, uint info, IntPtr sd);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr h);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern uint SetNamedSecurityInfo(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  // AppContainers run at low integrity, which may not write to the user's normal (medium) files
  // even when the ACL allows it. The workspace, and only it, is labelled low so the container can change it.
  static void LowLabel(string p) {
    IntPtr sd; bool present, defaulted; IntPtr sacl;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptor("S:(ML;OICI;NW;;;LW)", 1, out sd, IntPtr.Zero)) throw new Exception("label " + Marshal.GetLastWin32Error());
    GetSecurityDescriptorSacl(sd, out present, out sacl, out defaulted);
    uint err = SetNamedSecurityInfo(p, 1 /* SE_FILE_OBJECT */, 0x10 /* LABEL_SECURITY_INFORMATION */, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
    if (err != 0) throw new Exception("could not label the workspace (error " + err + ")");
  }

  static int Fail(string msg) { Console.Error.WriteLine("sandbox: " + msg); return 125; }

  static string Quote(string a) {
    if (a.Length > 0 && a.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return a;
    var sb = new StringBuilder("\"");
    for (int i = 0; ; i++) {
      int bs = 0;
      while (i < a.Length && a[i] == '\\') { i++; bs++; }
      if (i == a.Length) { sb.Append('\\', bs * 2); break; }
      if (a[i] == '"') sb.Append('\\', bs * 2 + 1).Append('"');
      else sb.Append('\\', bs).Append(a[i]);
    }
    return sb.Append('"').ToString();
  }

  // Lets the container see the attributes of the folders above a path (not list or read them),
  // which programs need to resolve the path. Best effort: a folder the user does not own is skipped.
  static void GrantAncestors(SecurityIdentifier sid, string p) {
    var rights = FileSystemRights.ReadAttributes | FileSystemRights.Traverse | FileSystemRights.Synchronize;
    for (var d = Directory.GetParent(p); d != null; d = d.Parent) {
      try {
        var acl = Directory.GetAccessControl(d.FullName);
        bool has = false;
        foreach (FileSystemAccessRule r in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
          if (r.IdentityReference.Equals(sid) && (r.FileSystemRights & rights) == rights) has = true;
        if (has) continue;
        acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.None, PropagationFlags.None, AccessControlType.Allow));
        // SetFileSecurity writes this one folder's DACL without walking its children: Directory.SetAccessControl
        // would re-propagate inheritance under it, which on a profile or drive root takes minutes.
        IntPtr sd;
        if (!ConvertStringSecurityDescriptorToSecurityDescriptor(acl.GetSecurityDescriptorSddlForm(AccessControlSections.Access), 1, out sd, IntPtr.Zero)) continue;
        SetFileSecurity(d.FullName, 4 /* DACL_SECURITY_INFORMATION */, sd);
        LocalFree(sd);
      } catch (Exception) { }
    }
  }

  static bool HasGrant(SecurityIdentifier sid, string p, bool write) {
    var rights = write ? FileSystemRights.Modify | FileSystemRights.Synchronize : FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
    var acl = Directory.GetAccessControl(p);
    foreach (FileSystemAccessRule r in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
      if (r.IdentityReference.Equals(sid) && r.AccessControlType == AccessControlType.Allow && (r.FileSystemRights & rights) == rights) return true;
    return false;
  }

  static bool Grant(SecurityIdentifier sid, string p, bool write) {
    var rights = write ? FileSystemRights.Modify | FileSystemRights.Synchronize : FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
    if (Directory.Exists(p)) {
      var acl = Directory.GetAccessControl(p);
      foreach (FileSystemAccessRule r in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
        if (r.IdentityReference.Equals(sid) && r.AccessControlType == AccessControlType.Allow && (r.FileSystemRights & rights) == rights) return false;
      acl.AddAccessRule(new FileSystemAccessRule(sid, rights, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
      Directory.SetAccessControl(p, acl);
      return true;
    } else if (File.Exists(p)) {
      var acl = File.GetAccessControl(p);
      foreach (FileSystemAccessRule r in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
        if (r.IdentityReference.Equals(sid) && r.AccessControlType == AccessControlType.Allow && (r.FileSystemRights & rights) == rights) return false;
      acl.AddAccessRule(new FileSystemAccessRule(sid, rights, AccessControlType.Allow));
      File.SetAccessControl(p, acl);
      return true;
    }
    return false;
  }

  // box.exe <container-name> <net 0|1> <workspace> <read-only paths joined by |> -- <program> [args...]
  static int Main(string[] argv) {
    int sep = Array.IndexOf(argv, "--");
    if (sep != 4 || argv.Length < 6) return Fail("bad launcher arguments");
    string name = argv[0], ws = argv[2];
    bool net = argv[1] == "1";
    IntPtr psid;
    int hr = CreateAppContainerProfile(name, "Enclave sandbox", "Runs commands for the Enclave assistant in one workspace", IntPtr.Zero, 0, out psid);
    if (hr != 0 && DeriveAppContainerSidFromAppContainerName(name, out psid) != 0) return Fail("could not create the AppContainer (0x" + hr.ToString("x") + ")");
    IntPtr sidStr;
    ConvertSidToStringSid(psid, out sidStr);
    string sidText = Marshal.PtrToStringUni(sidStr);
    var sid = new SecurityIdentifier(sidText);
    try {
      // Label first, then grant: the grant is what marks the workspace as set up.
      if (!HasGrant(sid, ws, true)) { LowLabel(ws); GrantAncestors(sid, ws); Grant(sid, ws, true); }
      // Code the command needs (the engine itself) is readable by every container, granted once.
      var allPackages = new SecurityIdentifier("S-1-15-2-1");
      foreach (var r in argv[3].Split(new[] { '|' }, StringSplitOptions.RemoveEmptyEntries)) { if (Grant(allPackages, r, false)) GrantAncestors(allPackages, r); }
    } catch (Exception e) { return Fail("could not grant the workspace: " + e.Message); }

    // The container's own folder holds its temp files.
    string temp = null;
    IntPtr folder;
    if (GetAppContainerFolderPath(sidText, out folder) == 0) { temp = Path.Combine(Marshal.PtrToStringUni(folder), "Temp"); Directory.CreateDirectory(temp); }

    var caps = new List<SID_AND_ATTRIBUTES>();
    if (net) foreach (var c in new[] { "S-1-15-3-1", "S-1-15-3-3" }) { IntPtr cs; ConvertStringSidToSid(c, out cs); caps.Add(new SID_AND_ATTRIBUTES { Sid = cs, Attributes = 4 }); }
    int saSize = Marshal.SizeOf(typeof(SID_AND_ATTRIBUTES));
    IntPtr capArr = caps.Count > 0 ? Marshal.AllocHGlobal(saSize * caps.Count) : IntPtr.Zero;
    for (int i = 0; i < caps.Count; i++) Marshal.StructureToPtr(caps[i], capArr + i * saSize, false);
    var sc = new SECURITY_CAPABILITIES { AppContainerSid = psid, Capabilities = capArr, CapabilityCount = (uint)caps.Count };
    IntPtr scPtr = Marshal.AllocHGlobal(Marshal.SizeOf(sc));
    Marshal.StructureToPtr(sc, scPtr, false);

    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size);
    if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) return Fail("attribute list " + Marshal.GetLastWin32Error());
    if (!UpdateProcThreadAttribute(list, 0, (IntPtr)0x20009, scPtr, (IntPtr)Marshal.SizeOf(sc), IntPtr.Zero, IntPtr.Zero)) return Fail("security capabilities " + Marshal.GetLastWin32Error());

    // Environment: the user's, with temp and home pointed into the container's folder.
    var env = new SortedDictionary<string, string>(StringComparer.OrdinalIgnoreCase);
    foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) env[(string)e.Key] = (string)e.Value;
    // Windows needs a few variables to start most programs; callers may pass a trimmed environment.
    string sys = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
    var defaults = new Dictionary<string, string> {
      { "SystemRoot", sys }, { "windir", sys }, { "SystemDrive", Path.GetPathRoot(sys).TrimEnd('\\') },
      { "ComSpec", Path.Combine(Environment.SystemDirectory, "cmd.exe") }, { "PATHEXT", ".COM;.EXE;.BAT;.CMD;.VBS;.JS;.WSF;.MSC;.PS1" },
      { "USERPROFILE", Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) },
      { "LOCALAPPDATA", Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) },
      { "APPDATA", Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData) },
      { "ProgramData", Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData) },
      { "ProgramFiles", Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles) },
      { "PATH", Environment.SystemDirectory + ";" + sys + ";" + Path.Combine(Environment.SystemDirectory, "WindowsPowerShell\\v1.0") },
    };
    foreach (var kv in defaults) if (!env.ContainsKey(kv.Key) && !string.IsNullOrEmpty(kv.Value)) env[kv.Key] = kv.Value;
    if (temp != null) { env["TEMP"] = temp; env["TMP"] = temp; }
    // An inherited PSModulePath (for example from PowerShell 7) can leave Windows PowerShell without its
    // built-in cmdlets, so point it at its own module folders.
    env["PSModulePath"] = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "WindowsPowerShell\\Modules") + ";" +
      Path.Combine(Environment.SystemDirectory, "WindowsPowerShell\\v1.0\\Modules");
    var eb = new StringBuilder();
    foreach (var kv in env) eb.Append(kv.Key).Append('=').Append(kv.Value).Append('\0');
    eb.Append('\0');
    IntPtr envPtr = Marshal.StringToHGlobalUni(eb.ToString());

    var si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    si.StartupInfo.dwFlags = 0x100; // STARTF_USESTDHANDLES
    si.StartupInfo.hStdInput = GetStdHandle(-10);
    si.StartupInfo.hStdOutput = GetStdHandle(-11);
    si.StartupInfo.hStdError = GetStdHandle(-12);
    foreach (var h in new[] { si.StartupInfo.hStdInput, si.StartupInfo.hStdOutput, si.StartupInfo.hStdError }) SetHandleInformation(h, 1, 1);
    si.lpAttributeList = list;

    var cmd = new StringBuilder();
    for (int i = sep + 1; i < argv.Length; i++) { if (cmd.Length > 0) cmd.Append(' '); cmd.Append(Quote(argv[i])); }

    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    info.Basic.LimitFlags = 0x2000 | 0x400; // kill on job close, die on unhandled exception
    SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info));

    PROCESS_INFORMATION pi;
    // EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT
    if (!CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x80000 | 0x4 | 0x400, envPtr, ws, ref si, out pi))
      return Fail("could not start " + argv[sep + 1] + " (error " + Marshal.GetLastWin32Error() + ")");
    if (!AssignProcessToJobObject(job, pi.hProcess)) return Fail("job object " + Marshal.GetLastWin32Error());
    ResumeThread(pi.hThread);
    WaitForSingleObject(pi.hProcess, 0xFFFFFFFF);
    uint code;
    GetExitCodeProcess(pi.hProcess, out code);
    return (int)code;
  }
}
`;

const HASH = createHash("sha256").update(LAUNCHER_CS).digest("hex").slice(0, 12);
let launcher: string | null | undefined;
let launcherError = "";

/** Where the launcher is kept: the user's local app data, which sandboxed commands cannot write. */
function launcherPath() {
  const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  return path.join(base, "Enclave", "sandbox", `box-${HASH}.exe`);
}

function csc(): string | undefined {
  const root = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
  for (const fw of ["Framework64", "Framework"]) {
    const p = path.join(root, "Microsoft.NET", fw, "v4.0.30319", "csc.exe");
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/** The compiled launcher, building it the first time. Undefined when it cannot be built here. */
export function windowsLauncher(): string | undefined {
  if (launcher !== undefined) return launcher ?? undefined;
  launcher = null;
  if (process.platform !== "win32") return undefined;
  const exe = launcherPath();
  if (fs.existsSync(exe)) return (launcher = exe);
  const compiler = csc();
  if (!compiler) {
    launcherError = "the .NET Framework C# compiler was not found";
    return undefined;
  }
  fs.mkdirSync(path.dirname(exe), { recursive: true });
  const src = path.join(path.dirname(exe), `box-${HASH}.${process.pid}.cs`);
  fs.writeFileSync(src, LAUNCHER_CS);
  const tmpExe = `${exe}.${process.pid}.tmp`;
  const r = spawnSync(compiler, ["/nologo", "/optimize+", "/target:exe", "/platform:anycpu", `/out:${tmpExe}`, src], { encoding: "utf8", windowsHide: true, timeout: 60_000 });
  fs.rmSync(src, { force: true });
  if (r.status !== 0 || !fs.existsSync(tmpExe)) {
    launcherError = `could not build the sandbox launcher: ${(r.stdout || r.stderr || r.error?.message || "").trim().slice(0, 400)}`;
    fs.rmSync(tmpExe, { force: true });
    return undefined;
  }
  // Windows refuses the rename (EPERM/EBUSY/EACCES) while antivirus or another process has the new
  // file or the target open, which is brief. Retry; if another process won the race, use its copy.
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmpExe, exe);
      return (launcher = exe);
    } catch (e) {
      if (fs.existsSync(exe)) {
        fs.rmSync(tmpExe, { force: true });
        return (launcher = exe);
      }
      if (i >= 40) {
        // Cannot move it into place: run the freshly built copy rather than fail the command.
        launcherError = `could not install the sandbox launcher: ${(e as Error).message}`;
        return (launcher = tmpExe);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

export const windowsLauncherError = () => launcherError;

/** Windows 8 and later have AppContainers. */
export function appContainerSupported(): boolean {
  if (process.platform !== "win32") return false;
  const [major, minor] = os.release().split(".").map(Number);
  return major > 6 || (major === 6 && minor >= 2);
}

/** One container per workspace, so a command in one workspace can never reach another's files. */
export function containerName(workspace: string) {
  return `enclave.ws.${createHash("sha256").update(workspace.toLowerCase()).digest("hex").slice(0, 24)}`;
}

export function appContainerArgs(exeShell: string, args: string[], o: { workspace: string; network: boolean; readOnly?: string[] }) {
  // PowerShell checks every folder above its working folder, which the container may not read, and
  // Module auto-loading is unreliable inside a container, so the standard modules are loaded up front.
  // then falls back to C:\. A drive rooted at the workspace gives it a working folder it can resolve.
  const ci = args.indexOf("-Command");
  if (/powershell(\.exe)?$/i.test(exeShell) && ci >= 0 && ci + 1 < args.length) {
    const lit = o.workspace.replace(/'/g, "''");
    args = [...args];
    args[ci + 1] = `Microsoft.PowerShell.Core\\Import-Module Microsoft.PowerShell.Management, Microsoft.PowerShell.Utility, Microsoft.PowerShell.Security -ErrorAction SilentlyContinue; $null = Microsoft.PowerShell.Management\\New-PSDrive -Name WS -PSProvider FileSystem -Root '${lit}' -Scope Global; Microsoft.PowerShell.Management\\Set-Location WS:\\; ${args[ci + 1]}`;
  }
  const ro = (o.readOnly ?? []).filter((r) => fs.existsSync(r)).map((r) => fs.realpathSync.native(r)).join("|");
  return [containerName(o.workspace), o.network ? "1" : "0", o.workspace, ro, "--", exeShell, ...args];
}
