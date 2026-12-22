[CmdletBinding()]
param(
  [string]$Action = 'info',
  [string]$OutFile = '',
  [string]$Target = '',
  [string]$LaunchArgs = '',
  [string]$Kind = 'win32',
  [string]$Name = '',
  [string]$Pids = '',
  [string]$Text = '',
  [string]$Keys = '',
  [string]$X = '0.5',
  [string]$Y = '0.5',
  [string]$Button = 'left',
  [int]$Double = 0,
  [int]$Amount = 3,
  [string]$Password = '',
  [string]$Get = '',
  [string]$Reason = 'remote',
  [string]$Opt = '',
  [string]$On = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$Result = [ordered]@{ ok = $false; action = $Action; data = $null; error = $null }

function Write-Result {
  if (-not $OutFile) { Write-Output (ConvertTo-Json -InputObject $Result -Depth 8 -Compress); return }
  $dir = Split-Path -Path $OutFile -Parent
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  [IO.File]::WriteAllText($OutFile, (ConvertTo-Json -InputObject $Result -Depth 8 -Compress), (New-Object Text.UTF8Encoding($false)))
}

$Native = @"
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;
using System.Drawing;

public static class WinInput {
  [StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)] public struct INPUTU { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public INPUTU u; }

  [DllImport("user32.dll", SetLastError = true)] static extern uint SendInput(uint n, INPUT[] p, int cbSize);
  [DllImport("user32.dll")] static extern uint MapVirtualKeyW(uint vk, uint map);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanW(char ch);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern bool LockWorkStation();
  [DllImport("user32.dll", SetLastError = true)] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
  [DllImport("user32.dll")] public static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32.dll")] public static extern bool SwitchDesktop(IntPtr desktop);
  [DllImport("user32.dll")] static extern IntPtr GetInputDesktop();
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, IntPtr pvInfo, uint nLength, out uint needed);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex, byte[] pvInfo, uint nLength, out uint needed);
  [DllImport("user32.dll")] static extern void CloseDesktop(IntPtr d);
  [DllImport("kernel32.dll")] static extern void CloseHandle(IntPtr h);
  [DllImport("powrprof.dll")] public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool ignoreWakeEvents);
  [DllImport("kernel32.dll")] static extern uint SetThreadExecutionState(uint esFlags);
  public static void WakeDisplay() { SetThreadExecutionState(0x80000003); }
  public static void ReleaseDisplay() { SetThreadExecutionState(0x80000000); }

  const int INPUT_KEYBOARD = 1;
  const int INPUT_MOUSE = 0;
  const uint KEYEVENTF_UNICODE = 0x0004;
  const uint KEYEVENTF_KEYUP = 0x0002;
  const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
  const uint MOUSEEVENTF_MOVE = 0x0001;
  const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  const uint MOUSEEVENTF_LEFTUP = 0x0004;
  const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  const uint MOUSEEVENTF_WHEEL = 0x0800;

  static int SizeOfInput { get { return Marshal.SizeOf(typeof(INPUT)); } }

  public static string InputDesktopName() {
    IntPtr h = GetInputDesktop();
    if (h == IntPtr.Zero) return "unknown";
    try {
      byte[] buf = new byte[1024];
      uint need = 0;
      if (!GetUserObjectInformationW(h, 2, buf, (uint)buf.Length, out need)) return "unknown";
      return Encoding.Unicode.GetString(buf, 0, (int)Math.Max(0, (int)need - 2));
    } catch { return "unknown"; }
    finally { CloseDesktop(h); }
  }

  /// Attaches the calling thread to the desktop that currently owns input
  /// (Winlogon on the lock screen). Returns "" on success, otherwise a reason.
  public static string AttachInputDesktop() {
    string nm = InputDesktopName();
    if (nm == "Default" || nm == "unknown" || nm.Length == 0) return "";
    IntPtr d = OpenDesktop(nm, 0, false, 0x0001 | 0x0002 | 0x0040 | 0x0100);
    if (d == IntPtr.Zero) return "open-desktop-denied:" + nm;
    if (!SetThreadDesktop(d)) return "set-thread-desktop-denied:" + Marshal.GetLastWin32Error();
    return "";
  }

  public static string SwitchToInputDesktop() {
    string nm = InputDesktopName();
    if (nm != "Default" && nm.Length > 0) {
      IntPtr d = OpenDesktop(nm, 0, false, 0x0100 | 0x0002);
      if (d == IntPtr.Zero) return "open-denied";
      bool ok = SwitchDesktop(d);
      return ok ? "" : "switch-denied";
    }
    return "";
  }

  static INPUT Key(ushort vk, ushort scan, uint flags) {
    INPUT i = new INPUT();
    i.type = INPUT_KEYBOARD;
    i.u.ki = new KEYBDINPUT();
    i.u.ki.wVk = vk; i.u.ki.wScan = scan; i.u.ki.dwFlags = flags;
    i.u.ki.time = 0; i.u.ki.dwExtraInfo = IntPtr.Zero;
    return i;
  }

  public static int TypeText(string s) {
    if (string.IsNullOrEmpty(s)) return 0;
    int ok = 0;
    foreach (char ch in s) {
      INPUT[] arr = new INPUT[2];
      arr[0] = Key(0, (ushort)ch, KEYEVENTF_UNICODE);
      arr[1] = Key(0, (ushort)ch, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP);
      if (SendInput(2, arr, SizeOfInput) == 2) ok++; else break;
    }
    return ok;
  }

  public static int PressOnce(string name) {
    uint vk = Vk(name);
    if (vk == 0) return -1;
    uint scan = MapVirtualKeyW(vk, 0);
    bool ext = vk >= 0x21 && vk <= 0x28 || vk == 0x2D || vk == 0x24 || vk == 0x23 || vk == 0x2C || vk >= 0x70;
    INPUT[] arr = new INPUT[2];
    arr[0] = Key((ushort)vk, (ushort)scan, ext ? KEYEVENTF_EXTENDEDKEY : 0u);
    arr[1] = Key((ushort)vk, (ushort)scan, (ext ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP);
    return SendInput(2, arr, SizeOfInput) == 2 ? 1 : 0;
  }

  static uint Vk(string name) {
    switch (name) {
      case "ctrl": case "control": return 17;
      case "alt": case "menu": return 18;
      case "shift": return 16;
      case "win": case "windows": case "super": case "cmd": return 91;
      case "enter": case "return": return 13;
      case "esc": case "escape": return 27;
      case "tab": return 9;
      case "space": return 32;
      case "backspace": case "back": return 8;
      case "delete": case "del": return 46;
      case "insert": case "ins": return 45;
      case "up": return 38; case "down": return 40; case "left": return 37; case "right": return 39;
      case "pageup": case "pgup": return 33; case "pagedown": case "pgdn": return 34;
      case "home": return 36; case "end": return 35;
      case "printscreen": case "prtsc": return 44;
      case "capslock": return 20;
      case "volumeup": return 168; case "volumedown": return 174; case "mute": return 173;
      case "playpause": return 175;
    }
    if (name.StartsWith("f")) {
      int n;
      if (int.TryParse(name.Substring(1), out n) && n >= 1 && n <= 24) return (uint)(111 + n);
    }
    if (name.Length == 1) {
      short v = VkKeyScanW(name[0]);
      if (v >= 0) return (uint)(v & 0xFF);
    }
    return 0;
  }

  /// combo like "ctrl+shift+esc" or single "win"
  public static string Combo(string combo) {
    if (string.IsNullOrEmpty(combo)) return "empty";
    string[] parts = combo.ToLowerInvariant().Split(new char[] { '+' }, StringSplitOptions.RemoveEmptyEntries);
    if (parts.Length == 0) return "empty";
    System.Collections.Generic.List<uint> vks = new System.Collections.Generic.List<uint>();
    foreach (string p in parts) {
      uint v = Vk(p.Trim());
      if (v == 0) return "unknown-key:" + p;
      if (!vks.Contains(v)) vks.Add(v);
    }
    System.Collections.Generic.List<INPUT> arr = new System.Collections.Generic.List<INPUT>();
    foreach (uint v in vks) { uint sc = MapVirtualKeyW(v, 0); INPUT i = Key((ushort)v, (ushort)sc, (v >= 0x70 || v == 0x2D || v == 0x24 || v == 0x23) ? KEYEVENTF_EXTENDEDKEY : 0u); arr.Add(i); }
    for (int i = vks.Count - 1; i >= 0; i--) { uint v = vks[i]; uint sc = MapVirtualKeyW(v, 0); arr.Add(Key((ushort)v, (ushort)sc, ((v >= 0x70 || v == 0x2D || v == 0x24 || v == 0x23) ? KEYEVENTF_EXTENDEDKEY : 0u) | KEYEVENTF_KEYUP)); }
    uint sent = SendInput((uint)arr.Count, arr.ToArray(), SizeOfInput);
    return sent == (uint)arr.Count ? "" : "sent-" + sent + "-of-" + arr.Count;
  }

  static INPUT Mouse(uint flags, int dx, int dy, uint data) {
    INPUT i = new INPUT();
    i.type = INPUT_MOUSE;
    i.u.mi = new MOUSEINPUT();
    i.u.mi.dx = dx; i.u.mi.dy = dy; i.u.mi.mouseData = data;
    i.u.mi.dwFlags = flags; i.u.mi.time = 0; i.u.mi.dwExtraInfo = IntPtr.Zero;
    return i;
  }

  static void MapAbs(double x, double y, out int ax, out int ay) {
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77);
    int vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    if (vw <= 0) vw = 1; if (vh <= 0) vh = 1;
    int px = (int)Math.Round(vx + x * vw);
    int py = (int)Math.Round(vy + y * vh);
    ax = (int)Math.Round((px - vx) * 65535.0 / vw);
    ay = (int)Math.Round((py - vy) * 65535.0 / vh);
    if (ax < 0) ax = 0; if (ax > 65535) ax = 65535;
    if (ay < 0) ay = 0; if (ay > 65535) ay = 65535;
    // stash pixel position for Cursor move
    lastPx = px; lastPy = py;
  }
  static int lastPx, lastPy;
  public static int LastPx { get { return lastPx; } }
  public static int LastPy { get { return lastPy; } }

  public static string Move(double x, double y) {
    int ax, ay; MapAbs(x, y, out ax, out ay);
    try { Cursor.Position = new Point(lastPx, lastPy); } catch { }
    INPUT[] a = new INPUT[1];
    a[0] = Mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, ax, ay, 0);
    SendInput(1, a, SizeOfInput);
    return "";
  }

  public static string Click(double x, double y, string button, bool dbl) {
    int ax, ay; MapAbs(x, y, out ax, out ay);
    try { Cursor.Position = new Point(lastPx, lastPy); } catch { }
    uint move = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    uint down, up;
    if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
    else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }
    else { down = MOUSEEVENTF_LEFTDOWN; up = MOUSEEVENTF_LEFTUP; }
    System.Collections.Generic.List<INPUT> list = new System.Collections.Generic.List<INPUT>();
    list.Add(Mouse(move, ax, ay, 0));
    int taps = dbl ? 2 : 1;
    for (int i = 0; i < taps; i++) {
      list.Add(Mouse(move | down, ax, ay, 0));
      list.Add(Mouse(move | up, ax, ay, 0));
    }
    uint sent = SendInput((uint)list.Count, list.ToArray(), SizeOfInput);
    return sent == (uint)list.Count ? "" : "sent-" + sent + "-of-" + list.Count;
  }

  public static string Wheel(int amount) {
    INPUT[] a = new INPUT[1];
    a[0] = Mouse(MOUSEEVENTF_WHEEL, 0, 0, (uint)(120 * amount));
    uint sent = SendInput(1, a, SizeOfInput);
    return sent == 1 ? "" : "wheel-failed";
  }
}
"@

$script:NativeReady = $false
$script:NativeErr = ''
try {
  Add-Type -AssemblyName System.Drawing | Out-Null
  Add-Type -AssemblyName System.Windows.Forms | Out-Null
  Add-Type -TypeDefinition $Native -ReferencedAssemblies System.Drawing,System.Windows.Forms -Language CSharp -ErrorAction Stop
  $script:NativeReady = $true
} catch {
  $script:NativeErr = $_.Exception.Message
}

function Pids-ToArray([string]$s) {
  $out = @()
  foreach ($p in ($s -split ',')) { if ($p -match '^\d+$') { $out += [int]$p } }
  return $out
}

function Get-ScreenInfo {
  $pri = [System.Windows.Forms.Screen]::PrimaryScreen
  $all = @([System.Windows.Forms.Screen]::AllScreens)
  $vx = [WinInput]::GetSystemMetrics(76); $vy = [WinInput]::GetSystemMetrics(77)
  $vw = [WinInput]::GetSystemMetrics(78); $vh = [WinInput]::GetSystemMetrics(79)
  return [ordered]@{
    width = if ($pri) { $pri.Bounds.Width } else { 0 }
    height = if ($pri) { $pri.Bounds.Height } else { 0 }
    virtualWidth = $vw
    virtualHeight = $vh
    virtualX = $vx
    virtualY = $vy
    count = $all.Count
    name = if ($pri) { $pri.DeviceName } else { '' }
    dpi = try { (Get-ItemProperty 'HKCU:\Control Panel\Desktop' -Name LogPixels -ErrorAction SilentlyContinue).LogPixels } catch { 96 }
  }
}

function Get-BatteryInfo {
  $b = @(Get-CimInstance -ClassName Win32_Battery -ErrorAction SilentlyContinue)
  if (-not $b -or $b.Count -eq 0) { return [ordered]@{ hasBattery = $false } }
  $x = $b[0]
  $status = switch ([int]$x.BatteryStatus) { 1 { 'discharging' } 2 { 'plugged-in' } 3 { 'not-charging' } 4 { 'charging' } 5 { 'fully-charged' } 6 { 'conditional' } 7 { 'fast-charging' } default { 'unknown' } }
  $mins = [int]$x.EstimatedRunTime
  if ($mins -lt 0 -or $mins -gt 1440) { $mins = 0 }
  return [ordered]@{ hasBattery = $true; percent = [int]$x.EstimatedChargeRemaining; status = $status; minutesLeft = $mins }
}

try {
  switch ($Action) {

    'info' {
      $os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction SilentlyContinue
      $cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction SilentlyContinue
      $cpu = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction SilentlyContinue)
      $load = 0
      if ($cpu.Count -gt 0) { $load = [int](($cpu | Measure-Object -Property LoadPercentage -Average).Average) }
      $memTotal = 0; $memFree = 0
      if ($os) { $memTotal = [math]::Round($os.TotalVisibleMemorySize / 1MB, 1); $memFree = [math]::Round($os.FreePhysicalMemory / 1MB, 1) }
      $boot = $null
      if ($os) { $boot = (Get-Date) - $os.LastBootUpTime }
      $desktop = if ($script:NativeReady) { [WinInput]::InputDesktopName() } else { 'unknown' }
      $locked = $false
      if ($desktop -and $desktop -ne 'Default') { $locked = $true }
      if (-not $locked -and @(Get-Process -Name LogonUI -ErrorAction SilentlyContinue).Count -gt 0) { $locked = $true }
      $ups = @(Get-CimInstance -ClassName Win32_UninterruptiblePowerSupply -ErrorAction SilentlyContinue)
      $adapters = @(Get-CimInstance -ClassName Win32_NetworkAdapterConfiguration -ErrorAction SilentlyContinue |
        Where-Object { $_.IPEnabled } |
        ForEach-Object { [ordered]@{ name = [string]$_.Description; mac = [string]$_.MACAddress; ips = @($_.IPAddress); gw = @($_.DefaultIPGateway); dhcp = [bool]$_.DHCPEnabled } })
      $infoData = [ordered]@{
        host = $env:COMPUTERNAME
        user = $env:USERNAME
        os = if ($os) { "$($os.Caption) build $($os.BuildNumber)" } else { 'Windows' }
        model = if ($cs) { [string]$cs.Model } else { '' }
        manufacturer = if ($cs) { [string]$cs.Manufacturer } else { '' }
        cpu = if ($cpu.Count -gt 0) { [string]$cpu[0].Name } else { '' }
        cpuCores = if ($cpu.Count -gt 0) { [int]$cpu[0].NumberOfLogicalProcessors } else { 0 }
        cpuLoad = $load
        memTotalGb = $memTotal
        memUsedGb = [math]::Round($memTotal - $memFree, 1)
        memPercent = if ($memTotal -gt 0) { [int](($memTotal - $memFree) / $memTotal * 100) } else { 0 }
        uptimeSec = if ($boot) { [int]$boot.TotalSeconds } else { 0 }
        time = (Get-Date).ToString('s')
        locked = $locked
        desktop = $desktop
        native = $script:NativeReady
        nativeError = $script:NativeErr
        screen = Get-ScreenInfo
        battery = Get-BatteryInfo
        adapters = $adapters
        mac = ($adapters | Where-Object { $_.mac } | Select-Object -First 1).mac
        shell = if ($NativeReady) { 'ok' } else { 'fallback' }
      }
      $Result.ok = $true
      $Result.data = $infoData
    }

    { $_ -in @('open', 'restart') } {
      if (-not $Target) { throw 'target kosong' }
      if ($Action -eq 'restart') {
        $killList = Pids-ToArray $Pids
        if ($killList.Count -eq 0 -and $Target) {
          $killList = @(Get-Process | Where-Object { try { $_.Path -and $_.Path.ToLowerInvariant() -eq $Target.ToLowerInvariant() } catch { $false } } | ForEach-Object { $_.Id })
        }
        foreach ($p in $killList) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }
        if ($killList.Count -gt 0) { Start-Sleep -Milliseconds 900 }
        $Result.data = [ordered]@{ stopped = @($killList) }
      }
      $proc = $null
      if ($Kind -eq 'uwp' -or $Target -like 'shell:*') {
        $proc = Start-Process -FilePath 'explorer.exe' -ArgumentList $Target -PassThru -ErrorAction Stop
      } elseif ($LaunchArgs) {
        $proc = Start-Process -FilePath $Target -ArgumentList $LaunchArgs -PassThru -ErrorAction Stop
      } else {
        $proc = Start-Process -FilePath $Target -PassThru -ErrorAction Stop
      }
      Start-Sleep -Milliseconds 700
      $alive = $false
      if ($proc -and $proc.Id -gt 0) { $alive = [bool](Get-Process -Id $proc.Id -ErrorAction SilentlyContinue) }
      if (-not $alive) {
        $match = @(Get-Process | Where-Object { try { $_.Path -and $_.Path.ToLowerInvariant() -eq $Target.ToLowerInvariant() } catch { $false } })
        if ($match.Count -gt 0) { $alive = $true; $proc = $match[0] }
      }
      if (-not $alive -and $Kind -eq 'uwp') { $alive = $true }  # explorer launches the package, pid is useless
      $Result.ok = [bool]$alive
      if (-not $alive) { $Result.error = 'aplikasi tidak terlihat berjalan setelah 0.7s' }
      $existing = $Result.data
      $Result.data = [ordered]@{
        pid = if ($proc) { [int]$proc.Id } else { 0 }
        name = if ($proc) { [string]$proc.ProcessName } else { $Name }
        alive = [bool]$alive
        stopped = if ($existing) { $existing.stopped } else { @() }
        target = $Target
      }
    }

    'stop' {
      $killList = Pids-ToArray $Pids
      if ($killList.Count -eq 0 -and $Target) {
        $killList = @(Get-Process | Where-Object { try { $_.Path -and $_.Path.ToLowerInvariant() -eq $Target.ToLowerInvariant() } catch { $false } } | ForEach-Object { $_.Id })
      }
      $killed = @(); $denied = @()
      foreach ($p in $killList) {
        try { Stop-Process -Id $p -Force -ErrorAction Stop; $killed += $p } catch { $denied += $p }
      }
      Start-Sleep -Milliseconds 400
      $remaining = @()
      if ($Target) {
        $remaining = @(Get-Process | Where-Object { try { $_.Path -and $_.Path.ToLowerInvariant() -eq $Target.ToLowerInvariant() } catch { $false } } | ForEach-Object { $_.Id })
      }
      $ok = ($killed.Count -gt 0 -and $remaining.Count -eq 0)
      $Result.ok = $ok
      $Result.data = [ordered]@{ killed = @($killed); denied = @($denied); remaining = @($remaining); found = $killList.Count }
      if (-not $ok) {
        if ($killList.Count -eq 0) { $Result.error = 'aplikasi tidak sedang berjalan' }
        elseif ($denied.Count -gt 0) { $Result.error = "ditolak (butuh izin admin): pid $($denied -join ',')" }
        else { $Result.error = 'masih ada proses tersisa' }
      }
    }

    'processes' {
      $list = @(Get-Process | Sort-Object -Property WorkingSet64 -Descending | Select-Object -First 60 | ForEach-Object {
        [ordered]@{
          pid = [int]$_.Id
          name = [string]$_.ProcessName
          memMb = [math]::Round($_.WorkingSet64 / 1MB, 1)
          title = [string]$_.MainWindowTitle
          path = try { [string]$_.Path } catch { '' }
        }
      })
      $Result.ok = $true
      $Result.data = [ordered]@{ processes = $list }
    }

    'kill' {
      $killList = Pids-ToArray $Pids
      $killed = @(); $denied = @()
      foreach ($p in $killList) { try { Stop-Process -Id $p -Force -ErrorAction Stop; $killed += $p } catch { $denied += $p } }
      $Result.ok = ($killList.Count -gt 0 -and $denied.Count -eq 0)
      $Result.data = [ordered]@{ killed = @($killed); denied = @($denied) }
      if (-not $Result.ok) { $Result.error = if ($killList.Count -eq 0) { 'tidak ada pid' } else { "gagal: $($denied -join ',')" } }
    }

    'input' {
      if (-not $script:NativeReady) { throw "native input tidak tersedia: $($script:NativeErr)" }
      switch ($Kind) {
        'text' {
          $n = [WinInput]::TypeText($Text)
          $Result.ok = ($n -eq $Text.Length)
          $Result.data = [ordered]@{ typed = $n; total = $Text.Length }
          if (-not $Result.ok) { $Result.error = 'hanya sebagian teks terkirim (mungkin layar terkunci)' }
        }
        'keys' {
          $err = [WinInput]::Combo($Keys)
          $Result.ok = ($err -eq '')
          $Result.error = $err
          $Result.data = [ordered]@{ combo = $Keys }
        }
        'mouse' {
          $err = [WinInput]::Click([double]$X, [double]$Y, $Button, [bool]$Double)
          $Result.ok = ($err -eq '')
          $Result.error = $err
          $Result.data = [ordered]@{ x = [double]$X; y = [double]$Y; button = $Button }
        }
        'wheel' {
          $err = [WinInput]::Wheel($Amount)
          $Result.ok = ($err -eq '')
          $Result.error = $err
        }
        default { throw "jenis input tidak dikenal: $Kind" }
      }
    }

    'power' {
      $a = if ($Opt) { $Opt.ToLowerInvariant() } else { '' }
      switch ($a) {
        'lock' {
          $ok = $false
          if ($script:NativeReady) { $ok = [WinInput]::LockWorkStation() }
          $Result.ok = [bool]$ok
          if (-not $ok) { $Result.error = 'LockWorkStation gagal' }
        }
        'sleep' {
          $ok = $false
          if ($script:NativeReady) { $ok = [WinInput]::SetSuspendState($false, $false, $false) }
          $Result.ok = [bool]$ok
          if (-not $ok) { $Result.error = 'SetSuspendState gagal (mungkin butuh izin admin)' }
        }
        'wake-display' {
          if ($script:NativeReady) {
            [WinInput]::WakeDisplay()
            [WinInput]::Move(0.5, 0.5) | Out-Null
            Start-Sleep -Milliseconds 300
            [WinInput]::PressOnce('esc') | Out-Null
            Start-Sleep -Milliseconds 200
            [WinInput]::ReleaseDisplay()
          }
          $Result.ok = $true
          $Result.data = [ordered]@{ desktop = if ($script:NativeReady) { [WinInput]::InputDesktopName() } else { 'unknown' } }
        }
        'reboot' {
          try { Stop-Computer -Force -ErrorAction Stop; $Result.ok = $true }
          catch { Start-Process -FilePath 'shutdown.exe' -ArgumentList '/r','/t','5','/c','Paanz Remote' -WindowStyle Hidden; $Result.ok = $true }
        }
        'shutdown' {
          try { Stop-Computer -Force -ErrorAction Stop; $Result.ok = $true }
          catch { Start-Process -FilePath 'shutdown.exe' -ArgumentList '/s','/t','5','/c','Paanz Remote' -WindowStyle Hidden; $Result.ok = $true }
        }
        'kill-explorer' {
          Stop-Process -Name explorer -Force -ErrorAction SilentlyContinue
          $Result.ok = $true
        }
        default { throw "aksi power tidak dikenal: $a" }
      }
    }

    'nolock' {
      $want = if ($On -eq '1') { '1' } else { '0' }   # 1 = jangan kunci layar
      $notes = @()
      try {
        Set-ItemProperty -Path 'HKCU:\Control Panel\Desktop' -Name ScreenSaveActive -Value $want -Type String -ErrorAction Stop
        $notes += 'screensaver'
      } catch { $notes += 'screensaver-gagal' }
      $lockVal = if ($want -eq '1') { '0' } else { '1' }
      try {
        powercfg /setacvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK $lockVal | Out-Null
        powercfg /setdcvalueindex SCHEME_CURRENT SUB_NONE CONSOLELOCK $lockVal | Out-Null
        powercfg /setactive SCHEME_CURRENT | Out-Null
        $notes += 'consolelock'
      } catch { $notes += 'consolelock-gagal' }
      if ($want -eq '1') {
        try {
          powercfg /setacvalueindex SCHEME_CURRENT SUB_SLEEP STANDBYIDLE 0 | Out-Null
          powercfg /setacvalueindex SCHEME_CURRENT SUB_VIDEO VIDEOIDLE 0 | Out-Null
          powercfg /setactive SCHEME_CURRENT | Out-Null
          $notes += 'sleep-off'
        } catch { $notes += 'sleep-off-gagal' }
      }
      $Result.ok = $true
      $Result.data = [ordered]@{ noLock = $want; applied = $notes }
    }

    'clip' {
      if ($Get) {
        $txt = (Get-Clipboard -Raw -ErrorAction SilentlyContinue)
        if (-not $txt) { $txt = '' }
        $Result.ok = $true
        $Result.data = [ordered]@{ text = ([string]$txt).Substring(0, [Math]::Min(20000, ([string]$txt).Length)) }
      } else {
        Set-Clipboard -Value $Text -ErrorAction Stop
        $Result.ok = $true
        $Result.data = [ordered]@{ length = $Text.Length }
      }
    }

    'unlock' {
      if (-not $script:NativeReady) { throw "native input tidak tersedia: $($script:NativeErr)" }
      $before = [WinInput]::InputDesktopName()
      if ($before -eq 'Default') {
        $Result.ok = $true
        $Result.data = [ordered]@{ state = 'already-unlocked'; desktop = $before }
      } else {
        [WinInput]::WakeDisplay()
        [WinInput]::Move(0.5, 0.92) | Out-Null
        Start-Sleep -Milliseconds 350
        [WinInput]::PressOnce('esc') | Out-Null
        Start-Sleep -Milliseconds 250
        $attach = [WinInput]::AttachInputDesktop()
        $typed = 0
        if ($Password) { $typed = [WinInput]::TypeText($Password) }
        Start-Sleep -Milliseconds 120
        [WinInput]::PressOnce('enter') | Out-Null
        Start-Sleep -Milliseconds 1500
        [WinInput]::ReleaseDisplay()
        $after = [WinInput]::InputDesktopName()
        $ok = ($after -eq 'Default')
        $Result.ok = $ok
        $Result.data = [ordered]@{
          state = if ($ok) { 'unlocked' } else { 'still-locked' }
          before = $before; after = $after; typed = $typed
          attach = if ($attach) { $attach } else { 'attached' }
        }
        if (-not $ok) {
          $Result.error = if ($attach) { "layar kunci pakai Secure Desktop Windows dan $attach - butuh service SYSTEM (lihat README)" } else { 'password salah atau input ditolak Windows' }
        }
      }
    }

    default { throw "aksi tidak dikenal: $Action" }
  }
} catch {
  if (-not $Result.error) { $Result.error = [string]$_.Exception.Message }
  $Result.ok = $false
}

Write-Result
if ($Result.ok) { exit 0 } else { exit 1 }
