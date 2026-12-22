param([string]$Reason = 'manual')
# Keeps the machine awake by holding SetThreadExecutionState alive for as long as
# this process runs. The agent kills the process to release it.
$ErrorActionPreference = 'SilentlyContinue'
$Src = @"
using System;
using System.Runtime.InteropServices;
public static class KeepAwake {
  [Flags] public enum ES : uint {
    ES_CONTINUOUS = 0x80000000, ES_SYSTEM_REQUIRED = 0x00000001,
    ES_DISPLAY_REQUIRED = 0x00000002, ES_AWAYMODE_REQUIRED = 0x00000040
  }
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern ES SetThreadExecutionState(ES flags);
  public static ES On(bool display) {
    ES f = ES.ES_CONTINUOUS | ES.ES_SYSTEM_REQUIRED;
    if (display) f |= ES.ES_DISPLAY_REQUIRED;
    return SetThreadExecutionState(f);
  }
  public static ES Off() { return SetThreadExecutionState(ES.ES_CONTINUOUS); }
}
"@
try {
  [void][KeepAwake]::On($false)
  [Console]::Error.WriteLine("keep-awake on ($Reason)")
  while ($true) {
    [void][KeepAwake]::On($false)
    Start-Sleep -Seconds 25
  }
} catch {
  exit 1
}
