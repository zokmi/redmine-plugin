function Send-RedmineEnvironmentChange {
    if (-not ('Redmine.EnvironmentNotice' -as [type])) {
        Add-Type -ErrorAction Stop -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Redmine {
    public static class EnvironmentNotice {
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
        private static extern IntPtr SendMessageTimeoutW(IntPtr window, uint message,
            UIntPtr wParam, string section, uint flags, uint timeout, out UIntPtr result);
        public static bool Send() {
            UIntPtr result;
            // HWND_BROADCAST, WM_SETTINGCHANGE, SMTO_ABORTIFHUNG. Timeout per window.
            return SendMessageTimeoutW(new IntPtr(0xffff), 0x1a, UIntPtr.Zero,
                "Environment", 2, 500, out result) != IntPtr.Zero;
        }
    }
}
'@
    }
    return [Redmine.EnvironmentNotice]::Send()
}

function Repair-RedmineTokenInheritance([string]$UserToken) {
    if ($UserToken -cnotmatch '\A[A-Za-z0-9_-]{32,}\z') { return }
    $inherited = [Environment]::GetEnvironmentVariable('REDMINE_MCP_LOCAL_TOKEN', 'Process')
    if ([string]::Equals($inherited, $UserToken, [StringComparison]::Ordinal)) { return }
    if ($inherited) { return 'TOKEN_OVERRIDE' }
    try {
        if (Send-RedmineEnvironmentChange) { return 'ENV_REFRESH_SENT' }
    } catch {
        # Keep native errors and the caller's environment out of diagnostic output.
    }
    return 'ENV_REFRESH_FAILED'
}
