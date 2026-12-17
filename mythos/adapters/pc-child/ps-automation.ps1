# ps-automation.ps1 -- PC automation module for Jarvis voice pipeline
# Long-running JSON-over-stdin process. Reads one JSON command per line from stdin,
# executes it, writes exactly one JSON response per line to stdout.
#
# Commands:
#   { "cmd": "launch_app", "name": "notepad" }
#   { "cmd": "list_windows" }
#   { "cmd": "focus_window", "pid": 12345 }
#   { "cmd": "close_window", "pid": 12345 }
#   { "cmd": "media_key", "key": "play_pause" }
#   { "cmd": "screen_look", "query": "describe this" }
#   { "cmd": "ui_elements", "pid": 12345, "depth": 3 }
#   { "cmd": "ui_click", "pid": 12345, "elementPath": ["0","2","1"] }
#   { "cmd": "ui_type", "text": "hello world" }
#   { "cmd": "ui_type", "text": "hello world", "pid": 12345, "elementPath": ["0","2","1"] }
#   { "cmd": "write_note", "text": "remember this", "title": "My Note" }
#   { "cmd": "ping" }
#   { "cmd": "send_key", "key": "enter" }
#   { "cmd": "click_at", "x": 500, "y": 300 }
#   { "cmd": "screen_read_text" }                 # whole desktop
#   { "cmd": "screen_read_text", "pid": 12345 }   # only that window (BUG-108)
#   { "cmd": "show_desktop" }
#
# Response shape:
#   { "ok": true, "result": <any> }
#   { "ok": false, "error": "reason string" }

# B2e (2026-09-29 audit): MYTHOS's own process ids, passed by pc-child/index.js at
# spawn and fixed for this child's life. Input into their windows is refused (see
# "Input gate" below). A script parameter rather than an environment variable, so
# nothing inherited from the environment can set it.
param([string]$InputOwnPids = '')

$ErrorActionPreference = 'Continue'

# ---- Console I/O encoding ----
# BUG-038 (real root cause, confirmed byte-exact 2026-07-17): PowerShell 5.1 writes
# stdout in the OEM codepage by default. That codepage "best-fits" curly Unicode
# quotes (U+201C/U+201D -- common in Spotify/browser metadata) down to the ASCII
# double-quote (0x22) in transit. ConvertTo-Json legally leaves curly quotes
# unescaped, so a VALID JSON line leaves this process but arrives at the Node parent
# as INVALID JSON (unescaped " inside a string value). Node drops the line as
# diagnostic noise, the command burns its full 15s timeout, and -- because this child
# processes one command at a time -- the media widget's 5s polling permanently jams
# the queue and starves every other PC tool. This was previously misdiagnosed as a
# thumbnail-extraction "hang" (BUG-038). Fix layer 1: emit UTF-8 so nothing is
# best-fitted. (Layer 2 is ASCII-safe escaping in Write-Response below.)
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}

# ---- DPI awareness ----
# BUG-026 (4th attempt, part A): PowerShell 5.1 is not DPI-aware by default. On any display scaled
# above 100%, that leaves UIA's BoundingRectangle (queried against DPI-aware target
# apps, which report true physical-pixel coordinates) out of sync with this process's
# own unaware/virtualized view of the screen -- Click-AtScreenCoords and Screen.Bounds
# below then normalize against the wrong scale and clicks land in the wrong spot. Must
# run before any UIA/Screen/SendInput usage, so it's the very first thing after startup.
#
# RESTORED (2026-07-16): this block, click_at, and the WinRT fix below were dropped by
# a concurrent session's commit that branched from an older snapshot of this file and
# didn't carry them forward. Re-applied after confirming via diff exactly what was lost.
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public class DpiHelper {
    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(int dpiFlag);
}
'@
[void][DpiHelper]::SetProcessDpiAwarenessContext(-4) # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2

# ---- P/Invoke Setup ----
# Load UIA and define SendInput types once at startup
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Runtime.WindowsRuntime

# BUG-139: resolve the SMTC session-manager WinRT type ONCE here instead of on every
# media_status / SMTC-control call. Send-SmtcControl and Handle-MediaStatus
# both re-ran Add-Type + this same [Type]::GetType(...) string on every
# invocation, and media.js polls media_status every 5s for the life of the
# media widget -- unbounded repeated assembly-scan + type-string resolution.
# $null here (older/N-edition Windows without the media stack) is preserved
# and handled by both callers exactly as before (honest "API not available").
$script:SmtcManagerType = [Type]::GetType('Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')

# ---- WinRT async bridging ----
# BUG-004: IAsyncOperation<T> (WinRT) does NOT implement .Wait()/.Result the way a
# real System.Threading.Tasks.Task does. Calling .Wait() directly on a raw WinRT
# operation throws at runtime. Reflectively invoke the generic AsTask<TResult>
# extension from System.WindowsRuntimeSystemExtensions to bridge to a real Task first,
# then .Wait()/.Result on THAT.
#
# BUG-004 (regression, 3rd pass -- root cause confirmed live, not theorized): the
# object returned by a WinRT static async method obtained via [Type]::GetType(...)
# comes back as a raw late-bound System.__ComObject, not a strongly-typed managed
# proxy. .GetType().GetInterfaces() on a System.__ComObject returns an EMPTY array --
# .NET reflection cannot discover COM-interop objects' implemented interfaces this way.
# So an approach that tries to derive $resultType via
# `$WinRtOp.GetType().GetInterface('IAsyncOperation``1')` always returns $null, and
# .GetGenericArguments() on that null throws "You cannot call a method on a
# null-valued expression." -- confirmed by direct reproduction in a live PowerShell
# session against this machine's real SMTC session before writing this fix, and the
# fix itself was confirmed live too (GET /api/media returned real title/artist/album
# while a track was playing). RESTORED (2026-07-16) after a concurrent session's
# commit replaced this with an unverified polling rewrite of its own (its own commit
# message called it "diagnosed, not yet fixed") -- keeping the proven version.
# Fix: the caller always statically knows the expected result type already (it's
# resolved the exact same way $type is above, via [Type]::GetType(...,
# ContentType=WindowsRuntime)) -- so require it explicitly instead of trying to
# infer it from an object that can't be reflected.
$AsTaskGeneric = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
} | Select-Object -First 1

function Await-WinRTOperation($WinRtOp, [type]$ResultType) {
    $task = $AsTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtOp))
    $task.Wait()
    return $task.Result
}

# BUG-004 (2nd latent bug, found live): a WinRT IRandomAccessStream (e.g. the album-art
# thumbnail from GlobalSystemMediaTransportControlsSessionMediaProperties.Thumbnail)
# comes back as the same unreflectable System.__ComObject -- it has no .GetBuffer()
# method (that only exists on IBuffer, a different type). Confirmed live: a track with
# no thumbnail never hit this path, so it went unnoticed until a track WITH album art
# was tested -- likely the actual cause of "widget goes blank after the song changes"
# (first track had no art, next one did, and the whole media_status call threw).
# Fix: bridge the WinRT stream to a real .NET System.IO.Stream via the
# AsStreamForRead(IInputStream) extension (System.IO.WindowsRuntimeStreamExtensions,
# same assembly as AsTask above), then read it with ordinary .NET Stream.Read().
$AsStreamForRead = ([System.WindowsRuntimeSystemExtensions].Assembly.GetTypes() |
    Where-Object { $_.FullName -eq 'System.IO.WindowsRuntimeStreamExtensions' }
).GetMethods() | Where-Object {
    $_.Name -eq 'AsStreamForRead' -and $_.GetParameters().Count -eq 1
} | Select-Object -First 1

function Read-WinRTStreamBytes($WinRtStream) {
    $netStream = $AsStreamForRead.Invoke($null, @($WinRtStream))
    # Use the converted .NET stream's Length, not the WinRT COM object's .Size --
    # property access on the raw System.__ComObject is unreliable the same way
    # method/interface reflection on it is (confirmed live: .Size read back empty).
    $bytes = New-Object byte[] $netStream.Length
    $total = 0
    while ($total -lt $bytes.Length) {
        $n = $netStream.Read($bytes, $total, $bytes.Length - $total)
        if ($n -le 0) { break }
        $total += $n
    }
    return $bytes
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class NativeInput {
    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public InputUnion u;
    }
    [StructLayout(LayoutKind.Explicit)]
    public struct InputUnion {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx; public int dy; public uint mouseData;
        public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk; public ushort wScan; public uint dwFlags;
        public uint time; public IntPtr dwExtraInfo;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg; public ushort wParamL; public ushort wParamH;
    }
    public const uint INPUT_KEYBOARD = 1;
    public const uint INPUT_MOUSE = 0;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;
    public const uint MOUSEEVENTF_MOVE = 0x0001;
    public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_WHEEL = 0x0800;

    // BUG-485 (2026-12-17). PowerShell 5.1 copies value types on array
    // indexing and nested member access, so `$inputs[0].type = ...` and
    // `$inputs[0].u.mi.dx = ...` never persisted (readback type=0 flags=0
    // dx=0); SendInput accepted the all-zero structs and returned 3. Build the
    // struct here, where a local struct variable is addressable, and hand
    // PowerShell a fully populated value. mouseData is signed (a negative wheel
    // delta) stored as the raw uint32 bit pattern.
    public static INPUT MakeMouse(int dx, int dy, int mouseData, uint dwFlags) {
        MOUSEINPUT mi = new MOUSEINPUT();
        mi.dx = dx; mi.dy = dy; mi.mouseData = unchecked((uint)mouseData); mi.dwFlags = dwFlags;
        INPUT input = new INPUT();
        input.type = INPUT_MOUSE;
        input.u.mi = mi;
        return input;
    }
    public static INPUT MakeKey(ushort wVk, ushort wScan, uint dwFlags) {
        KEYBDINPUT ki = new KEYBDINPUT();
        ki.wVk = wVk; ki.wScan = wScan; ki.dwFlags = dwFlags;
        INPUT input = new INPUT();
        input.type = INPUT_KEYBOARD;
        input.u.ki = ki;
        return input;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    // WAVE 9 (BUG-060): a window can be the foreground window while MINIMIZED.
    // On 2026-07-31 Notepad sat at -32000,-32000 (the minimized parking
    // coordinate) for 80+ seconds after focus_window reported focused:true, so
    // GetForegroundWindow alone is not proof the operator can see anything.
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);

    // WAVE 9 (BUG-071): WM_CHAR delivers TEXT to React editors but not editing keys.
    // Measured 2026-08-01 against WhatsApp: WM_CHAR backspace (0x08) left the text
    // untouched, because React listens for keydown, not char, for Backspace/Enter.
    // WM_KEYDOWN/WM_KEYUP carry those.
    public const uint WM_KEYDOWN = 0x0100;
    public const uint WM_KEYUP = 0x0101;
    public const int VK_BACK = 0x08;
    public const int VK_DELETE = 0x2E;
    public const int VK_A = 0x41;
    public const int VK_CONTROL = 0x11;

    [DllImport("user32.dll")]
    public static extern short VkKeyScan(char ch);

    // Phase 3: window move/resize/snap. SetWindowPos is the lower-level call
    // (flags control what changes); MoveWindow is a convenience wrapper. Both
    // repaint after the move.
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveWindow(IntPtr hWnd, int X, int Y, int nWidth, int nHeight, [MarshalAs(UnmanagedType.Bool)] bool bRepaint);

    // GetWindowRect fills a RECT with the window's screen coordinates. Used by
    // snap_window to compute half-rect targets and by the test oracle.
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }
    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    // V8 (Phase 4): active-window sensor. GetForegroundWindow returns the HWND
    // of the window the user is currently interacting with; GetWindowText reads
    // its title; GetWindowThreadProcessId gives us the PID so we can resolve
    // the process name via Get-Process.
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    // FIX 2: Windows' foreground-lock silently denies SetForegroundWindow from
    // a process that isn't attached to the current foreground thread's input
    // queue. AttachThreadInput bridges that gap for the duration of the call;
    // GetCurrentThreadId identifies this (the pc-child) thread as the attach
    // target.
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, [MarshalAs(UnmanagedType.Bool)] bool fAttach);

    // WAVE 2 - an alternative injection route for diagnose_type. SendInput is a
    // whole-desktop, foreground-dependent mechanism; posting WM_CHAR addresses one
    // specific control and so survives some cases where SendInput is dropped
    // (and fails in others, e.g. controls that only read real key events). Which
    // one actually works per app class is a question to be MEASURED, not guessed:
    // on 2026-07-31 SendInput reported a full 23-character injection into a
    // confirmed-foreground Notepad that a screenshot showed empty.
    //
    // GetFocus is thread-local - it reports the focused control of the CALLING
    // thread's input queue, so it is only meaningful between AttachThreadInput
    // calls (already declared above for exactly that reason).
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern IntPtr GetFocus();

    public const uint WM_CHAR = 0x0102;

    public const int SW_RESTORE = 9;
    public const int SW_MINIMIZE = 6;
    public const int SW_MAXIMIZE = 3;
    public const uint SWP_NOZORDER = 0x0004;
    public const uint SWP_NOACTIVATE = 0x0010;
    public static readonly IntPtr HWND_TOP = IntPtr.Zero;

    // sec 7.7 (step 5, desktop gaps) - wallpaper engine. SPI_SETDESKWALLPAPER
    // (0x0014) with SPIF_UPDATEINIFILE|SPIF_SENDCHANGE (0x03) persists the
    // change across reboots and broadcasts WM_SETTINGCHANGE so other apps
    // (Explorer) pick it up immediately.
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, string pvParam, uint fWinIni);
    public const uint SPI_SETDESKWALLPAPER = 0x0014;
    public const uint SPIF_UPDATEINIFILE = 0x01;
    public const uint SPIF_SENDCHANGE = 0x02;

    // Same export, integer pvParam. Needed for the foreground-lock timeout,
    // whose pvParam is a value, not a string - the declaration above marshals
    // pvParam as a string and cannot express it.
    [DllImport("user32.dll", SetLastError = true, EntryPoint = "SystemParametersInfoW", CharSet = CharSet.Unicode)]
    public static extern bool SystemParametersInfoValue(uint uiAction, uint uiParam, IntPtr pvParam, uint fWinIni);
    public const uint SPI_GETFOREGROUNDLOCKTIMEOUT = 0x2000;
    public const uint SPI_SETFOREGROUNDLOCKTIMEOUT = 0x2001;

    // BUG-280: closing a window whose owning process reports MainWindowHandle
    // == 0. .NET's Process.CloseMainWindow() posts WM_CLOSE to MainWindowHandle
    // -- the exact handle that is zero for a rundll32-hosted Control Panel
    // dialog -- so the message has to be addressed to the enumerated top-level
    // handle instead. There was no WM_CLOSE path anywhere in this file before.
    //
    // SendMessageTimeout, not SendMessage and not PostMessage:
    //   - SendMessage blocks until the target's message loop replies, so one
    //     modal or hung dialog would wedge this single-threaded adapter for the
    //     rest of the session.
    //   - PostMessage returns instantly but reports nothing about delivery, so
    //     a dropped message would be indistinguishable from a refused close.
    // SMTO_ABORTIFHUNG gives up rather than blocking. Its return value is still
    // NOT the oracle for "the window closed" -- a dialog can acknowledge
    // WM_CLOSE and stay open on a confirmation prompt. IsWindow is the oracle.
    //
    // NOTE the value 0x0010 already appears in this class twice, as
    // MOUSEEVENTF_RIGHTUP and SWP_NOACTIVATE. Those are unrelated messages that
    // happen to share a number; do not reuse either name for a window message.
    public const uint WM_CLOSE = 0x0010;
    public const uint SMTO_ABORTIFHUNG = 0x0002;

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr hWnd);
}
'@ -Language CSharp

# ---- Helpers ----

function Write-Response($ok, $resultOrError) {
    # Echo the current command's id (set by the main loop) so the Node parent can
    # correlate responses to commands - a late response from a timed-out command
    # must never be matched to the next command in flight.
    if ($ok) {
        $payload = @{ ok = $true; result = $resultOrError }
    } else {
        $payload = @{ ok = $false; error = $resultOrError }
    }
    if ($null -ne $script:CurrentCmdId) { $payload.id = $script:CurrentCmdId }
    $json = ConvertTo-Json -Depth 8 -Compress $payload
    # Ensure single line output (no newlines from ConvertTo-Json)
    $json = $json -replace "`r`n", ' ' -replace "`n", ' '
    # BUG-038 fix layer 2: escape every non-ASCII char as \uXXXX so the emitted line
    # is pure ASCII and survives ANY console/pipe encoding intact. \uXXXX inside JSON
    # strings is always valid, and non-ASCII never appears in JSON structural syntax,
    # so a blanket replace on the serialized text is safe.
    $json = [System.Text.RegularExpressions.Regex]::Replace($json, '[^\x20-\x7E]', {
        param($m) '\u{0:x4}' -f [int][char]$m.Value
    })
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

function Get-RectBounds($rect) {
    $x = if ([double]::IsInfinity($rect.X)) { -1 } else { [int]$rect.X }
    $y = if ([double]::IsInfinity($rect.Y)) { -1 } else { [int]$rect.Y }
    $w = if ([double]::IsInfinity($rect.Width) -or $rect.Width -lt 0) { 0 } else { [int]$rect.Width }
    $h = if ([double]::IsInfinity($rect.Height) -or $rect.Height -lt 0) { 0 } else { [int]$rect.Height }
    return @{ x = $x; y = $y; width = $w; height = $h }
}

function Send-VkKey($vk) {
    if (-not (Test-InputLandingAllowed 'keys')) { $script:LastVkSent = 0; return }
    # BUG-485: whole structs come from the C# factory - PowerShell nested field
    # assignment zeroes them on 5.1.
    $inputs = @(
        [NativeInput]::MakeKey([uint16]$vk, 0, 0),
        [NativeInput]::MakeKey([uint16]$vk, 0, [NativeInput]::KEYEVENTF_KEYUP)
    )
    # Capture SendInput's return (count of events actually injected) into a
    # script-scope var instead of [void]-discarding it, so callers can tell a
    # silent no-op (0 = blocked by UIPI/higher-integrity foreground) from a
    # real keypress. Assigned (not emitted) so void callers stay unaffected.
    $script:LastVkSent = [NativeInput]::SendInput(2, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
}

# Media key VK codes
$MEDIA_KEYS = @{
    play_pause = 0xB3
    next_track = 0xB0
    prev_track = 0xB1
    volume_up  = 0xAF
    volume_down = 0xAE
    volume_mute = 0xAD
}

function Send-MediaKey($keyName) {
    $vk = $MEDIA_KEYS[$keyName]
    if (-not $vk) {
        return @("Unknown media key: $keyName. Valid: $($MEDIA_KEYS.Keys -join ', ')")
    }
    Send-VkKey $vk
    return $null
}

# ---- SMTC session selection (BUG-348) ----
#
# ONE selector, shared by the read path (Handle-MediaStatus) and the control path
# (Send-SmtcControl). The comment below already CLAIMED they used the same session;
# they did not - both called $mgr.GetCurrentSession() independently, so a status
# poll and the next transport press could act on different apps. Sharing the rule
# is what makes that sentence true.
#
# EVERY LINE HERE EXISTS BECAUSE OF A MEASUREMENT, taken 2026-08-28 on Windows 11
# with PowerShell 5.1 against real SMTC sessions, not from documentation:
#
#   * GetSessions() is SYNCHRONOUS. It is not an IAsyncOperation and must never be
#     passed to Await-WinRTOperation. The expensive await the repair plan predicted
#     does not exist.
#   * $sessions.Count DOES NOT COUNT. The returned System.__ComObject exposes no
#     bindable Count, so PowerShell member-enumerates and returns each element's own
#     scalar Count: with three sessions it answered '1 1 1'. With exactly ONE session
#     it answers 1, which is correct by accident - which is why a one-session machine
#     cannot catch this. @(...).Length is the only reliable count.
#   * $sessions[0] DOES NOT INDEX (PowerShell's scalar-index rule returns the
#     collection), and GetAt() does not exist on the projection.
#   * WORST, and the reason properties are read ONLY from a single session object:
#     resolving a member name against the COLLECTION can blank that member for the
#     REST OF THE RUNSPACE. Every session's SourceAppUserModelId then reads back as
#     an empty string with no error and no exception. This script is spawned once at
#     boot and lives for the whole MYTHOS session, so that would silently empty the
#     media source until a restart.
#   * GetCurrentSession() is NOT reference-equal to any element of GetSessions(), so
#     'is the current session the playing one' cannot be asked by identity. Its
#     playback status is read directly instead.

# Always an ARRAY, never $null - callers take .Length on it.
function Get-SmtcSessions($mgr) {
    # The leading comma is LOAD-BEARING. PowerShell UNROLLS a returned collection,
    # so a bare `return @()` hands the caller $null rather than an empty array -
    # measured. $null.Length happens to be 0, so the promise in this comment would
    # have been false while every caller kept working, until the first one did
    # something an array supports and $null does not.
    if (-not $mgr) { return ,@() }
    try { return ,@($mgr.GetSessions()) } catch { return ,@() }
}

# '' rather than $null on failure, so a caller can compare without a null check. A
# session can vanish between the enumeration and this read.
function Get-SmtcPlaybackStatus($session) {
    if (-not $session) { return '' }
    try { return [string]$session.GetPlaybackInfo().PlaybackStatus } catch { return '' }
}

# Prefer what Windows calls 'current' WHEN IT IS PLAYING; otherwise the first session
# that actually is; otherwise fall back to current.
#
# THIS IS NOT A CLAIM THAT GetCurrentSession() PICKS WRONGLY. Measured with three
# concurrent sessions arranged so the newest was Paused and an older one Playing, it
# returned the PLAYING one - so 'song playing but says paused' does not reproduce for
# the reason the ticket gives, and today this selector agrees with Windows every time.
# It ships anyway because GSMTC is a thin wrapper over the private
# NowPlayingSessionManager and Microsoft documents NO selection rule at all: today's
# preference is an observation of one Windows build, not a contract. This makes the
# rule ours - explicit, shared by both call sites, and the same tomorrow.
#
# Only Playing wins. The enum also carries Closed, Opened, Changing and Stopped, each
# documented with a single tautological sentence, and a ranking that promotes a state
# nobody can define is guessing.
function Get-PrimarySmtcSession($mgr) {
    $script:LastSmtcSelectedBy = 'none'
    $script:LastSmtcPlayingCount = 0
    $current = $null
    try { $current = $mgr.GetCurrentSession() } catch { $current = $null }

    # FAST PATH. Windows' own pick is already playing, so there is nothing to
    # correct and no enumeration is paid. media_status polls every 5 seconds.
    if ((Get-SmtcPlaybackStatus $current) -eq 'Playing') {
        $script:LastSmtcSelectedBy = 'current'
        return $current
    }

    $playing = @()
    foreach ($s in (Get-SmtcSessions $mgr)) {
        if ((Get-SmtcPlaybackStatus $s) -eq 'Playing') { $playing += $s }
    }
    $script:LastSmtcPlayingCount = @($playing).Length

    # THE OVERRIDE, and ONLY when exactly one session is playing.
    #
    # 'first playing session wins' does NOT deliver the invariant this ticket
    # exists for. GetSessions() has no documented ordering, and the read path and
    # the control path enumerate from TWO DIFFERENT manager instances - so with
    # two sessions playing they could pick differently AT THE SAME INSTANT, not
    # merely across time. Refusing to rank when there is no defensible answer is
    # what makes both call sites agree by construction.
    #
    # An alphabetical tiebreak was considered and rejected: two concurrent
    # sessions were measured reporting the SAME AppUserModelId ('powershell.exe',
    # one Playing and one Paused), so a sort looks total and is not.
    #
    # The override is still a real trade rather than a free win: the operator can
    # pick the current session by hand in the media flyout, and a muted background
    # tab that merely reports Playing will outrank their deliberately paused
    # player. SMTC exposes no audibility signal, so that cannot be filtered - only
    # named, which is what selectedBy is for.
    if ($script:LastSmtcPlayingCount -eq 1) {
        $script:LastSmtcSelectedBy = 'playing-override'
        return $playing[0]
    }
    if ($script:LastSmtcPlayingCount -gt 1) {
        # Ambiguous. Keep today's answer and SAY it was ambiguous.
        $script:LastSmtcSelectedBy = 'current-ambiguous'
        return $current
    }

    if ($current) { $script:LastSmtcSelectedBy = 'current-idle' }
    return $current
}

# The name a human reads. The old expression was -replace '^.*.', '' which is
# GREEDY - it strips to the LAST dot, so every unpackaged app collapsed to the same
# three letters and the media widget displayed the literal text 'via exe' for every
# browser and every desktop player. Measured: msedge.exe / chrome.exe / vlc.exe all
# became 'exe', and Spotify became 'SpotifyMusic_zpdnekdrzrea0!Spotify'.
#
# A packaged id is PackageFamilyName!ApplicationId, so the part after the final '!'
# is the app. An unpackaged one is a bare executable file name. Both shapes were
# measured live in a single enumeration.
function Get-SmtcSourceName($appUserModelId) {
    $s = [string]$appUserModelId
    if (-not $s) { return '' }
    if ($s.Contains('!')) {
        $appId = $s.Substring($s.LastIndexOf('!') + 1)
        # A packaged id is PackageFamilyName!ApplicationId, and the ApplicationId
        # is usually the readable half - but a large number of MSIX apps ship the
        # literal generic id 'App', which would make every one of them report the
        # same useless word. Fall back to the package family name, minus the
        # publisher hash after the final underscore.
        if ((-not $appId) -or ($appId.ToLower() -eq 'app')) {
            $s = $s.Substring(0, $s.IndexOf('!'))
            if ($s.Contains('_')) { $s = $s.Substring(0, $s.LastIndexOf('_')) }
        } else {
            $s = $appId
        }
    }
    if ($s.ToLower().EndsWith('.exe')) { $s = $s.Substring(0, $s.Length - 4) }
    if ($s.Contains('.')) { $s = $s.Substring($s.LastIndexOf('.') + 1) }
    return $s
}

# Drive transport (play/pause, next, previous) via the SAME SMTC session the
# media_status read path uses. This controls the active media app directly and
# does NOT depend on SendInput / foreground focus / integrity level - the
# fragile path the global media keys were silently failing on. Returns $true on
# success or an error string on failure (caller can then fall back to VK keys).
function Send-SmtcControl($action) {
    try {
        # BUG-139: use the script-scope type resolved once at startup (see line ~70)
        # instead of re-resolving it on every call.
        $type = $script:SmtcManagerType
        if (-not $type) { return 'SMTC API not available' }
        $mgrOp = $type::RequestAsync()
        $mgr = Await-WinRTOperation $mgrOp $type
        if (-not $mgr) { return 'Failed to get SMTC session manager' }
        $session = Get-PrimarySmtcSession $mgr
        if (-not $session) { return 'No active media session' }
        $op = $null
        switch ($action) {
            'toggle' { $op = $session.TryTogglePlayPauseAsync() }
            'next'   { $op = $session.TrySkipNextAsync() }
            'prev'   { $op = $session.TrySkipPreviousAsync() }
            default  { return "Unknown SMTC action: $action" }
        }
        # Try*Async() return IAsyncOperation<bool>; await the boolean result.
        $result = Await-WinRTOperation $op ([bool])
        if ($result) { return $true }
        return 'SMTC control returned false (session rejected the command)'
    } catch {
        return ('SMTC control failed: ' + $_.Exception.Message)
    }
}

function Send-UnicodeText($text) {
    # Accumulates SendInput's actual injected-event count into $script:LastVkSent
    # (same honest-failure pattern as Send-VkKey/BUG-042) so callers can tell a
    # silently-blocked type (UIPI/higher-integrity foreground) from a real one.
    $script:LastVkSent = 0
    # Send each character as a Unicode key event pair (down + up)
    foreach ($ch in $text.ToCharArray()) {
        if (-not (Test-InputLandingAllowed 'keys')) { break }
        $inputs = @(
            [NativeInput]::MakeKey(0, [uint16][int]$ch, [NativeInput]::KEYEVENTF_UNICODE),
            [NativeInput]::MakeKey(0, [uint16][int]$ch, ([NativeInput]::KEYEVENTF_UNICODE -bor [NativeInput]::KEYEVENTF_KEYUP))
        )
        $script:LastVkSent += [NativeInput]::SendInput(2, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
        # Small delay between characters to avoid overwhelming the target
        Start-Sleep -Milliseconds 5
    }
}

# ---- Command Handlers ----

# FIX 7: env-derived, portable app-path resolution chain. KnownApps' per-user
# paths go stale the moment an app is reinstalled via a different channel -
# e.g. Slack installed as a Microsoft Store package is registered under
# HKCU:\...\App Paths\slack.exe, not %LOCALAPPDATA%. No machine-specific path
# is ever hardcoded here (portability rule).
function Resolve-AppPathFromRegistry($name) {
    $exeName = if ($name -match '\.exe$') { $name } else { $name + '.exe' }
    $roots = @(
        'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths',
        'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths'
    )
    foreach ($root in $roots) {
        try {
            # -LiteralPath: with -Path, "p*" expanded and resolved PowerShell.exe (B2a review, 2026-09-29).
            $key = Get-Item -LiteralPath (Join-Path $root $exeName) -ErrorAction Stop
            $resolved = $key.GetValue('')
            if ($resolved -and (Test-Path -LiteralPath $resolved)) { return $resolved }
        } catch { }
    }
    return $null
}

function Resolve-AppViaStartApps($name) {
    # BUG-272 T1: this used to take the FIRST Start-Apps entry whose display name
    # merely CONTAINED the requested name, unanchored. Asking for "code" could
    # therefore launch an entirely different application whose name happens to
    # contain those four letters -- the wrong app STARTED, not merely
    # misidentified afterwards. BUG-272 blamed only the process-name rung
    # downstream; fixing that alone would have left MYTHOS opening the wrong
    # program and simply labelling it honestly.
    #
    # Ranked instead of first-match: exact, then prefix, then substring. The
    # substring tier is kept because it is genuinely useful ("word" ->
    # "Microsoft Word"), but it can no longer beat an exact hit that sorts later.
    try {
        $apps = @(Get-StartApps -ErrorAction Stop)
        $exact = $apps | Where-Object { $_.Name -ieq $name } | Select-Object -First 1
        if ($exact) { return $exact }
        $prefix = $apps | Where-Object { $_.Name -like "$name*" } | Sort-Object { $_.Name.Length } | Select-Object -First 1
        if ($prefix) { return $prefix }
        $sub = $apps | Where-Object { $_.Name -like "*$name*" } | Sort-Object { $_.Name.Length } | Select-Object -First 1
        if ($sub) { return $sub }
    } catch { }
    return $null
}

# FIX 6: known desktop-app resolver. Several common apps install to per-user
# AppData paths with no PATH entry and no registered "App Path" - Start-Process
# -FilePath "<name>" can't resolve them, so they fell through to the generic
# attempt below and failed (or, before FIX 4, silently opened File Explorer /
# a browser search instead). Env-derived only (portability rule - no hardcoded
# user paths), so this resolves correctly for any installed user's account.
# Keep this list short; easy to extend.
$script:KnownApps = @{
    'slack'   = @{ path = (Join-Path $env:LOCALAPPDATA 'slack\slack.exe') }
    'discord' = @{ path = (Join-Path $env:LOCALAPPDATA 'Discord\Update.exe'); args = @('--processStart', 'Discord.exe'); procName = 'Discord' }
    'teams'   = @{ path = (Join-Path $env:LOCALAPPDATA 'Microsoft\Teams\current\Teams.exe') }
}

# BUG-notepad-typing: MSIX/UWP-packaged apps (confirmed live: Windows 11's
# Microsoft.WindowsNotepad package) resolve through a thin registry-App-Paths
# or generic Start-Process launcher that hands activation off via COM and
# exits within about a second - Start-Process's own -PassThru handle then
# refers to a pid that is already gone by the time any subsequent
# focus_window/ui_type call tries to use it, so those calls fail (or worse,
# silently act on whatever unrelated window happens to have OS focus). This
# is the same class of bug the AUDIT FIX below already solved for Squirrel-
# style bootstrappers (Discord/Slack/Teams) by re-resolving the real process
# by name after launch - generalized here for any launch path that can hit
# it, not just the KnownApps table.
function Resolve-RealProcessAfterLaunch($StartedProc, $Name) {
    # A bare "does the pid still exist" check is not enough: some single-
    # instance packaged apps (confirmed live: Windows 11's Notepad) spawn a
    # genuinely new, persistently-running process on a second launch that
    # NEVER acquires its own top-level window at all -- activation is instead
    # handed to whichever same-named process already owns a window. Poll
    # briefly for the started pid to gain a real window (covers the normal
    # case, including packaged apps that are just slow to create one), then
    # fall back to any same-named process that already has one.
    for ($i = 0; $i -lt 6; $i++) {
        try {
            $p = Get-Process -Id $StartedProc.Id -ErrorAction Stop
            if ($p.MainWindowHandle -ne 0) { return @{ pid = $p.Id; processName = $p.ProcessName } }
        } catch {
            break
        }
        Start-Sleep -Milliseconds 300
    }
    # -Name is an EXACT match in PowerShell, so this rung was never the
    # substring problem -- but it still has to report WHICH process it found, or
    # the Node side has nothing to check the requested name against (BUG-272 T1).
    $named = Get-Process -Name $Name -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
    if ($named) { return @{ pid = $named.Id; processName = $named.ProcessName } }
    return $null
}

# Resolve a windowed process for an app by NAME ALONE, with no started process to
# start from. Needed for the shell:AppsFolder launch path (Store/MSIX apps such as
# Windows 11 Notepad and WhatsApp), which used to return no pid at all -- and a
# missing pid is not cosmetic: from-pc.js then cannot foreground the target, so
# ui_type falls back to "type into whatever has focus", which after a human clicks
# Approve in the dashboard is MYTHOS's own window. That is the reproduced
# wrong-window typing bug.
#
# Polls because packaged-app activation is asynchronous: the window belongs to a
# process that may not exist yet when Start-Process returns. Never throws:
# StartTime is access-denied on protected processes, so ordering is by pid (newer
# processes get higher pids) rather than by start time.
#
# WAVE 1, and this is the whole point of the function now: matching on WINDOW
# TITLE is not resolution. It used to be the third fallback and it returned a
# bare pid indistinguishable from a real process-name match, which produced the
# 2026-07-31 11:25:57 failure: launch_app("notepad") matched the operator's IDE
# because its title read "Agent_OS-main - Antigravity IDE - Fix notepad
# typing...". Two ui_type calls then put 23 characters each into the IDE, and
# from-pc.js's honesty cross-check PASSED because the landed pid and the target
# pid were the same wrong pid (16800). A Ctrl+N intended to give Notepad a fresh
# document went to the IDE too.
#
# So: a process-name match is a RESOLUTION; a title match is at most a CANDIDATE
# for a human (or the model) to disambiguate out loud. Returns
#   @{ pid = <id>; matchedBy = 'process' }                     -- usable
#   @{ pid = <id>; matchedBy = 'title'; title = <window text> } -- NOT usable as the target
#   $null
# A title hit deliberately does NOT short-circuit the poll: we keep waiting for a
# real process to appear and only fall back to the candidate at the deadline,
# because "the app is still starting" is far more common than "the app is named
# after someone else's window title".
function Resolve-WindowedProcessByName($Name, $TimeoutMs) {
    if (-not $Name) { return $null }
    if (-not $TimeoutMs) { $TimeoutMs = 6000 }
    $needle = ([string]$Name).Trim()
    if ($needle.ToLowerInvariant().EndsWith('.exe')) { $needle = $needle.Substring(0, $needle.Length - 4) }
    $needle = $needle -replace '\s', ''
    if (-not $needle) { return $null }

    $candidate = $null
    $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $windowed = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })
            # Exact process-name match wins, then a partial one. Both are real
            # resolutions and return immediately.
            # BUG-272 T1: an EXACT process-name match is a resolution. An
            # unanchored SUBSTRING match is a CANDIDATE, and conflating the two is
            # how launch_app("code") returned the operator's "ZCode" CLI as a
            # fully verified launch: 'ZCode' -like '*code*' is true, and the old
            # code labelled that hit matchedBy='process', indistinguishable from
            # a real match. Same epistemic class as the title rung below, which
            # WAVE 1 already demoted for exactly this reason -- this extends that
            # rule to substring process names.
            $hit = $windowed | Where-Object { ($_.ProcessName -replace '\s', '') -ieq $needle } |
                Sort-Object Id -Descending | Select-Object -First 1
            if ($hit) { return @{ pid = $hit.Id; matchedBy = 'process'; processName = $hit.ProcessName } }

            $partial = $windowed | Where-Object { ($_.ProcessName -replace '\s', '') -like ('*' + $needle + '*') } |
                Sort-Object Id -Descending | Select-Object -First 1
            if ($partial) { return @{ pid = $partial.Id; matchedBy = 'partial'; processName = $partial.ProcessName } }

            # Title-only hit: remember it, keep polling for a real process.
            if (-not $candidate) {
                $titleHit = $windowed | Where-Object { $_.MainWindowTitle -and (($_.MainWindowTitle -replace '\s', '') -like ('*' + $needle + '*')) } |
                    Sort-Object Id -Descending | Select-Object -First 1
                if ($titleHit) {
                    $candidate = @{ pid = $titleHit.Id; matchedBy = 'title'; title = $titleHit.MainWindowTitle }
                }
            }
        } catch { }
        Start-Sleep -Milliseconds 300
    }
    if ($candidate) { return $candidate }
    return $null
}

# Build a launch_app response without ever presenting a title match as the
# launched app. Shared by all three launch paths (registry App Paths,
# shell:AppsFolder, bare Start-Process) so the rule cannot hold in one and leak
# in another.
#
# A resolved launch carries `pid` + resolved:$true. An unresolved one carries NO
# `pid` at all - deliberately, because from-pc.js keys lastLaunchedPid and the
# fresh-document Ctrl+N off its presence, and a pid it cannot trust is worse than
# no pid: no pid degrades to "I could not confirm which window", while a wrong
# pid types into a stranger's window and reports success.
function New-LaunchResult($Name, $ResolvedPid, $Resolution, $Via) {
    $r = @{ name = $Name; launched = $true }
    if ($Via) { $r.resolvedVia = $Via }

    # BUG-272 T1: every resolved payload now carries resolvedName -- the REAL
    # ProcessName of the process we settled on. $r.name is and always was the
    # name the CALLER asked for, and from-pc.js built its evidence "observed"
    # field out of that echo, so the proof of a launch was the request itself
    # plus a pid. Circular: the wrong process passed every honesty gate.
    if ($ResolvedPid) {
        if ($ResolvedPid -is [hashtable]) {
            $r.pid = $ResolvedPid.pid; $r.resolvedName = $ResolvedPid.processName
        } else {
            $r.pid = $ResolvedPid
        }
        $r.resolved = $true; $r.matchedBy = 'process'
        return $r
    }
    if ($Resolution -and $Resolution.matchedBy -eq 'process') {
        $r.pid = $Resolution.pid; $r.resolved = $true; $r.matchedBy = 'process'
        if ($Resolution.processName) { $r.resolvedName = $Resolution.processName }
        return $r
    }

    $r.resolved = $false
    # A substring hit is a candidate, exactly like a title hit: named, offered,
    # never silently adopted as the target of a later ui_type.
    if ($Resolution -and $Resolution.matchedBy -eq 'partial') {
        $r.matchedBy = 'partial'
        $r.candidatePid = $Resolution.pid
        $r.resolvedName = $Resolution.processName
        $r.note = ('No process is named exactly "' + $Name + '". One windowed process''s name merely CONTAINS it (' +
                   $Resolution.processName + '), which is not the same thing and is NOT being targeted. ' +
                   'Confirm which app is meant, or call list_windows.')
        return $r
    }
    if ($Resolution -and $Resolution.matchedBy -eq 'title') {
        $r.matchedBy = 'title'
        $r.candidatePid = $Resolution.pid
        $r.candidateTitle = $Resolution.title
        $r.note = ('No process named like "' + $Name + '" owns a window. One unrelated window''s TITLE mentions it (' +
                   $Resolution.title + '), which is not the same thing and is NOT being targeted. Ask which window is meant, or launch the app again.')
    } else {
        $r.note = 'launched but no windowed process matching the name could be confirmed; a later focus_window/ui_type has no trustworthy target.'
    }
    return $r
}

# B2a (2026-09-29 audit): RESOLUTION, separated from launching. The ladder is
# the one Handle-LaunchApp always walked - Spotify, KnownApps (with their fixed
# args), registry App Paths, Start Apps - and then it STOPS. The generic
# `Start-Process -FilePath $name` that used to follow handed the raw,
# model-chosen string to ShellExecute, which runs cmd, powershell, a full path,
# a UNC path, ms-settings:, a .cpl - with no confirmation, because launch_app is
# tier 2. Unresolved now means unresolved.
# Read-only: registry reads and Get-StartApps. Nothing is started here. The Node
# side (effectors/launch-app.js + launch-policy.js) decides whether the record
# may run at all, and the operator approves anything that is not an ordinary app.
function Resolve-LaunchTarget($name) {
    if (-not $name) { return @{ resolved = $false; reason = 'App name is required.' } }
    $name = [string]$name
    # A path, a URI or a command line is not an app name (effectors/launch-app.js
    # refuses these first; this is the same rule where the lookup happens).
    if ($name -match '[\\/:]') { return @{ resolved = $false; reason = 'not-an-app-name' } }
    # Wildcards: -like below (Start Apps) would expand them, so "p*" meant "any app starting with p".
    if ($name -match '[\*\?\[\]]') { return @{ resolved = $false; reason = 'wildcard-in-name' } }
    if ($name -ieq 'spotify') { return @{ resolved = $true; kind = 'spotify'; identity = 'spotify'; fixedArgs = @() } }
    $attempted = @()
    $known = $script:KnownApps[$name.ToLowerInvariant()]
    if ($known) {
        if (Test-Path -LiteralPath $known.path) {
            $fixed = @()
            if ($known.args) { $fixed = @($known.args) }
            $rec = @{ resolved = $true; kind = 'known'; identity = $name.ToLowerInvariant(); executable = $known.path; fixedArgs = $fixed }
            if ($known.procName) { $rec.procName = $known.procName }
            return $rec
        }
        $attempted += ('KnownApps path missing on disk: ' + $known.path)
    }
    $regPath = Resolve-AppPathFromRegistry $name
    if ($regPath) { return @{ resolved = $true; kind = 'app-paths'; identity = $name; executable = $regPath; fixedArgs = @() } }
    $attempted += 'registry App Paths: no match'
    $entry = Resolve-AppViaStartApps $name
    if ($entry) { return @{ resolved = $true; kind = 'start-apps'; identity = $name; appId = [string]$entry.AppID; startName = [string]$entry.Name; fixedArgs = @() } }
    $attempted += 'Get-StartApps: no match'
    return @{ resolved = $false; reason = ('no application matches "' + $name + '". Tried: ' + ($attempted -join '; ')) }
}

# B2a: launch EXACTLY a record resolve_app produced - never a name. The Node side
# hands back the same record it resolved (and, for anything that is not an
# ordinary app, only after the operator approved that record). Each kind is
# re-validated here against this script's own tables before anything starts,
# because the record arrives from outside this process and this is the last
# place a path or an argument could be smuggled in.
function Handle-LaunchApp($name, $target) {
    if (-not $target) { return 'launch_app needs a resolved target: call resolve_app first (the by-name launch was removed on 2026-09-29).' }
    $name = [string]$name
    $kind = [string]$target.kind
    try {
        switch ($kind) {
            'spotify' {
                # The bare scheme only: tracks and searches go through open_uri.
                Start-Process 'spotify:' -ErrorAction Stop
                Start-Sleep -Milliseconds 1500
                $proc = Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($proc) { return @{ pid = $proc.Id; name = $name; launched = $true } }
                return @{ name = $name; launched = $true; note = 'launched via URI scheme' }
            }
            'known' {
                $known = $script:KnownApps[[string]$target.identity]
                if (-not $known -or $known.path -ne [string]$target.executable) { return 'launch_app refused: that record does not match this script''s own KnownApps table.' }
                if (-not (Test-Path -LiteralPath $known.path)) { return ('launch_app: ' + $known.path + ' is no longer on disk.') }
                # The TABLE's arguments, never the record's (Discord's
                # --processStart Discord.exe is the only one today).
                $procArgs = @{ FilePath = $known.path; PassThru = $true; ErrorAction = 'Stop' }
                if ($known.args) { $procArgs.ArgumentList = $known.args }
                $proc = Start-Process @procArgs
                Start-Sleep -Milliseconds 500
                # AUDIT FIX: launcher-style entries (Discord's Squirrel Update.exe)
                # spawn the real app and exit - resolve the real process by name.
                if ($known.procName) {
                    Start-Sleep -Milliseconds 1000
                    $real = Get-Process -Name $known.procName -ErrorAction SilentlyContinue | Select-Object -First 1
                    if ($real) { return @{ pid = $real.Id; name = $name; launched = $true } }
                    return @{ name = $name; launched = $true; note = 'launched via bootstrapper; app process not yet visible' }
                }
                return @{ pid = $proc.Id; name = $name; launched = $true }
            }
            'app-paths' {
                $exe = [string]$target.executable
                if (-not [System.IO.Path]::IsPathRooted($exe) -or $exe -notmatch '\.exe$' -or -not (Test-Path -LiteralPath $exe -PathType Leaf)) {
                    return 'launch_app refused: the resolved executable is not a rooted .exe on disk.'
                }
                # Re-resolve the name through the registry and require the SAME path:
                # the checks above accept any rooted .exe, so without this a record
                # naming an arbitrary executable would pass (B2a review, 2026-09-29).
                if ((Resolve-AppPathFromRegistry ([string]$target.identity)) -ne $exe) {
                    return 'launch_app refused: that record does not match what App Paths resolves for this name.'
                }
                # No ArgumentList: no arguments are ever passed on this path.
                $proc = Start-Process -FilePath $exe -PassThru -ErrorAction Stop
                Start-Sleep -Milliseconds 500
                $realPid = Resolve-RealProcessAfterLaunch $proc $name
                $resolution = $null
                if (-not $realPid) { $resolution = Resolve-WindowedProcessByName $name 6000 }
                return (New-LaunchResult $name $realPid $resolution 'registry-app-paths')
            }
            'start-apps' {
                $appId = [string]$target.appId
                # Re-resolve the name and require the SAME entry, as for app-paths
                # above: "any existing AppID" would accept a record naming another app.
                $entry = Resolve-AppViaStartApps ([string]$target.identity)
                if (-not $entry -or [string]$entry.AppID -ne $appId) { return 'launch_app refused: that record does not match what the Start menu resolves for this name.' }
                Start-Process ('shell:AppsFolder\' + $appId) -ErrorAction Stop
                Start-Sleep -Milliseconds 800
                # A Store/UWP activation has no launcher process to follow, but the
                # app it activates owns a real windowed process - find it by name.
                $resolution = Resolve-WindowedProcessByName $name 8000
                return (New-LaunchResult $name $null $resolution 'start-apps')
            }
            default { return ('launch_app refused: unknown target kind "' + $kind + '".') }
        }
    } catch {
        return ('Failed to launch "' + $name + '": ' + $_.Exception.Message)
    }
}

# B2a: the only URIs MYTHOS opens for itself - a Spotify track or search, and a
# WhatsApp chat - as one narrow operation instead of launch_app's old
# "Start-Process whatever-string". effectors/launch-app.js validates first; this
# re-validates, because it is the last thing before ShellExecute.
$script:AllowedUriPatterns = @(
    '^spotify:track:[A-Za-z0-9]{22}$',
    '^spotify:search:[A-Za-z0-9%._~!*''()\-]{1,2000}$',
    '^whatsapp://send\?phone=[1-9][0-9]{7,14}$'
)
function Handle-OpenUri($uri) {
    $uri = [string]$uri
    $allowed = $false
    foreach ($p in $script:AllowedUriPatterns) { if ($uri -cmatch $p) { $allowed = $true; break } }
    if (-not $allowed) { return 'open_uri refused: only a Spotify track or search, or a WhatsApp chat link, may be opened this way.' }
    try {
        Start-Process $uri -ErrorAction Stop
        if ($uri -clike 'spotify:*') {
            Start-Sleep -Milliseconds 1500
            $proc = Get-Process -Name 'Spotify' -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($proc) { return @{ pid = $proc.Id; name = $uri; launched = $true } }
        }
        return @{ name = $uri; launched = $true }
    } catch {
        return ('Failed to open ' + $uri + ': ' + $_.Exception.Message)
    }
}

# FIX 5: "show desktop" previously had no dedicated tool, so the planner fell
# back to launch_app("explorer") - opening a File Explorer window instead of
# minimizing everything. Shell.Application's MinimizeAll performs the same
# minimize-all action as the taskbar's "Show desktop" corner button, but is
# one-directional (always minimizes; the real corner button toggles back to
# restore all on a second press) - arguably the better semantic for a voice
# command anyway, since "show desktop" said twice should not un-minimize
# everything. No P/Invoke needed.
function Handle-ShowDesktop {
    try {
        $shell = New-Object -ComObject Shell.Application
        $shell.MinimizeAll()
        return @{ shown = $true }
    } catch {
        return ('Show desktop failed: ' + $_.Exception.Message)
    }
}

function Handle-ListWindows {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = [System.Windows.Automation.Condition]::TrueCondition
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    $windows = @()
    $skipped = 0
    foreach ($child in $all) {
        # A window can close between FindAll() enumerating it and this loop
        # reading its .Current properties - the AutomationElement COM handle
        # then throws ElementNotAvailableException on ANY property access.
        # Previously only the Get-Process lookup below was guarded; a throw
        # from ProcessId/Name/ClassName/BoundingRectangle itself aborted the
        # whole foreach, failing list_windows entirely for one stale handle
        # among possibly dozens. Skip just that window and keep going.
        try {
            $procId = $child.Current.ProcessId
            $name = $child.Current.Name
            $cls = $child.Current.ClassName
            $rect = Get-RectBounds $child.Current.BoundingRectangle
            # BUG-122 instrumentation (2026-08-06). Closing a Brave window was
            # unreliable, and list_windows appeared to report two windowed Brave
            # processes for one visible window - appeared, because nothing in the
            # reply could tell two DISTINCT top-level windows apart from two rows
            # describing the SAME one. The native handle is what distinguishes
            # them: two rows sharing one hwnd is a duplicate to be deduped here,
            # two rows with different hwnds is a real second window (a Chromium
            # helper, say) and close_window's target choice is the thing at fault.
            # Additive field, reported honestly as '0' when UIA has no handle.
            $hwnd = $child.Current.NativeWindowHandle
        } catch {
            $skipped++
            continue
        }
        try {
            $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
            $procName = if ($proc) { $proc.ProcessName } else { 'unknown' }
        } catch { $procName = 'unknown' }
        $windows += @{
            pid = $procId
            processName = $procName
            title = $name
            className = $cls
            rect = $rect
            visible = ($rect.width -gt 0 -and $rect.height -gt 0)
            hwnd = ([string]$hwnd)   # BUG-122 instrumentation - see above
        }
    }
    return @{ windows = $windows; total = $windows.Count; skipped = $skipped }
}

# V8 (Phase 4): active-window sensor handler. Returns the foreground window's
# {pid, processName, title, hwnd}. Used by the window-sensor to emit
# perception.window events with structured app/title metadata (distinct from
# screen-sensor which produces free-text vision captions).
function Handle-ActiveWindow {
    $hwnd = [NativeInput]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) {
        return @{ app = ''; title = ''; pid = 0; hwnd = '0' }
    }
    # Title (max 512 chars - generous, the sensor slices to 120 anyway)
    $sb = New-Object System.Text.StringBuilder 512
    [void][NativeInput]::GetWindowText($hwnd, $sb, 512)
    $title = $sb.ToString()
    # PID -> process name
    $pidVal = 0
    [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
    $procName = 'unknown'
    if ($pidVal -gt 0) {
        try {
            $proc = Get-Process -Id $pidVal -ErrorAction SilentlyContinue
            if ($proc) { $procName = $proc.ProcessName }
        } catch { }
    }
    return @{
        app = $procName
        title = $title
        pid = $pidVal
        hwnd = $hwnd.ToString()
    }
}

function Handle-FocusWindow($TargetPid) {
    if (-not $TargetPid) { return 'PID is required.' }
    try {
        $proc = Get-Process -Id $TargetPid -ErrorAction Stop
        $hwnd = $proc.MainWindowHandle
        if ($hwnd -eq [IntPtr]::Zero) {
            # BUG-385: name the recovery, the way the stale-pid failure beside it
            # already does. Measured over the union of both vaults, focus_window's
            # six recorded failures are three classes: 3 stale pid, 2 of THIS one,
            # 1 genuine foreground-lock. This was the only class that told the
            # caller nothing to do next, so the model retries the same dead pid.
            # `list_windows` is the right answer here for the same reason it is the
            # right answer to a stale pid: it enumerates WINDOWED processes, so a
            # pid missing from it settles the question. A process can be alive and
            # have no window (a service, a tray-only app, a launcher stub that has
            # already handed off) and no ladder rung can conjure one.
            return ('Process ' + $TargetPid + ' has no main window, so nothing was focused. Call list_windows to get the pid of the window you want.')
        }
        # Restore if minimized, then bring to foreground
        [NativeInput]::ShowWindow($hwnd, [NativeInput]::SW_RESTORE) | Out-Null
        Start-Sleep -Milliseconds 100

        # FIX 2: SetForegroundWindow's return was previously discarded, so this
        # handler always reported focused:true even when Windows' foreground-lock
        # silently denied the request (a background process may only steal
        # foreground if it's attached to the current foreground thread's input
        # queue). AttachThreadInput bridges that gap for the duration of the
        # call; detach again in finally regardless of outcome.
        $fgHwndBefore = [NativeInput]::GetForegroundWindow()
        $fgThreadId = 0
        [void][NativeInput]::GetWindowThreadProcessId($fgHwndBefore, [ref]$fgThreadId)
        $ourThreadId = [NativeInput]::GetCurrentThreadId()
        $attached = $false
        if ($fgThreadId -ne 0 -and $fgThreadId -ne $ourThreadId) {
            $attached = [NativeInput]::AttachThreadInput($ourThreadId, $fgThreadId, $true)
        }
        try {
            [NativeInput]::SetForegroundWindow($hwnd) | Out-Null
        } finally {
            if ($attached) { [void][NativeInput]::AttachThreadInput($ourThreadId, $fgThreadId, $false) }
        }
        Start-Sleep -Milliseconds 50

        # Verify it actually took instead of trusting the return value blind -
        # SetForegroundWindow can return true yet still be denied in edge cases.
        $method = 'attach-thread-input'

        # ESCALATION LADDER (2026-07-31). AttachThreadInput alone was denied 5/5 in
        # live testing, and a denied focus means ui_type has no target - which is
        # how keystrokes ended up in MYTHOS's own window. Two further attempts,
        # both self-contained (no cooperation needed from the foreground app):
        #
        #   2. Drop SPI_..._FOREGROUNDLOCKTIMEOUT to 0. That timeout is the whole
        #      reason the lock exists; it is restored in the finally below so this
        #      never leaks a system-wide setting change.
        #   3. Minimize then restore. A restore is an activation Windows performs
        #      itself, so it is allowed where a direct steal is not. Visibly
        #      flickers the window, hence last.
        $lockTimeoutChanged = $false
        $savedTimeout = [IntPtr]::Zero
        try {
            if ([NativeInput]::GetForegroundWindow() -ne $hwnd) {
                $method = 'foreground-lock-timeout'
                try {
                    $buf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal(4)
                    try {
                        if ([NativeInput]::SystemParametersInfoValue([NativeInput]::SPI_GETFOREGROUNDLOCKTIMEOUT, 0, $buf, 0)) {
                            $savedTimeout = [IntPtr][System.Runtime.InteropServices.Marshal]::ReadInt32($buf)
                        }
                    } finally {
                        [System.Runtime.InteropServices.Marshal]::FreeHGlobal($buf)
                    }
                    if ([NativeInput]::SystemParametersInfoValue([NativeInput]::SPI_SETFOREGROUNDLOCKTIMEOUT, 0, [IntPtr]::Zero, [NativeInput]::SPIF_SENDCHANGE)) {
                        $lockTimeoutChanged = $true
                    }
                } catch { }
                [NativeInput]::SetForegroundWindow($hwnd) | Out-Null
                Start-Sleep -Milliseconds 60
            }

            if ([NativeInput]::GetForegroundWindow() -ne $hwnd) {
                $method = 'minimize-restore'
                [NativeInput]::ShowWindow($hwnd, [NativeInput]::SW_MINIMIZE) | Out-Null
                Start-Sleep -Milliseconds 120
                [NativeInput]::ShowWindow($hwnd, [NativeInput]::SW_RESTORE) | Out-Null
                Start-Sleep -Milliseconds 180
                [NativeInput]::SetForegroundWindow($hwnd) | Out-Null
                Start-Sleep -Milliseconds 80
            }
        } finally {
            if ($lockTimeoutChanged) {
                try { [void][NativeInput]::SystemParametersInfoValue([NativeInput]::SPI_SETFOREGROUNDLOCKTIMEOUT, 0, $savedTimeout, [NativeInput]::SPIF_SENDCHANGE) } catch { }
            }
        }

        if ([NativeInput]::GetForegroundWindow() -ne $hwnd) {
            return ('Failed to bring PID ' + $TargetPid + ' to the foreground (blocked by the OS foreground-lock; tried thread-attach, lock-timeout override and minimize/restore).')
        }

        # WAVE 9 (BUG-060) - foreground is not the same as visible. Windows will
        # happily name a MINIMIZED window as foreground, and on 2026-07-31 that is
        # exactly what happened: focus_window returned focused:true while Notepad
        # sat at -32000,-32000, so the operator watched an empty desktop while
        # MYTHOS reported success. One more restore, then an honest failure.
        if ([NativeInput]::IsIconic($hwnd)) {
            [NativeInput]::ShowWindow($hwnd, [NativeInput]::SW_RESTORE) | Out-Null
            Start-Sleep -Milliseconds 200
            if ([NativeInput]::IsIconic($hwnd)) {
                return ('PID ' + $TargetPid + ' is the foreground window but is still MINIMIZED after a restore, so nothing is visible on screen and typing into it cannot be trusted.')
            }
            $method = $method + '+restore-iconic'
        }
        return @{ pid = $TargetPid; focused = $true; visible = $true; method = $method }
    } catch {
        return ('Cannot focus PID ' + $TargetPid + ': ' + $_.Exception.Message)
    }
}

function Resolve-TopLevelWindowByPid($TargetPid) {
    # BUG-280. Answers "does this PID own a top-level window?" using the SAME
    # enumeration Handle-ListWindows answers list_windows with -- the UIA
    # desktop's direct children -- so the two commands can never disagree about
    # whether a window exists. That disagreement was the whole defect: on
    # 2026-08-20 list_windows reported Mouse Properties (rundll32 pid 11500,
    # className #32770, a real hwnd, visible:true) while close_window on the
    # same pid replied "has no window to close".
    #
    # Deliberately NOT a Get-Process/MainWindowHandle scan: MainWindowHandle is
    # the thing that is wrong here, so re-reading it in a helper would just
    # relocate the bug. Returns
    #   @{ hwnd = <IntPtr>; title = ..; className = ..; visible = <bool> }
    # for the best match, or $null when the PID genuinely owns no window.
    if (-not $TargetPid) { return $null }
    try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children,
                             [System.Windows.Automation.Condition]::TrueCondition)
    } catch {
        # UIA unavailable is "cannot tell", not "no window" -- the caller falls
        # back to the name-based sibling resolution and then to an honest
        # failure, so a null here never invents a close that did not happen.
        return $null
    }
    $fallback = $null
    foreach ($child in $all) {
        # Same stale-handle guard as Handle-ListWindows: a window can close
        # between FindAll() enumerating it and these property reads, and every
        # .Current access on a dead element throws. Skip that one element rather
        # than aborting the sweep for the window we are actually looking for.
        try {
            if ($child.Current.ProcessId -ne $TargetPid) { continue }
            $h = $child.Current.NativeWindowHandle
            if (-not $h) { continue }
            $rect = Get-RectBounds $child.Current.BoundingRectangle
            $hit = @{ hwnd = [IntPtr]$h; title = $child.Current.Name; className = $child.Current.ClassName;
                      visible = ($rect.width -gt 0 -and $rect.height -gt 0) }
        } catch { continue }
        if ($hit.visible) { return $hit }
        # A zero-size top-level window (minimized, or a hidden tool window) is a
        # weaker match. Remember it, but keep looking for one the operator can
        # actually see -- closing an invisible window is a wrong target, and
        # this handler is destructive.
        if (-not $fallback) { $fallback = $hit }
    }
    return $fallback
}

function Handle-CloseWindow($TargetPid) {
    # BUG-103 (2026-08-05 incident): this handler failed both ways on browsers.
    #   1. Chrome: the pid held upstream was a non-windowed child (or the process
    #      had already exited), so Get-Process/CloseMainWindow could not act and
    #      the operator heard "the process couldn't be found".
    #   2. Brave: WaitForExit(3000) is the WRONG ORACLE for a multi-window,
    #      multi-process browser - closing one window never exits the process, so
    #      a successful close looked like a timeout.
    #   3. Worse, the timeout branch returned a HASHTABLE (`closed=$false`), and
    #      the dispatcher reads any hashtable as ok:true - a window that was still
    #      open was audited as a successful close. Returning a STRING is how this
    #      file reports an honest failure (see Handle-FocusWindow's FIX 2).
    # The oracle is now the window handle itself, and a pid with no main window is
    # re-resolved to the windowed process of the same executable.
    if (-not $TargetPid) { return 'PID is required.' }
    try {
        $proc = Get-Process -Id $TargetPid -ErrorAction Stop
    } catch {
        return ('Cannot close PID ' + $TargetPid + ': ' + $_.Exception.Message)
    }

    $resolvedPid = $TargetPid
    $resolvedBy = 'pid'
    $hostedHwnd = [IntPtr]::Zero
    if ($proc.MainWindowHandle -eq [IntPtr]::Zero) {
        # BUG-280 (measured live 2026-08-20). MainWindowHandle == 0 has TWO
        # causes, and they need OPPOSITE targets:
        #   (a) the PID genuinely owns no window -- a browser renderer/utility
        #       child, or a launcher stub. The right target is then a SIBLING
        #       process of the same executable. That is the BUG-103 case below.
        #   (b) the PID owns a real, visible top-level window that .NET simply
        #       does not classify as a "main" window. Every rundll32-hosted
        #       Control Panel dialog is this: 'launch_app main.cpl' opened Mouse
        #       Properties under rundll32 pid 11500, list_windows reported it
        #       (hwnd 3343574, className #32770, visible:true), and
        #       (Get-Process -Id 11500).MainWindowHandle was still 0.
        # The old code assumed (a) unconditionally, so (b) hunted for a windowed
        # rundll32 SIBLING that cannot exist -- rundll32 IS the host -- and
        # answered "has no window to close" for a dialog sitting on screen.
        # Ask the window list first: (b) is decidable, and deciding it wrongly
        # in this direction is a refusal, not a wrong close.
        $owned = Resolve-TopLevelWindowByPid $TargetPid
        if ($owned) {
            $hostedHwnd = $owned.hwnd
            $resolvedBy = 'owned-top-level'
        } else {
            # A non-windowed process of a multi-process app (browser renderer/utility,
            # or a launcher stub). Same class as launch_app's MSIX fix: resolve the
            # process that actually OWNS a window before acting.
            $windowed = Resolve-WindowedProcessByName $proc.ProcessName 1500
            if ($null -eq $windowed -or -not $windowed.pid) {
                return ('PID ' + $TargetPid + ' (' + $proc.ProcessName + ') has no window to close, and no windowed ' +
                        $proc.ProcessName + ' process was found. Nothing was closed.')
            }
            try {
                $proc = Get-Process -Id $windowed.pid -ErrorAction Stop
            } catch {
                return ('Could not open the windowed ' + $proc.ProcessName + ' process (PID ' + $windowed.pid + '): ' + $_.Exception.Message)
            }
            $resolvedPid = $windowed.pid
            $resolvedBy = 'windowed-sibling'
        }
    }

    # BUG-280 close path for case (b). Kept ABOVE the CloseMainWindow path and
    # returning from here, so the BUG-103/BUG-122 path below is byte-for-byte
    # the behaviour that was live-verified for browsers -- this change must add
    # a route, not re-plumb the working one.
    if ($hostedHwnd -ne [IntPtr]::Zero) {
        $hostedHwndText = ([string]$hostedHwnd)
        $hostedName = $proc.ProcessName
        $sendResult = [UIntPtr]::Zero
        $sent = [NativeInput]::SendMessageTimeout($hostedHwnd, [NativeInput]::WM_CLOSE, [IntPtr]::Zero, [IntPtr]::Zero,
                                                  [NativeInput]::SMTO_ABORTIFHUNG, 3000, [ref]$sendResult)

        # Oracle is the handle, NOT SendMessageTimeout's return value: a dialog
        # can acknowledge WM_CLOSE and stay open on a confirmation prompt, which
        # is the same wrong-oracle mistake BUG-103 made with WaitForExit.
        $hostedDeadline = [DateTime]::UtcNow.AddMilliseconds(3000)
        while ([DateTime]::UtcNow -lt $hostedDeadline) {
            if (-not [NativeInput]::IsWindow($hostedHwnd)) {
                return @{ pid = $TargetPid; requestedPid = $TargetPid; closed = $true; graceful = $true;
                          resolvedBy = $resolvedBy; hwnd = $hostedHwndText; processName = $hostedName }
            }
            Start-Sleep -Milliseconds 150
        }

        # Honest failure as a STRING (see the BUG-103 note above and BUG-223's
        # dispatcher gate) -- a hashtable here would be read as ok:true for a
        # window that is demonstrably still on screen. Never a force-kill.
        if ($sent -eq [IntPtr]::Zero) {
            return ('Window ' + $hostedHwndText + ' of PID ' + $TargetPid + ' (' + $hostedName +
                    ', resolved by ' + $resolvedBy + ') never acknowledged WM_CLOSE (hung or refusing messages) ' +
                    'and is still open. Nothing was closed.')
        }
        return ('Window ' + $hostedHwndText + ' of PID ' + $TargetPid + ' (' + $hostedName +
                ', resolved by ' + $resolvedBy + ') accepted WM_CLOSE but is still open after 3s. Nothing was closed. ' +
                'It may be showing a confirmation prompt - check the screen, or ask me to force it.')
    }

    # BUG-122 instrumentation: record WHICH window handle this handler actually
    # acted on, before acting. The reported symptom is an unreliable Brave close
    # with two Brave PIDs in play, and the open question is whether the failing
    # close targeted a different window than the one the operator meant. Without
    # the handle in the reply, a failure names only a pid - and a pid is exactly
    # the thing that is ambiguous for a multi-window, multi-process browser.
    $targetHwnd = ([string]$proc.MainWindowHandle)
    $targetName = $proc.ProcessName

    $proc.CloseMainWindow() | Out-Null

    # Oracle: the main window is gone (or the whole process exited). Poll rather
    # than WaitForExit - a browser with other windows open stays alive on purpose.
    $deadline = [DateTime]::UtcNow.AddMilliseconds(3000)
    while ([DateTime]::UtcNow -lt $deadline) {
        try {
            $proc.Refresh()
            if ($proc.HasExited -or $proc.MainWindowHandle -eq [IntPtr]::Zero) {
                return @{ pid = $resolvedPid; requestedPid = $TargetPid; closed = $true; graceful = $true;
                          resolvedBy = $resolvedBy; hwnd = $targetHwnd; processName = $targetName }
            }
        } catch {
            # Refresh throws once the process is gone - that IS the close.
            return @{ pid = $resolvedPid; requestedPid = $TargetPid; closed = $true; graceful = $true;
                      resolvedBy = $resolvedBy; hwnd = $targetHwnd; processName = $targetName }
        }
        Start-Sleep -Milliseconds 150
    }

    # Honest failure as a STRING so the dispatcher reports ok:false. Never a
    # force-kill: closing a browser out from under unsaved state is the
    # operator's call, not this handler's.
    return ('Window for PID ' + $resolvedPid + ' (' + $targetName + ', window handle ' + $targetHwnd +
            ', resolved by ' + $resolvedBy + ') did not close within 3s and is still open. Nothing was closed. ' +
            'It may be showing a confirmation prompt - check the screen, or ask me to force it.')
}

# ---- Phase 3: window move/resize/snap + scroll/right-click/drag ----
# NOTE: every handler takes the target PID as a parameter named $TargetPid (NOT
# $pid - $pid is the PowerShell automatic variable for THIS shell's process,
# a classic wrong-target bug). We resolve $proc from $TargetPid and act on
# $proc.MainWindowHandle. Click-style handlers take screen coords, not a PID.

function Resolve-TargetWindow($TargetPid) {
    # Shared guard: PID -> process with a non-zero MainWindowHandle.
    # Returns @{ ok=$true; proc=$proc; hwnd=$hwnd } or @{ ok=$false; error=$msg }.
    if (-not $TargetPid) { return @{ ok = $false; error = 'PID is required.' } }
    try {
        $proc = Get-Process -Id $TargetPid -ErrorAction Stop
    } catch {
        # BUG-126: `stale` distinguishes "that process is gone" from every other
        # refusal below (minimized, no main window, off-screen). Those are
        # deliberate - reading them anyway would OCR whatever content happens to
        # occupy the rectangle and report it as the target's. A dead PID is the
        # only one where widening the read is honest, and only a caller that says
        # so in its reply may act on this flag.
        return @{ ok = $false; stale = $true; error = ('Cannot find PID ' + $TargetPid + ': ' + $_.Exception.Message) }
    }
    $hwnd = $proc.MainWindowHandle
    if ($hwnd -eq [IntPtr]::Zero) {
        return @{ ok = $false; error = ('Process ' + $TargetPid + ' has no main window.') }
    }
    return @{ ok = $true; proc = $proc; hwnd = $hwnd }
}

function Handle-MoveWindow($TargetPid, $x, $y, $width, $height) {
    $w = Resolve-TargetWindow $TargetPid
    if (-not $w.ok) { return $w.error }
    if ($null -eq $x -or $null -eq $y -or $null -eq $width -or $null -eq $height) {
        return 'move_window requires x, y, width, height.'
    }
    $ok = [NativeInput]::MoveWindow($w.hwnd, [int]$x, [int]$y, [int]$width, [int]$height, $true)
    if (-not $ok) { return ('MoveWindow failed for PID ' + $TargetPid) }
    return @{ pid = $TargetPid; moved = $true; x = [int]$x; y = [int]$y; width = [int]$width; height = [int]$height }
}

function Handle-SnapWindow($TargetPid, $position) {
    $w = Resolve-TargetWindow $TargetPid
    if (-not $w.ok) { return $w.error }
    $pos = "$position".ToLowerInvariant()
    # Work area = the screen minus the taskbar.
    $wa = [System.Windows.Forms.SystemInformation]::WorkingArea
    $halfW = [int]($wa.Width / 2)
    $fullW = [int]$wa.Width
    $fullH = [int]$wa.Height
    switch ($pos) {
        'left' {
            $ok = [NativeInput]::MoveWindow($w.hwnd, $wa.X, $wa.Y, $halfW, $fullH, $true)
        }
        'right' {
            $ok = [NativeInput]::MoveWindow($w.hwnd, $wa.X + $halfW, $wa.Y, $halfW, $fullH, $true)
        }
        'maximize' {
            [NativeInput]::ShowWindow($w.hwnd, [NativeInput]::SW_MAXIMIZE) | Out-Null
            $ok = $true
        }
        'minimize' {
            [NativeInput]::ShowWindow($w.hwnd, [NativeInput]::SW_MINIMIZE) | Out-Null
            $ok = $true
        }
        'restore' {
            [NativeInput]::ShowWindow($w.hwnd, [NativeInput]::SW_RESTORE) | Out-Null
            $ok = $true
        }
        default { return ('Unknown snap position: ' + $position + '. Use left, right, maximize, minimize, or restore.') }
    }
    if (-not $ok) { return ('snap_window (' + $pos + ') failed for PID ' + $TargetPid) }
    return @{ pid = $TargetPid; snapped = $true; position = $pos }
}

function Handle-ScrollAt($x, $y, $amount, $direction) {
    if ($null -eq $x -or $null -eq $y) { return 'scroll_at requires x and y coordinates.' }
    $amt = if ($amount) { [int]$amount } else { 3 }
    # direction defaults to 'down'; negative wheel delta = scroll down.
    $dir = if ($direction) { "$direction".ToLowerInvariant() } else { 'down' }
    if ($dir -eq 'down') { $delta = -[int]($amt * 120) }
    elseif ($dir -eq 'up') { $delta = [int]($amt * 120) }
    else { return ('Unknown scroll direction: ' + $direction + '. Use up or down.') }

    # Move to the point first, then send the wheel event there.
    $screenW = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
    $screenH = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
    $normX = [int]($x * 65535 / $screenW)
    $normY = [int]($y * 65535 / $screenH)

    # BUG-485: factory-built structs (PowerShell nested assignment zeroes them).
    $move = [NativeInput]::MakeMouse($normX, $normY, 0, ([NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE))
    $wheel = [NativeInput]::MakeMouse(0, 0, $delta, [NativeInput]::MOUSEEVENTF_WHEEL)

    $inputs = @($move, $wheel)
    if (-not (Test-InputLandingAllowed 'point' $x $y)) { return $script:InputLandingRefusal }
    $sent = [NativeInput]::SendInput(2, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
    if ([uint32]$sent -lt 2) {
        return ('scroll_at failed: SendInput injected ' + [string]$sent + ' of 2 events (input blocked or dropped by a higher-integrity foreground app).')
    }
    return @{ scrolled = $true; x = [int]$x; y = [int]$y; amount = $amt; direction = $dir }
}

function Handle-RightClickAt($x, $y) {
    if ($null -eq $x -or $null -eq $y) { return 'right_click_at requires x and y coordinates.' }
    $screenW = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
    $screenH = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
    $normX = [int]($x * 65535 / $screenW)
    $normY = [int]($y * 65535 / $screenH)

    # BUG-485: factory-built structs (PowerShell nested assignment zeroes them).
    $inputs = @(
        [NativeInput]::MakeMouse($normX, $normY, 0, ([NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE)),
        [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_RIGHTDOWN),
        [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_RIGHTUP)
    )

    if (-not (Test-InputLandingAllowed 'point' $x $y)) { return $script:InputLandingRefusal }
    $sent = [NativeInput]::SendInput(3, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
    if ([uint32]$sent -lt 3) {
        return ('right_click_at failed: SendInput injected ' + [string]$sent + ' of 3 events (input blocked or dropped by a higher-integrity foreground app).')
    }
    return @{ rightClicked = $true; x = [int]$x; y = [int]$y }
}

function Handle-Drag($x1, $y1, $x2, $y2) {
    if ($null -eq $x1 -or $null -eq $y1 -or $null -eq $x2 -or $null -eq $y2) {
        return 'drag requires x1, y1, x2, y2 coordinates.'
    }
    $screenW = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
    $screenH = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
    function NormXY($sx, $sy) {
        return @([int]($sx * 65535 / $screenW), [int]($sy * 65535 / $screenH))
    }
    $start = NormXY $x1 $y1
    $end = NormXY $x2 $y2

    # MOVE to start, LEFTDOWN, stepped MOVEs to end (so the OS registers a drag,
    # not a teleport), LEFTUP. 8 steps is enough for a smooth-enough drag.
    $steps = 8
    # BUG-485: factory-built structs (PowerShell nested assignment zeroes them).
    $inputs = @()
    $inputs += [NativeInput]::MakeMouse($start[0], $start[1], 0, ([NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE))
    $inputs += [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_LEFTDOWN)

    for ($i = 1; $i -le $steps; $i++) {
        $t = $i / $steps
        $ix = [int]($start[0] + ($end[0] - $start[0]) * $t)
        $iy = [int]($start[1] + ($end[1] - $start[1]) * $t)
        $inputs += [NativeInput]::MakeMouse($ix, $iy, 0, ([NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE))
    }

    $inputs += [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_LEFTUP)

    if (-not (Test-InputLandingAllowed 'point' $x1 $y1) -or -not (Test-InputLandingAllowed 'point' $x2 $y2)) { return $script:InputLandingRefusal }
    $sent = [NativeInput]::SendInput($inputs.Count, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
    if ([uint32]$sent -lt $inputs.Count) {
        return ('drag failed: SendInput injected ' + [string]$sent + ' of ' + [string]$inputs.Count + ' events (input blocked or dropped by a higher-integrity foreground app).')
    }
    return @{ dragged = $true; from = @{ x = [int]$x1; y = [int]$y1 }; to = @{ x = [int]$x2; y = [int]$y2 }; steps = $steps }
}

function Handle-MediaKey($key) {
    if (-not $key) { return 'Key name is required.' }

    # Transport controls -> SMTC session (robust). Fall back to VK media-key
    # injection if SMTC is unavailable or rejects the command.
    $transport = @{ play_pause = 'toggle'; next_track = 'next'; prev_track = 'prev' }
    if ($transport.ContainsKey($key)) {
        $smtc = Send-SmtcControl $transport[$key]
        if ($smtc -eq $true) { return @{ key = $key; sent = $true; via = 'smtc' } }
        # Fallback: global media-key injection.
        $script:LastVkSent = $null
        $err = Send-MediaKey $key
        if ($err) { return "media '$key' failed (smtc: $smtc; vkey: $err)" }
        if ($null -ne $script:LastVkSent -and $script:LastVkSent -lt 1) {
            return "media '$key' failed (smtc: $smtc; SendInput injected 0 events - input blocked)"
        }
        return @{ key = $key; sent = $true; via = 'vkey-fallback'; smtc = "$smtc" }
    }

    # Volume keys have no SMTC equivalent -> VK injection, but report honestly
    # whether SendInput actually delivered anything.
    $script:LastVkSent = $null
    $err = Send-MediaKey $key
    if ($err) { return $err }
    if ($null -ne $script:LastVkSent -and $script:LastVkSent -lt 1) {
        return "volume key '$key' failed: SendInput injected 0 events (input may be blocked by a higher-integrity foreground app)"
    }
    return @{ key = $key; sent = $true; via = 'vkey' }
}

# ---- Master volume control (REMEDIATION P1-8) ----
# "Set the volume to 20%" is not expressible with media_key's fixed
# volume_up/down/mute VK steps (no target level, no read-back). This drives
# Windows Core Audio's IAudioEndpointVolume COM interface directly for an
# exact get/set, independent of SendInput/foreground focus. Lazy Add-Type
# (same pattern as Send-SmtcControl above) so the cost is only paid when a
# volume level command is actually used.
$script:AudioVolumeType = $null
function Get-AudioEndpointVolumeType {
    if ($script:AudioVolumeType) { return $script:AudioVolumeType }
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAudioEndpointVolume {
    int NotImpl1();
    int NotImpl2();
    int GetChannelCount(out uint channelCount);
    int SetMasterVolumeLevel(float level, Guid eventContext);
    int SetMasterVolumeLevelScalar(float level, Guid eventContext);
    int GetMasterVolumeLevel(out float level);
    int GetMasterVolumeLevelScalar(out float level);
    int SetChannelVolumeLevel(uint channel, float level, Guid eventContext);
    int SetChannelVolumeLevelScalar(uint channel, float level, Guid eventContext);
    int GetChannelVolumeLevel(uint channel, out float level);
    int GetChannelVolumeLevelScalar(uint channel, out float level);
    int SetMute(bool mute, Guid eventContext);
    int GetMute(out bool mute);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDevice {
    int Activate(ref Guid id, int clsCtx, IntPtr activationParams, out IAudioEndpointVolume endpointVolume);
}

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMMDeviceEnumerator {
    int NotImpl1();
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice endpoint);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MMDeviceEnumeratorComObject { }

public static class MythosAudioVolume {
    private static IAudioEndpointVolume GetEndpointVolume() {
        var enumerator = (IMMDeviceEnumerator)(new MMDeviceEnumeratorComObject());
        IMMDevice dev;
        // eRender = 0 (playback devices), eMultimedia = 1 (default role for music/movies)
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out dev));
        Guid epvGuid = typeof(IAudioEndpointVolume).GUID;
        IAudioEndpointVolume epv;
        // CLSCTX_ALL = 23
        Marshal.ThrowExceptionForHR(dev.Activate(ref epvGuid, 23, IntPtr.Zero, out epv));
        return epv;
    }
    public static float GetVolumeScalar() {
        float level;
        Marshal.ThrowExceptionForHR(GetEndpointVolume().GetMasterVolumeLevelScalar(out level));
        return level;
    }
    public static void SetVolumeScalar(float level) {
        Marshal.ThrowExceptionForHR(GetEndpointVolume().SetMasterVolumeLevelScalar(level, Guid.Empty));
    }
    public static bool GetMuteState() {
        bool mute;
        Marshal.ThrowExceptionForHR(GetEndpointVolume().GetMute(out mute));
        return mute;
    }
}
'@ -ErrorAction Stop
    $script:AudioVolumeType = [MythosAudioVolume]
    return $script:AudioVolumeType
}

function Handle-GetVolume {
    try {
        $type = Get-AudioEndpointVolumeType
        $scalar = $type::GetVolumeScalar()
        $muted = $type::GetMuteState()
        return @{ level = [int][Math]::Round($scalar * 100); muted = [bool]$muted }
    } catch {
        return ('get_volume failed: ' + $_.Exception.Message)
    }
}

function Handle-SetVolume($level) {
    if ($null -eq $level -or $level -eq '') { return 'level (0-100) is required.' }
    $lvl = 0
    if (-not [int]::TryParse("$level", [ref]$lvl)) { return "level must be a number (got '$level')." }
    if ($lvl -lt 0 -or $lvl -gt 100) { return "level must be 0-100 (got $lvl)." }
    try {
        $type = Get-AudioEndpointVolumeType
        $type::SetVolumeScalar([float]($lvl / 100.0))
        $actual = $type::GetVolumeScalar()
        return @{ level = [int][Math]::Round($actual * 100) }
    } catch {
        return ('set_volume failed: ' + $_.Exception.Message)
    }
}

# BUG-127 - per-application volume. "Lower Spotify" used to move the SYSTEM
# master volume (Handle-SetVolume above), i.e. it turned down the whole machine
# including MYTHOS's own voice. Core Audio models each app's playback as a
# SESSION on the endpoint, and ISimpleAudioVolume sets that session alone -
# exactly what the Windows Volume Mixer shows per app.
#
# Separate interface declarations from Get-AudioEndpointVolumeType's on purpose:
# that block's IMMDevice.Activate is typed to IAudioEndpointVolume, and this path
# needs IAudioSessionManager2 out of the same call. Names are Mythos-prefixed so
# both type blocks can coexist in one AppDomain.
$script:AppVolumeType = $null
function Get-AppVolumeType {
    if ($script:AppVolumeType) { return $script:AppVolumeType }
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosDeviceEnumerator {
    int NotImpl1();
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMythosDevice endpoint);
}

[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosDevice {
    int Activate(ref Guid id, int clsCtx, IntPtr activationParams,
                 [MarshalAs(UnmanagedType.IUnknown)] out object iface);
}

// IAudioSessionManager2 : IAudioSessionManager - the two inherited slots
// (GetAudioSessionControl, GetSimpleAudioVolume) must be declared to keep the
// vtable offsets right, even though neither is called here.
[Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosSessionManager2 {
    int NotImpl1();
    int NotImpl2();
    int GetSessionEnumerator(out IMythosSessionEnumerator sessionEnum);
}

[Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosSessionEnumerator {
    int GetCount(out int sessionCount);
    int GetSession(int sessionIndex, [MarshalAs(UnmanagedType.IUnknown)] out object session);
}

// IAudioSessionControl2 : IAudioSessionControl - same rule, the nine inherited
// slots come first.
[Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosSessionControl2 {
    int NotImpl1(); int NotImpl2(); int NotImpl3(); int NotImpl4(); int NotImpl5();
    int NotImpl6(); int NotImpl7(); int NotImpl8(); int NotImpl9();
    int GetSessionIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string retVal);
    int GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string retVal);
    int GetProcessId(out uint retVal);
}

[Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMythosSimpleAudioVolume {
    int SetMasterVolume(float level, ref Guid eventContext);
    int GetMasterVolume(out float level);
    int SetMute(bool mute, ref Guid eventContext);
    int GetMute(out bool mute);
}

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class MythosAppVolEnumeratorComObject { }

public static class MythosAppVolume {
    private static IMythosSessionEnumerator GetSessions() {
        var enumerator = (IMythosDeviceEnumerator)(new MythosAppVolEnumeratorComObject());
        IMythosDevice dev;
        // eRender = 0 (playback), eMultimedia = 1
        Marshal.ThrowExceptionForHR(enumerator.GetDefaultAudioEndpoint(0, 1, out dev));
        Guid iid = typeof(IMythosSessionManager2).GUID;
        object raw;
        // CLSCTX_ALL = 23
        Marshal.ThrowExceptionForHR(dev.Activate(ref iid, 23, IntPtr.Zero, out raw));
        IMythosSessionEnumerator sessions;
        Marshal.ThrowExceptionForHR(((IMythosSessionManager2)raw).GetSessionEnumerator(out sessions));
        return sessions;
    }

    private static string NameForPid(uint processId) {
        if (processId == 0) return "system-sounds";
        try { return System.Diagnostics.Process.GetProcessById((int)processId).ProcessName; }
        catch { return ""; }   // process exited between enumeration and lookup
    }

    // "name|pid" per live session - the honest failure message names what was
    // actually there, instead of claiming the app does not exist.
    public static string[] ListSessions() {
        var found = new List<string>();
        var sessions = GetSessions();
        int count;
        Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
        for (int i = 0; i < count; i++) {
            object ctl;
            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
            var ctl2 = ctl as IMythosSessionControl2;
            if (ctl2 == null) continue;
            uint processId;
            if (ctl2.GetProcessId(out processId) != 0) continue;
            string listName = NameForPid(processId);
            if (string.IsNullOrEmpty(listName)) listName = "(unknown)";
            found.Add(listName + "|" + processId);
        }
        return found.ToArray();
    }

    // "name|pid|readBackLevel" per session actually changed. Empty array means
    // nothing matched - the caller must NOT fall back to master volume.
    public static string[] SetVolume(string name, int targetProcessId, float level) {
        var changed = new List<string>();
        var sessions = GetSessions();
        int count;
        Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
        for (int i = 0; i < count; i++) {
            object ctl;
            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
            var ctl2 = ctl as IMythosSessionControl2;
            if (ctl2 == null) continue;
            uint processId;
            if (ctl2.GetProcessId(out processId) != 0) continue;
            string processName = NameForPid(processId);
            bool match = targetProcessId > 0
                ? ((int)processId == targetProcessId)
                : (!string.IsNullOrEmpty(name) &&
                   string.Equals(processName, name, StringComparison.OrdinalIgnoreCase));
            if (!match) continue;
            var vol = ctl as IMythosSimpleAudioVolume;
            if (vol == null) continue;
            Guid ctx = Guid.Empty;
            Marshal.ThrowExceptionForHR(vol.SetMasterVolume(level, ref ctx));
            float actual;
            Marshal.ThrowExceptionForHR(vol.GetMasterVolume(out actual));
            changed.Add(processName + "|" + processId + "|" + ((int)Math.Round(actual * 100)));
        }
        return changed.ToArray();
    }

    // BUG-161: "name|pid|level|muted" per matching session, read-only. Exists so
    // a relative step ("turn Spotify down") can read the CURRENT level first and
    // go through SetVolume's read-back oracle, instead of firing global volume
    // VK keys that move the master volume (or nothing) while reporting success.
    public static string[] GetVolume(string name, int targetProcessId) {
        var found = new List<string>();
        var sessions = GetSessions();
        int count;
        Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
        for (int i = 0; i < count; i++) {
            object ctl;
            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
            var ctl2 = ctl as IMythosSessionControl2;
            if (ctl2 == null) continue;
            uint processId;
            if (ctl2.GetProcessId(out processId) != 0) continue;
            string processName = NameForPid(processId);
            bool match = targetProcessId > 0
                ? ((int)processId == targetProcessId)
                : (!string.IsNullOrEmpty(name) &&
                   string.Equals(processName, name, StringComparison.OrdinalIgnoreCase));
            if (!match) continue;
            var vol = ctl as IMythosSimpleAudioVolume;
            if (vol == null) continue;
            float level;
            Marshal.ThrowExceptionForHR(vol.GetMasterVolume(out level));
            bool muted;
            Marshal.ThrowExceptionForHR(vol.GetMute(out muted));
            found.Add(processName + "|" + processId + "|" + ((int)Math.Round(level * 100)) + "|" + (muted ? "1" : "0"));
        }
        return found.ToArray();
    }

    // BUG-161: set the mute flag on matching sessions; "name|pid|muted" read
    // back per session actually changed. Same no-match contract as SetVolume:
    // an empty array means the caller must fail, never widen to the master.
    public static string[] SetMute(string name, int targetProcessId, bool mute) {
        var changed = new List<string>();
        var sessions = GetSessions();
        int count;
        Marshal.ThrowExceptionForHR(sessions.GetCount(out count));
        for (int i = 0; i < count; i++) {
            object ctl;
            if (sessions.GetSession(i, out ctl) != 0 || ctl == null) continue;
            var ctl2 = ctl as IMythosSessionControl2;
            if (ctl2 == null) continue;
            uint processId;
            if (ctl2.GetProcessId(out processId) != 0) continue;
            string processName = NameForPid(processId);
            bool match = targetProcessId > 0
                ? ((int)processId == targetProcessId)
                : (!string.IsNullOrEmpty(name) &&
                   string.Equals(processName, name, StringComparison.OrdinalIgnoreCase));
            if (!match) continue;
            var vol = ctl as IMythosSimpleAudioVolume;
            if (vol == null) continue;
            Guid ctx = Guid.Empty;
            Marshal.ThrowExceptionForHR(vol.SetMute(mute, ref ctx));
            bool actual;
            Marshal.ThrowExceptionForHR(vol.GetMute(out actual));
            changed.Add(processName + "|" + processId + "|" + (actual ? "1" : "0"));
        }
        return changed.ToArray();
    }
}
'@ -ErrorAction Stop
    $script:AppVolumeType = [MythosAppVolume]
    return $script:AppVolumeType
}

# $TargetPid, never $pid - $pid is a read-only PowerShell automatic variable and
# a parameter of that name throws at binding time (see adapters/CLAUDE.md).
function Handle-SetAppVolume($name, $TargetPid, $level) {
    if ($null -eq $level -or $level -eq '') { return 'level (0-100) is required.' }
    $lvl = 0
    if (-not [int]::TryParse("$level", [ref]$lvl)) { return "level must be a number (got '$level')." }
    if ($lvl -lt 0 -or $lvl -gt 100) { return "level must be 0-100 (got $lvl)." }
    $wantPid = 0
    if ($null -ne $TargetPid -and "$TargetPid" -ne '') {
        if (-not [int]::TryParse("$TargetPid", [ref]$wantPid)) { return "pid must be a number (got '$TargetPid')." }
    }
    $wantName = ''
    if ($null -ne $name) { $wantName = ("$name" -replace '\.exe$', '') }
    if ($wantPid -le 0 -and $wantName -eq '') { return 'name or pid is required.' }
    try {
        $type = Get-AppVolumeType
        $changed = @($type::SetVolume($wantName, $wantPid, [float]($lvl / 100.0)))
        if ($changed.Count -eq 0) {
            # Honest failure: an app with no audio session simply has no volume
            # to set. Say what was searched for and what was there - never
            # silently move the master volume instead.
            $seen = @($type::ListSessions())
            $target = if ($wantPid -gt 0) { "pid $wantPid" } else { "process '$wantName'" }
            $names = if ($seen.Count -gt 0) { ($seen -join ', ') } else { '(none)' }
            # ASCII only inside the literal: PowerShell 5.1 reads this file in the
            # ANSI codepage, so a non-ASCII character in a STRING (comments are
            # fine) corrupts the token and fails to parse.
            return "No audio session for $target - its volume was NOT changed, and nothing else was changed either. Apps with a live audio session right now: $names. An app that is not currently playing audio has no session to set."
        }
        $applied = @()
        foreach ($entry in $changed) {
            $f = $entry -split '\|'
            $applied += @{ process = $f[0]; pid = [int]$f[1]; level = [int]$f[2] }
        }
        return @{ sessions = $applied; level = [int]$applied[0].level; count = $applied.Count }
    } catch {
        return ('set_app_volume failed: ' + $_.Exception.Message)
    }
}

# BUG-161: read-only twin of Handle-SetAppVolume. Exists so a relative volume
# step ("turn Spotify down") can read the CURRENT per-app level and then go
# through set_app_volume's read-back oracle, instead of firing global volume
# VK keys that move the master volume (or nothing) while reporting success.
function Handle-GetAppVolume($name, $TargetPid) {
    $wantPid = 0
    if ($null -ne $TargetPid -and "$TargetPid" -ne '') {
        if (-not [int]::TryParse("$TargetPid", [ref]$wantPid)) { return "pid must be a number (got '$TargetPid')." }
    }
    $wantName = ''
    if ($null -ne $name) { $wantName = ("$name" -replace '\.exe$', '') }
    if ($wantPid -le 0 -and $wantName -eq '') { return 'name or pid is required.' }
    try {
        $type = Get-AppVolumeType
        $found = @($type::GetVolume($wantName, $wantPid))
        if ($found.Count -eq 0) {
            $seen = @($type::ListSessions())
            $target = if ($wantPid -gt 0) { "pid $wantPid" } else { "process '$wantName'" }
            $names = if ($seen.Count -gt 0) { ($seen -join ', ') } else { '(none)' }
            # ASCII only inside the literal - see Handle-SetAppVolume's note.
            return "No audio session for $target - there is no per-app volume to read. Apps with a live audio session right now: $names."
        }
        $sessions = @()
        foreach ($entry in $found) {
            $f = $entry -split '\|'
            $sessions += @{ process = $f[0]; pid = [int]$f[1]; level = [int]$f[2]; muted = ($f[3] -eq '1') }
        }
        return @{ sessions = $sessions; level = [int]$sessions[0].level; muted = [bool]$sessions[0].muted; count = $sessions.Count }
    } catch {
        return ('get_app_volume failed: ' + $_.Exception.Message)
    }
}

# BUG-161: per-app mute via ISimpleAudioVolume.SetMute, with read-back. Same
# no-match contract as set_app_volume: fail naming what was searched, never
# widen to the master mute.
function Handle-SetAppMute($name, $TargetPid, $mute) {
    $wantMute = $true
    if ($null -ne $mute -and ("$mute" -eq 'false' -or "$mute" -eq '0')) { $wantMute = $false }
    $wantPid = 0
    if ($null -ne $TargetPid -and "$TargetPid" -ne '') {
        if (-not [int]::TryParse("$TargetPid", [ref]$wantPid)) { return "pid must be a number (got '$TargetPid')." }
    }
    $wantName = ''
    if ($null -ne $name) { $wantName = ("$name" -replace '\.exe$', '') }
    if ($wantPid -le 0 -and $wantName -eq '') { return 'name or pid is required.' }
    try {
        $type = Get-AppVolumeType
        $changed = @($type::SetMute($wantName, $wantPid, $wantMute))
        if ($changed.Count -eq 0) {
            $seen = @($type::ListSessions())
            $target = if ($wantPid -gt 0) { "pid $wantPid" } else { "process '$wantName'" }
            $names = if ($seen.Count -gt 0) { ($seen -join ', ') } else { '(none)' }
            return "No audio session for $target - its mute state was NOT changed, and nothing else was changed either. Apps with a live audio session right now: $names."
        }
        $applied = @()
        foreach ($entry in $changed) {
            $f = $entry -split '\|'
            $applied += @{ process = $f[0]; pid = [int]$f[1]; muted = ($f[2] -eq '1') }
        }
        return @{ sessions = $applied; muted = [bool]$applied[0].muted; count = $applied.Count }
    } catch {
        return ('set_app_mute failed: ' + $_.Exception.Message)
    }
}

function Handle-ScreenLook($query) {
    # Capture full screen screenshot as base64
    # The Node.js bridge (pc-child.js) will handle the VLM vision call.
    # This command only returns the raw base64 image data.
    try {
        $bounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $bmp = New-Object System.Drawing.Bitmap($bounds.Width, $bounds.Height)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.CopyFromScreen($bounds.Location, [System.Drawing.Point]::Empty, $bounds.Size)
        $ms = New-Object System.IO.MemoryStream
        $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $gfx.Dispose()
        $bmp.Dispose()
        $b64 = [System.Convert]::ToBase64String($ms.ToArray())
        $ms.Dispose()
        return @{ base64 = $b64; width = $bounds.Width; height = $bounds.Height; format = 'png' }
    } catch {
        return ('Screenshot failed: ' + $_.Exception.Message)
    }
}

# sec 7.1 (step 5, desktop gaps) - real screen OCR via Windows.Media.Ocr, zero
# new dependencies (no tesseract.js - wasm+traineddata for something Windows
# already ships). Reuses the existing Await-WinRTOperation helper (line ~100)
# and this file's already-established WinRT-type-resolution convention
# ([Type]::GetType('...,ContentType=WindowsRuntime')), matching how the SMTC
# media session code above resolves Windows.Media.Control types - NOT the
# bare [Windows.Storage.StorageFile] bracket syntax the source plan doc
# sketches, which doesn't reliably resolve in this codebase's established
# pattern. Verified live before wiring in: a standalone script using this
# exact reflection chain against a bitmap with known drawn text ("MYTHOS OCR
# TEST 12345") round-tripped that exact string back through the real OCR
# engine on this machine.
# BUG-108 - the rectangle a window-scoped OCR capture should cover.
#
# Deliberately a COMPOSITION of the two window resolvers this file already has,
# not a new one: Resolve-TargetWindow (pid -> a process with a real
# MainWindowHandle) and Get-RectBounds over the UIA BoundingRectangle, which is
# the exact normalizer Handle-ListWindows reports window rects with. So the
# rectangle captured here is the same rectangle list_windows already showed the
# model, and the two can never disagree.
#
# NOTE the parameter is $TargetPid, never $pid - $pid is a read-only PowerShell
# automatic variable and a parameter of that name throws at binding time.
function Get-TargetWindowRect($TargetPid) {
    $w = Resolve-TargetWindow $TargetPid
    # BUG-126: carry the stale flag through - the caller decides what to do with
    # it, this function only reports what it found.
    if (-not $w.ok) { return @{ ok = $false; stale = [bool]$w.stale; error = $w.error } }
    # A minimized window parks at -32000,-32000 with none of its content on
    # screen. OCRing that rectangle would read whatever is actually there and
    # report it as this window's content - the same trap BUG-060 hit in
    # focus_window. Refuse instead.
    if ([NativeInput]::IsIconic($w.hwnd)) {
        return @{ ok = $false; error = ('PID ' + $TargetPid + ' is minimized, so none of its content is on screen to read. ' +
            'Restore it first (snap_window with position restore), then read it.') }
    }
    $bounds = $null
    try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle($w.hwnd)
        $bounds = Get-RectBounds $el.Current.BoundingRectangle
    } catch {
        $bounds = $null
    }
    if ($null -eq $bounds -or $bounds.width -le 0 -or $bounds.height -le 0) {
        # UIA can refuse a handle it does not like. GetWindowRect is already
        # declared in NativeInput above for exactly this kind of second opinion.
        $native = New-Object 'NativeInput+RECT'
        if ([NativeInput]::GetWindowRect($w.hwnd, [ref]$native)) {
            $bounds = @{
                x = $native.Left
                y = $native.Top
                width = ($native.Right - $native.Left)
                height = ($native.Bottom - $native.Top)
            }
        }
    }
    if ($null -eq $bounds -or $bounds.width -le 0 -or $bounds.height -le 0) {
        return @{ ok = $false; error = ('Could not measure the window rectangle for PID ' + $TargetPid +
            ', so there is nothing safe to capture.') }
    }
    # Clip to the desktop: a window can be dragged partly (or entirely) off-screen,
    # and only the on-screen part can be captured - or clicked afterwards.
    $want = New-Object System.Drawing.Rectangle([int]$bounds.x, [int]$bounds.y, [int]$bounds.width, [int]$bounds.height)
    $clipped = [System.Drawing.Rectangle]::Intersect($want, [System.Windows.Forms.SystemInformation]::VirtualScreen)
    if ($clipped.Width -le 0 -or $clipped.Height -le 0) {
        return @{ ok = $false; error = ('The window for PID ' + $TargetPid + ' is entirely off-screen, so there is nothing to read.') }
    }
    return @{ ok = $true; x = $clipped.X; y = $clipped.Y; width = $clipped.Width; height = $clipped.Height }
}

function Handle-ScreenReadText($TargetPid) {
    # BUG-108: with no $TargetPid this captures the primary screen exactly as it
    # always did (existing callers: screen_look's OCR grounding, from-app-reply,
    # the Electron OCR hotkey). With one, it captures ONLY that window - the
    # incident was an OCR of MYTHOS's own HUD standing in for a YouTube page,
    # because there was no way to ask for one window.
    #
    # Windows.Media.Ocr reports word boxes relative to the BITMAP it was handed,
    # so a window capture yields WINDOW-relative coordinates. Rather than return
    # coordinates that silently mean different things depending on the arguments,
    # every reply carries `origin` - the top-left of the rectangle that was
    # captured, (0,0) for the full-desktop case - and from-pc.js's
    # toAbsoluteRegions() is the single place it is added back on before anything
    # is clicked.
    #
    # KNOWN LIMIT, stated rather than hidden: this narrows the SCREEN AREA the
    # window occupies, it does not render the window itself (no PrintWindow -
    # which returns black for the DirectComposition/Chromium windows this is most
    # needed for). A target sitting behind another window therefore reads
    # whatever is on top of it. Scoping is what stops a match in an unrelated
    # window; focus_window first is what makes the target the thing being read.
    #
    # BUG-126 (2026-08-05): a PID that no longer exists used to dead-end here -
    # the read returned 'Cannot find PID 1234' and there was nothing the model
    # could do next, because screen_read_text's only parameter IS the pid (a
    # name-based re-resolution needs a schema change, tracked separately). A
    # stale PID is almost always a window that was closed or relaunched between
    # list_windows and the read, and the full-desktop read the caller would have
    # got by passing nothing at all is still useful. So widen - and SAY SO in
    # the reply, naming the dead PID, so neither the model nor the operator can
    # mistake a whole-screen read for a read of the window they asked about.
    #
    # Only the stale case widens. Minimized / no-main-window / entirely
    # off-screen stay hard refusals: the window exists, so a full-screen read
    # would be answering a different question than the one asked.
    $note = $null
    if ($TargetPid) {
        $wr = Get-TargetWindowRect $TargetPid
        if (-not $wr.ok -and -not $wr.stale) { return $wr.error }
        if (-not $wr.ok) {
            $screenBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
            $capX = [int]$screenBounds.X; $capY = [int]$screenBounds.Y
            $capW = [int]$screenBounds.Width; $capH = [int]$screenBounds.Height
            $scope = 'screen'
            $note = ('PID ' + $TargetPid + ' no longer exists, so I could not read that window. ' +
                'This is a read of the WHOLE SCREEN instead, not of the window you asked for. ' +
                'Call list_windows to get a current PID if you need that specific window.')
        } else {
            $capX = [int]$wr.x; $capY = [int]$wr.y; $capW = [int]$wr.width; $capH = [int]$wr.height
            $scope = 'window'
        }
    } else {
        $screenBounds = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
        $capX = [int]$screenBounds.X; $capY = [int]$screenBounds.Y
        $capW = [int]$screenBounds.Width; $capH = [int]$screenBounds.Height
        $scope = 'screen'
    }
    try {
        $bmp = New-Object System.Drawing.Bitmap($capW, $capH)
        $gfx = [System.Drawing.Graphics]::FromImage($bmp)
        $gfx.CopyFromScreen($capX, $capY, 0, 0, (New-Object System.Drawing.Size($capW, $capH)))
        $tmp = Join-Path $env:TEMP ('mythos-ocr-' + [guid]::NewGuid().ToString('N') + '.png')
        $bmp.Save($tmp, [System.Drawing.Imaging.ImageFormat]::Png)
        $gfx.Dispose(); $bmp.Dispose()
    } catch {
        return ('screen capture for OCR failed: ' + $_.Exception.Message)
    }
    try {
        $storageFileType = [Type]::GetType('Windows.Storage.StorageFile, Windows.Storage, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $streamType = [Type]::GetType('Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $decoderType = [Type]::GetType('Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $softwareBitmapType = [Type]::GetType('Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $ocrEngineType = [Type]::GetType('Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $ocrResultType = [Type]::GetType('Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $fileAccessModeType = [Type]::GetType('Windows.Storage.FileAccessMode, Windows.Storage, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')

        $file = Await-WinRTOperation ($storageFileType::GetFileFromPathAsync($tmp)) $storageFileType
        $readMode = [Enum]::ToObject($fileAccessModeType, 0)  # FileAccessMode.Read = 0
        $stream = Await-WinRTOperation ($file.OpenAsync($readMode)) $streamType
        $decoder = Await-WinRTOperation ($decoderType::CreateAsync($stream)) $decoderType
        $bitmap = Await-WinRTOperation ($decoder.GetSoftwareBitmapAsync()) $softwareBitmapType
        $engine = $ocrEngineType::TryCreateFromUserProfileLanguages()
        if ($null -eq $engine) { return 'no OCR language pack installed' }
        $ocr = Await-WinRTOperation ($engine.RecognizeAsync($bitmap)) $ocrResultType

        # 2026-08-02: this used to be `$ocr.Lines | ForEach-Object { $_.Text }` - it read
        # the screen and then threw away WHERE everything was. Every OcrWord carries a
        # BoundingRect in the pixel space of the captured bitmap (this process is
        # DPI-aware per the block at the top of this file), so the coordinates needed to
        # click a piece of text were being computed by Windows and discarded here.
        # Since BUG-108 that space is "relative to `origin`" rather than always
        # screen-absolute - identical for a full-desktop capture, offset by the window's
        # top-left for a scoped one. Do NOT add the offset here as well; from-pc.js owns
        # that translation and doing it twice sends every click to the wrong place.
        #
        # Line-level boxes, unioned from the words: a click target is a label, not a
        # word, and per-word boxes would make "Type a message" three targets.
        # ADDITIVE ONLY - text/lineCount keep their exact previous shape because
        # screen_read_text has existing callers.
        $lines = @()
        $regions = @()
        foreach ($line in $ocr.Lines) {
            $lines += $line.Text
            $minX = $null; $minY = $null; $maxX = $null; $maxY = $null
            foreach ($word in $line.Words) {
                $r = $word.BoundingRect
                if ($null -eq $r) { continue }
                $x2 = $r.X + $r.Width
                $y2 = $r.Y + $r.Height
                if ($null -eq $minX -or $r.X -lt $minX) { $minX = $r.X }
                if ($null -eq $minY -or $r.Y -lt $minY) { $minY = $r.Y }
                if ($null -eq $maxX -or $x2  -gt $maxX) { $maxX = $x2 }
                if ($null -eq $maxY -or $y2  -gt $maxY) { $maxY = $y2 }
            }
            # A line whose words carry no geometry is still real text - it belongs in
            # `text` (appended above) but must NOT become an un-clickable region with a
            # zero box, which a caller would happily click at 0,0.
            if ($null -eq $minX) { continue }
            $regions += @{
                text   = $line.Text
                x      = [int][Math]::Round($minX)
                y      = [int][Math]::Round($minY)
                width  = [int][Math]::Round($maxX - $minX)
                height = [int][Math]::Round($maxY - $minY)
            }
        }
        # BUG-126: `note` is present ONLY when the read widened off a dead PID.
        # Absent on every other path, so the existing reply shape is unchanged
        # for every existing caller.
        $reply = @{
            text = ($lines -join "`n")
            lineCount = $lines.Count
            regions = $regions
            # The rectangle these regions are relative to. (0,0) for a full-desktop
            # capture, so that reply is byte-identical to the pre-BUG-108 shape apart
            # from these two additive fields.
            origin = @{ x = $capX; y = $capY }
            scope = $scope
        }
        if ($note) { $reply.note = $note }
        return $reply
    } catch {
        return ('OCR failed: ' + $_.Exception.Message)
    } finally {
        if (Test-Path $tmp) { Remove-Item $tmp -Force -ErrorAction SilentlyContinue }
    }
}

# BUG-397. The ONE place a pid becomes a window element, shared by ui_elements,
# ui_click and anything else that walks a process's UIA tree.
#
# WHY IT EXISTS. Handle-UiElements and Resolve-UIAElementOnce each had their own
# copy of FindFirst(Children, ProcessId == pid) - "the first top-level window UIA
# happens to hand back". A process with more than one top-level window (Notepad
# PLUS its Save-As dialog, which is exactly the 2026-08-14 flow) could therefore
# have its tree READ against one window and an elementPath RESOLVED against
# another, with no error raised anywhere. Two commands in this file disagreeing
# about which window a pid means is the smell adapters/CLAUDE.md already names.
#
# So ui_elements now reports the hwnd it actually walked, ui_click accepts that
# hwnd back, and a mismatch is a named refusal rather than a silent wrong target.
# Omitting the hwnd keeps the historic first-window behaviour, so every existing
# caller is unchanged.
function Find-UIAWindow($TargetPid, $Hwnd) {
    $root = [System.Windows.Automation.AutomationElement]::RootElement
    $condition = New-Object System.Windows.Automation.PropertyCondition(
        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid
    )
    if ($null -eq $Hwnd -or [int]$Hwnd -eq 0) {
        $first = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $condition)
        if (-not $first) { return @{ error = ('No UIA window found for PID ' + $TargetPid) } }
        return @{ element = $first }
    }
    $all = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    $seen = @()
    foreach ($w in $all) {
        $h = 0
        try { $h = [int]$w.Current.NativeWindowHandle } catch { $h = 0 }
        if ($h -eq [int]$Hwnd) { return @{ element = $w } }
        if ($h -ne 0) { $seen += [string]$h }
    }
    $seenText = if ($seen.Count -gt 0) { ' PID ' + $TargetPid + ' currently owns: ' + ($seen -join ', ') + '.' } else { ' PID ' + $TargetPid + ' currently owns no top-level window.' }
    return @{ error = ('Window ' + $Hwnd + ' is gone - the tree you read belongs to a window that no longer exists, so this path would have been resolved against a different window.' + $seenText + ' Call ui_elements again for the current tree and hwnd.') }
}

# BUG-397. How many nodes one Walk-UIA is allowed to visit. A name search walks
# deeper than the default ui_elements depth, and an unbounded FindAll on a
# browser-sized tree would wedge this single-threaded adapter the same way an
# unanswered modal does (see the SendMessage note in adapters/CLAUDE.md). The
# walk stops at the budget and SAYS it stopped - it never silently returns a
# partial tree, which is the whole defect this commit exists to remove.
$Script:UIA_WALK_NODE_BUDGET = 3000
# Depth used when ui_click resolves an element by NAME rather than by index.
# Notepad's File > Save as sits 5 levels below the window root; 2 (the
# ui_elements default) cannot reach it, which is why the model was extrapolating.
$Script:UIA_NAME_SEARCH_DEPTH = 6

function Handle-UiElements($TargetPid, $depth, $Hwnd) {
    if (-not $depth) { $depth = 2 }
    try {
        # The process must exist - that check stays, so a dead pid says so. The
        # result is deliberately discarded: it is the -ErrorAction Stop throw that
        # does the work, not the object, and binding it to a variable nothing
        # reads is what made the removed guard below look load-bearing.
        $null = Get-Process -Id $TargetPid -ErrorAction Stop

        # 2026-08-20: the MainWindowHandle rejection that used to sit here was
        # REMOVED. It refused any process whose MainWindowHandle is 0 - but this
        # function never used that handle. Its actual lookup is
        # FindFirst(ProcessIdProperty == pid) below, which finds the window
        # through UIA and does not care what Get-Process thinks the "main" window
        # is. So the guard rejected targets the code immediately after it handles
        # correctly.
        #
        # MEASURED, live, 2026-08-20: Mouse Properties (main.cpl) is hosted by
        # rundll32, which reports MainWindowHandle 0. list_windows saw the dialog
        # fine - pid 17136, class #32770, hwnd 1443112, visible true - and
        # ui_elements answered "Process 17136 has no main window." That is every
        # control-panel applet dialog, i.e. most of the Windows settings surface
        # with real checkboxes, radio buttons and sliders on it, unreachable for
        # no reason. Found while live-verifying the ui_click pattern ladder, which
        # could not be tested against a radio button or a slider because of it.
        #
        # Nothing is lost by removing it: a pid that genuinely owns no window
        # falls through to the "No UIA window found for PID" return below, which
        # is the more accurate message anyway - Get-Process's MainWindowHandle is
        # a Win32 notion that says nothing about whether UIA can see a window.

        # Get the window element from UIA - one shared resolver, see Find-UIAWindow.
        $found = Find-UIAWindow $TargetPid $Hwnd
        if ($found.error) { return $found.error }
        $windowEl = $found.element

        # BUG-397 - THE DEFECT THIS FIELD EXISTS TO REMOVE.
        #
        # Walk-UIA stops at MaxDepth and used to return nothing about what it did
        # not visit, so a node that is a genuine LEAF and a node that was CUT OFF
        # at the depth limit came back byte-identical. The model, needing an
        # element below the line, could only infer that it was one or two levels
        # further down and append indices it had never been shown.
        #
        # MEASURED, vault/Audit/2026-08-14.jsonl, Notepad pid 31544: the single
        # read that session was ui_elements(depth 3), so the longest path ever
        # returned to the model was 3. It then called ui_click with paths of
        # length 4, 4, 5 and 5. Those indices were in no tool result. Every one
        # came back 'Element path index N out of range (parent has 0 children)' -
        # and the '0 children' is the signature: it landed on a real leaf and
        # asked for a child that was never claimed to exist.
        #
        # A boundary node now carries truncated/unreadChildren, and the reply
        # carries the depth actually walked plus how many nodes are cut off. The
        # default depth deliberately stays 2: a deeper default pays tokens on
        # every call and only MOVES the boundary, it does not make it visible.
        $elements = @()
        $truncated = 0
        $visited = 0
        Walk-UIA -Element $windowEl -Depth 0 -MaxDepth $depth -Elements ([ref]$elements) -Path @() -Truncated ([ref]$truncated) -Visited ([ref]$visited)
        $hwndWalked = 0
        try { $hwndWalked = [int]$windowEl.Current.NativeWindowHandle } catch { $hwndWalked = 0 }
        $reply = @{
            elements = $elements
            pid = $TargetPid
            depth = $depth
            truncated = $truncated
            hwnd = $hwndWalked
        }
        # Honest about its own limit rather than silently short: a walk that hit
        # the node budget is a partial tree and must not read as a complete one.
        if ($visited -ge $Script:UIA_WALK_NODE_BUDGET) { $reply.budgetExhausted = $true }
        return $reply
    } catch {
        return ('UIA tree walk failed for PID ' + $TargetPid + ': ' + $_.Exception.Message)
    }
}

function Walk-UIA($Element, $Depth, $MaxDepth, [ref]$Elements, $Path, [ref]$Truncated, [ref]$Visited) {
    if ($Depth -ge $MaxDepth) { return }
    if ($null -ne $Visited -and $Visited.Value -ge $Script:UIA_WALK_NODE_BUDGET) { return }
    $condition = [System.Windows.Automation.Condition]::TrueCondition
    $children = $Element.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)
    # BUG-397: children emitted at this level are the LAST ones the caller will
    # see, so each of them has to say whether it is hiding a subtree.
    $atBoundary = (($Depth + 1) -ge $MaxDepth)
    for ($i = 0; $i -lt $children.Count; $i++) {
        if ($null -ne $Visited -and $Visited.Value -ge $Script:UIA_WALK_NODE_BUDGET) { return }
        $c = $children[$i]
        $cName = if ($c.Current.Name) { $c.Current.Name } else { $null }
        $cType = $c.Current.ControlType.ProgrammaticName
        $cCls = $c.Current.ClassName
        $cRect = Get-RectBounds $c.Current.BoundingRectangle
        $cId = $c.Current.AutomationId
        $cVal = try { $c.Current.Value.Value } catch { $null }
        $cEnabled = $c.Current.IsEnabled
        $childPath = $Path + @([string]$i)

        $elInfo = @{
            index = $i
            type = $cType
            name = $cName
            className = $cCls
            automationId = $cId
            value = $cVal
            enabled = $cEnabled
            rect = $cRect
            path = $childPath
        }
        # BUG-397. At the depth boundary the recursive call below returns
        # immediately, so THIS node's children are the ones nobody will ever see.
        # Count them and say so.
        #
        # A read that THROWS marks the node truncated with no count rather than
        # leaving it looking like a leaf. That direction is deliberate: claiming
        # 'leaf' about a node we could not inspect is the exact fail-open shape
        # this whole change removes, and a spurious 'there may be more below'
        # costs one extra ui_elements call at worst.
        if ($atBoundary) {
            $unread = $null
            try { $unread = [int]($c.FindAll([System.Windows.Automation.TreeScope]::Children, $condition)).Count } catch { $unread = $null }
            if ($null -eq $unread) {
                $elInfo.truncated = $true
                if ($null -ne $Truncated) { $Truncated.Value = $Truncated.Value + 1 }
            } elseif ($unread -gt 0) {
                $elInfo.truncated = $true
                $elInfo.unreadChildren = $unread
                if ($null -ne $Truncated) { $Truncated.Value = $Truncated.Value + 1 }
            }
        }
        $Elements.Value += $elInfo
        if ($null -ne $Visited) { $Visited.Value = $Visited.Value + 1 }

        Walk-UIA -Element $c -Depth ($Depth + 1) -MaxDepth $MaxDepth -Elements $Elements -Path $childPath -Truncated $Truncated -Visited $Visited
    }
}

# BUG-397 - THE CLASS FIX. ui_elements returns NAMES; ui_click accepted only
# INDICES; so the model had to convert one into the other by hand, and that
# conversion is where it fabricated. Removing the conversion removes the
# fabrication: there is no index left to invent.
#
# Case-insensitive by design, and that is load-bearing rather than incidental -
# PowerShell's -eq on strings ignores case, so a model asking for 'Save As'
# still finds a menu item Windows spells 'Save as'. An exact-case UIA
# PropertyCondition would have failed on precisely that difference and sent the
# model straight back to guessing indices.
#
# Ambiguity FAILS and lists the matches. It must never quietly take the first -
# that is the same defect as the FindFirst() this commit removed from the window
# lookup, one level down.
function Find-UIAElementPathByName($TargetPid, $Name, $AutomationId, $Hwnd) {
    $found = Find-UIAWindow $TargetPid $Hwnd
    if ($found.error) { return @{ error = $found.error } }
    $wantedName = if ($Name) { ([string]$Name).Trim() } else { '' }
    $wantedId = if ($AutomationId) { ([string]$AutomationId).Trim() } else { '' }

    # BUG-397 FOLLOW-UP (2026-09-02, live against Chrome). A SINGLE FIXED SEARCH
    # DEPTH CANNOT SERVE BOTH A DIALOG AND A BROWSER, and picking one number for
    # both made ui_click look incapable of something it can do.
    #
    # Measured on a YouTube tab, same window, same walk, depth varied:
    #
    #   depth  6 -> 28 elements, 8 named, ZERO page content
    #   depth  8 -> 52 elements, 20 named, zero page content
    #   depth 12 -> 109 elements, 29 named, zero page content
    #   depth 16 -> 452 elements, 309 named, 72 page names ("Meet the desktop
    #               setup community"), truncated 0
    #
    # So Chromium's accessibility tree is fully there; it just starts ~14 levels
    # below the window root, and at 6 the only things visible are Minimize,
    # Maximize, Close, New Tab. `ui_click` was therefore refusing every page
    # element in every browser and blaming the ELEMENT ("no element with that
    # name in this window") for a limit of its own search.
    #
    # Escalate instead of guessing: stop at the first depth that matches, so a
    # Notepad menu still costs one shallow walk, and a browser pays for the deep
    # one only when the shallow answers came back empty. The node budget in
    # Walk-UIA is the real bound - the deepest rung here is a ceiling on levels,
    # not on work.
    $searchDepths = @($Script:UIA_NAME_SEARCH_DEPTH, 12, 18)
    $elements = @()
    $truncated = 0
    $visited = 0
    $searchedDepth = 0
    $hits = @()
    foreach ($depth in $searchDepths) {
        $elements = @()
        $truncated = 0
        $visited = 0
        $searchedDepth = $depth
        Walk-UIA -Element $found.element -Depth 0 -MaxDepth $depth -Elements ([ref]$elements) -Path @() -Truncated ([ref]$truncated) -Visited ([ref]$visited)
        $hits = @()
        foreach ($e in $elements) {
            $n = if ($e.name) { ([string]$e.name).Trim() } else { '' }
            $aid = if ($e.automationId) { ([string]$e.automationId).Trim() } else { '' }
            if ($wantedId -ne '') {
                if ($aid -ne '' -and $aid -eq $wantedId) { $hits += $e }
            } elseif ($wantedName -ne '') {
                if ($n -ne '' -and $n -eq $wantedName) { $hits += $e }
            }
        }
        if ($hits.Count -gt 0) { break }
        # Nothing deeper to find: the walk saw every node there is.
        if ($truncated -eq 0 -and $visited -lt $Script:UIA_WALK_NODE_BUDGET) { break }
    }

    $asked = if ($wantedId -ne '') { 'automationId "' + $wantedId + '"' } else { 'name "' + $wantedName + '"' }
    # Say where the search stopped. A zero-match answer from a search that was
    # itself cut short is a different fact from 'this window does not have it',
    # and reporting them as the same thing is how a partial answer reads as final.
    $limitNote = ''
    # Report the depth actually SEARCHED, not the depth it started at. The search
    # escalates, so naming the starting constant here would understate the effort
    # and point the reader at the wrong limit.
    if ($visited -ge $Script:UIA_WALK_NODE_BUDGET) {
        $limitNote = ' (the search stopped at its ' + $Script:UIA_WALK_NODE_BUDGET + '-element budget, having reached depth ' + $searchedDepth + ', so this window may hold more)'
    } elseif ($truncated -gt 0) {
        $limitNote = ' (the search went to depth ' + $searchedDepth + ' and ' + $truncated + ' elements still have children below that)'
    }

    # BUG-397 FOLLOW-UP, found on the first live desktop run (2026-08-31).
    #
    # ONE ELEMENT DESCRIBED TWICE IS NOT TWO ELEMENTS. Measured against Notepad's
    # open File menu: "Save as" matches at ["0","0","0","0","6"] as a MenuItem AND
    # at ["0","0","0","0","6","0"] as the Text child INSIDE it, carrying the same
    # Name. That is the ordinary UIA shape for a labelled control, so under a bare
    # count-based rule EVERY menu item is ambiguous and clicking by name is
    # unusable for the exact case it was built for.
    #
    # The collapse is narrow on purpose. It applies only when every match lies on
    # ONE ancestor chain - each deeper path starts with the shallowest one - in
    # which case the shallowest is the real control and the rest are its own
    # labels. Two matches on DIFFERENT branches are still genuinely ambiguous and
    # still refuse below. This is not "take the first": order never decides it,
    # containment does, and a set that is not a single chain is never collapsed.
    if ($hits.Count -gt 1) {
        $sorted = @($hits | Sort-Object { $_.path.Count })
        $root = $sorted[0]
        $oneChain = $true
        foreach ($h in $sorted) {
            if ($h.path.Count -lt $root.path.Count) { $oneChain = $false; break }
            for ($k = 0; $k -lt $root.path.Count; $k++) {
                if ([string]$h.path[$k] -ne [string]$root.path[$k]) { $oneChain = $false; break }
            }
            if (-not $oneChain) { break }
        }
        if ($oneChain) { $hits = @($root) }
    }

    if ($hits.Count -eq 1) { return @{ path = $hits[0].path; name = $hits[0].name } }

    if ($hits.Count -eq 0) {
        $names = @()
        foreach ($e in $elements) {
            if ($e.name -and ([string]$e.name).Trim() -ne '') {
                $label = [string]$e.name
                if ($names -notcontains $label) { $names += $label }
            }
            if ($names.Count -ge 40) { break }
        }
        $nameText = if ($names.Count -gt 0) { ' Elements this window does expose: ' + ($names -join ', ') + '.' } else { ' This window exposes no named elements at all - its accessibility tree is empty, so use see_and_click with the visible text instead.' }

        # BUG-397 FOLLOW-UP (2026-08-31 live run). This message used to stop at the
        # candidate list: honest, but with no next move in it, which is the same
        # dead end as the bare index error this ticket started from. Two live
        # causes, both named here because neither is guessable from the list:
        #
        #  * A MENU ITEM DOES NOT EXIST UNTIL ITS MENU IS OPEN. "Save as" is
        #    simply absent from Notepad's tree until "File" has been clicked.
        #  * THE PINNED WINDOW MAY BE THE WRONG ONE. Notepad owns TWO top-level
        #    windows, both titled "Untitled - Notepad", and the flyout renders
        #    into the other one - so passing the hwnd from a previous
        #    ui_elements made this search fail where omitting it succeeds. The
        #    hwnd pin is still right for stability; it just has to say when it is
        #    the thing standing in the way.
        $siblingText = ''
        if ($null -ne $Hwnd -and [int]$Hwnd -ne 0) {
            $others = 0
            try { $others = [int](Get-TopLevelWindowCount $TargetPid) - 1 } catch { $others = 0 }
            if ($others -gt 0) {
                $siblingText = ' NOTE: you pinned hwnd ' + $Hwnd + ', and this process owns ' + $others +
                    ' other top-level window(s) - a menu or dialog often renders into one of those. Retry without hwnd to search whichever window UIA reports first.'
            }
        }
        return @{ error = ('No element with ' + $asked + ' in this window' + $limitNote + '.' + $nameText +
            ' If it is a menu item, click its parent menu first - items do not exist in the tree until their menu is open.' +
            $siblingText +
            ' If it is visible on screen but not in this list, use see_and_click with its visible text.') }
    }

    $where = @()
    foreach ($h in $hits) {
        $where += ('[' + (($h.path) -join ',') + '] ' + [string]$h.type)
        if ($where.Count -ge 12) { break }
    }
    return @{ error = ($hits.Count + ' elements share ' + $asked + ', so this is ambiguous and nothing was clicked. Pass elementPath for the one you mean: ' + ($where -join ' | ')) }
}

function Handle-UiClick($TargetPid, $elementPath, $Name, $AutomationId, $Hwnd, $ResolvedElement = $null) {
    $resolvedByName = $null
    if ($null -eq $ResolvedElement -and -not $elementPath) {
        if (-not $Name -and -not $AutomationId) {
            return 'ui_click needs either elementPath (indices from ui_elements) or name (the element''s visible label).'
        }
        $byName = Find-UIAElementPathByName $TargetPid $Name $AutomationId $Hwnd
        if ($byName.error) { return $byName.error }
        $elementPath = $byName.path
        $resolvedByName = $byName.name
    }
    try {
        if ($null -ne $ResolvedElement) {
            # Slice 2: controls_click has already re-validated this exact UIA
            # element (identity, rect, hit-test, enabled) against the live
            # snapshot. Invoking the element it just checked closes the gap
            # between validation and path re-resolution.
            $el = $ResolvedElement
        } else {
            $element = Resolve-UIAElement -TargetPid $TargetPid -ElementPath $elementPath -Hwnd $Hwnd
            if ($element.error) { return $element.error }
            $el = $element.element
        }

        # THE PATTERN LADDER (2026-08-20). Five UIA patterns, each with its own
        # element-specific oracle, and NO silent coordinate fallback.
        #
        # WHY IT GREW. This function had two rungs: InvokePattern, then a synthetic
        # coordinate click. Invoke covers buttons and menu items and nothing else, so
        # checkboxes, radio buttons, tabs, list items, combo boxes and sliders ALL
        # fell through to synthetic input - which is exactly what MSIX-packaged apps
        # silently discard and what foreground-lock blocks. By contrast ui_type
        # already had four rungs including a WM_CHAR post route.
        #
        # WHY THE COORDINATE FALLBACK IS GONE RATHER THAN LAST. ui_click's oracle at
        # the from-pc.js end is `foreground-pid` - "the click landed in the right
        # window" - which that file's own comment says does NOT prove the element
        # reacted. A silent coordinate fallback under that oracle can report success
        # on an MSIX checkbox that never toggled. Each rung below carries a tighter,
        # element-specific post-condition instead, and it is cheap: one property read
        # already paid for by the pattern call.
        #
        # The capability is NOT lost. click_at is its own tool for a deliberate
        # synthetic click, see_and_click reads the screen with OCR when the tree is
        # useless, and cua_click UIA-hit-tests an exact pixel. The failure below
        # names them rather than guessing on the operator's behalf. Consequence worth
        # knowing: a plain text field exposes none of these five patterns, so
        # ui_click on one now fails honestly and points at click_at instead of
        # silently clicking its centre.
        #
        # Ordering is deliberate: Invoke stays first so every button and menu item
        # keeps its existing, live-verified behaviour unchanged.
        #
        # PowerShell has NO C-style comments - a `/* ... */` parses as a command
        # named '/*' and once killed every ui_click on a non-invokable element. Use
        # '#' only.
        $mechanism = $null
        $tried = @()
        $oracle = $null

        # Rung 1 - InvokePattern. Buttons, menu items, links.
        #
        # BUG-397. THIS RUNG HAD NO ORACLE, AND IT IS THE ONE THAT RUNS MOST.
        # Rungs 2-5 each carry a post-condition; rung 1 set $mechanism and left
        # $oracle null, so every button, menu item and link fell through to
        # from-pc.js's `foreground-pid` check - "the target window is still
        # foreground" - which for an in-window click CANNOT FAIL. Notepad stays
        # foreground whether the File menu opened or not.
        #
        # That is not theoretical. vault/Episodic/2026-08-14.jsonl records five
        # ui_click calls on Notepad, every one ok:true with that evidence
        # attached, while the operator said in the same breath "you didn't click
        # on file, you clicked on edit" and "you have to click save as".
        #
        # THIS IS AN ORACLE, NOT A FOURTH ESCALATION RUNG. The WinUI3
        # investigation closed every client-side axis (-NonInteractive,
        # windowsHide, spawn shape, window station/desktop/integrity, message
        # pump/apartment) and concluded the provider REPORTS A STATE CHANGE IT
        # DID NOT PERFORM. Nothing here tries to defeat that - it checks, reports
        # confirmed:false, and lets from-pc.js name see_and_click / click_at.
        #
        # Two signals, both CONTENT checks, deliberately matching rung 4's stated
        # reasoning. Keyboard focus was considered and REJECTED: some providers
        # move focus to the invoked element without honouring the invoke, so a
        # focus signal would confirm exactly the no-op it exists to catch.
        #
        # Accepted consequence: a button that legitimately changes nothing
        # observable (Copy) now reports unverified rather than ok. That is honest
        # rather than wrong, and it is pinned by a test so it cannot be "fixed"
        # back into a false success by the next reader.
        try {
            $invokePattern = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern]
            if ($invokePattern) {
                $tried += 'invoke'
                # BUG-397 FOLLOW-UP (2026-08-31 live run). THE FIRST TWO SIGNALS
                # WERE BLIND TO BOTH THINGS THE OPERATOR ACTUALLY CLICKS. Measured
                # on Notepad, pid-scoped counts either side of each click:
                #
                #   click "File"    -> top-level windows 6 -> 6   (blind)
                #                      window's own children 5 -> 6   <- the flyout
                #   click "Save as" -> top-level windows 6 -> 6   (blind)
                #                      window's own children 6 -> 6   (blind)
                #                      foreground title "Untitled - Notepad"
                #                        -> "Save as"                 <- the dialog
                #
                # So a menu flyout is a CHILD OF THE WINDOW, not a new top-level
                # window, and a file dialog is neither - it simply takes the
                # foreground. Watching only the top-level count reported both of
                # those working clicks as confirmed:false, which is the
                # false-NEGATIVE direction: it calls a working click broken.
                #
                # Foreground WINDOW is not the keyboard-focus signal rejected
                # above. That one was UIA FocusedElement inside the app, which
                # some providers move without honouring the invoke. This is a
                # different window becoming foreground - something only an actual
                # side effect does. Its cost is that an unrelated app stealing
                # foreground during the settle would confirm falsely, which is why
                # this script's header says an idle desktop is part of the
                # instrument.
                $windowsBefore = Get-TopLevelWindowCount $TargetPid
                $childrenBefore = Get-WindowChildCount $TargetPid $Hwnd
                $fgBefore = [int][NativeInput]::GetForegroundWindow()
                $expandBefore = Get-ExpandStateOrNull $el
                # BUG-486 (Slice 4, 2026-12-18). A Chromium/Electron in-page DOM
                # update changes none of the Win32-level signals above: same
                # top-level windows, same window children, same foreground. The
                # UIA subtree under the window DOES change (a label appears, a
                # panel swaps), so a bounded re-read of it is the missing signal.
                # Scoped to the invoked element's Document ancestor when it has
                # one (Chromium/Electron web content), so browser-CHROME churn
                # (Brave's tab "Memory usage ..." tooltip) cannot fake a click.
                # The first read warms Chromium's lazily-built accessibility tree;
                # the baseline is the second read, so an incomplete first walk
                # cannot look like a change afterwards.
                $sigRoot = Get-UiaDocumentRoot $el
                $null = Get-UiaSubtreeSignature $TargetPid $Hwnd $sigRoot
                $subtreeBefore = Get-UiaSubtreeSignature $TargetPid $Hwnd $sigRoot
                $invokePattern.Invoke()
                $windowsAfter = Wait-ForWindowCountChange $TargetPid $windowsBefore 900
                $childrenAfter = Get-WindowChildCount $TargetPid $Hwnd
                $fgAfter = [int][NativeInput]::GetForegroundWindow()
                $expandAfter = Get-ExpandStateOrNull $el
                $mechanism = 'invoke'
                $changed = @()
                if ($windowsBefore -ne $windowsAfter) { $changed += 'top-level window count' }
                if ($childrenBefore -ge 0 -and $childrenAfter -ge 0 -and $childrenBefore -ne $childrenAfter) { $changed += 'window child count' }
                if ($fgBefore -ne $fgAfter) { $changed += 'foreground window' }
                if ($null -ne $expandBefore -and $expandBefore -ne $expandAfter) { $changed += 'expand-collapse state' }
                $subtreeBeforeNote = ''
                $subtreeAfterNote = ''
                if ($changed.Count -eq 0) {
                    $subtreeBeforeNote = ', subtree unreadable'
                    $subtreeAfterNote = ', subtree unreadable'
                    $subtreeAfter = Get-UiaSubtreeSignature $TargetPid $Hwnd $sigRoot
                    if ($subtreeBefore.ok) {
                        $limitedMark = ''
                        if ($null -ne $subtreeBefore.limitedBy) { $limitedMark = ' (partial)' }
                        $subtreeBeforeNote = ', subtree ' + $subtreeBefore.count + ' nodes ' + $subtreeBefore.hash.Substring(0, 8) + $limitedMark
                    }
                    if ($subtreeAfter.ok) {
                        $limitedMark = ''
                        if ($null -ne $subtreeAfter.limitedBy) { $limitedMark = ' (partial)' }
                        $subtreeAfterNote = ', subtree ' + $subtreeAfter.count + ' nodes ' + $subtreeAfter.hash.Substring(0, 8) + $limitedMark
                    }
                    if ($subtreeBefore.ok -and $subtreeAfter.ok -and $null -eq $subtreeBefore.limitedBy -and $null -eq $subtreeAfter.limitedBy -and $subtreeBefore.hash -ne $subtreeAfter.hash) {
                        # Reviewer finding 4 (2026-12-18): a ticking clock / video-time label
                        # changes the subtree with no click at all. A change the click caused
                        # stays put; a page still changing 1.2 s later is NOT attributed to the
                        # click (false positive). Slower than the slowest common 1 Hz ticker.
                        Start-Sleep -Milliseconds 1200
                        $subtreeStable = Get-UiaSubtreeSignature $TargetPid $Hwnd $sigRoot
                        if (-not ($subtreeStable.ok -and $null -eq $subtreeStable.limitedBy)) {
                            $subtreeAfterNote = $subtreeAfterNote + ' (re-read failed)'
                        } elseif ($subtreeStable.hash -ne $subtreeAfter.hash) {
                            $subtreeAfterNote = $subtreeAfterNote + ' (still changing: ' + $subtreeStable.count + ' nodes ' + $subtreeStable.hash.Substring(0, 8) + ')'
                        } else {
                            $changed += 'uia-subtree'
                        }
                    }
                }
                $oracle = @{
                    name = 'invoke-side-effect'
                    before = ('windows ' + $windowsBefore + ', children ' + $childrenBefore + ', fg ' + $fgBefore + ', expand ' + $(if ($null -eq $expandBefore) { 'n/a' } else { $expandBefore }) + $subtreeBeforeNote)
                    after = ('windows ' + $windowsAfter + ', children ' + $childrenAfter + ', fg ' + $fgAfter + ', expand ' + $(if ($null -eq $expandAfter) { 'n/a' } else { $expandAfter }) + $subtreeAfterNote)
                    confirmed = ($changed.Count -gt 0)
                }
                if ($changed.Count -gt 0) { $oracle.changed = $changed }
            }
        } catch { }

        # Rung 2 - TogglePattern. Checkboxes, switches, checkable menu items.
        # Oracle: ToggleState actually moved. This is the rung that catches the MSIX
        # case the old fallback reported as success.
        if (-not $mechanism) {
            try {
                $togglePattern = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern) -as [System.Windows.Automation.TogglePattern]
                if ($togglePattern) {
                    $tried += 'toggle'
                    $before = [string]$togglePattern.Current.ToggleState
                    $togglePattern.Toggle()
                    Start-Sleep -Milliseconds 120
                    $after = [string]$togglePattern.Current.ToggleState
                    $mechanism = 'toggle'
                    $oracle = @{ name = 'toggle-state'; before = $before; after = $after; confirmed = ($before -ne $after) }
                }
            } catch { }
        }

        # Rung 3 - SelectionItemPattern. Radio buttons, list items, tabs.
        # Oracle: IsSelected is true afterwards.
        if (-not $mechanism) {
            try {
                $selectPattern = $el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern) -as [System.Windows.Automation.SelectionItemPattern]
                if ($selectPattern) {
                    $tried += 'selection-item'
                    $before = [bool]$selectPattern.Current.IsSelected
                    $selectPattern.Select()
                    Start-Sleep -Milliseconds 120
                    $after = [bool]$selectPattern.Current.IsSelected
                    $mechanism = 'selection-item'
                    # alreadySelected is not decoration. Live-measured 2026-08-20
                    # against Mouse Properties' first tab: before=true, after=true,
                    # so the post-condition held while the click proved nothing -
                    # this oracle cannot tell "the selection moved" from "it was
                    # already there". Reported so the caller can say which it saw
                    # rather than presenting the weaker case as the stronger one.
                    $oracle = @{ name = 'is-selected'; before = $before; after = $after; confirmed = $after; alreadySelected = $before }
                }
            } catch { }
        }

        # Rung 4 - ExpandCollapsePattern. Combo boxes, tree nodes, menu bar items.
        #
        # DO NOT TRUST ExpandCollapseState ALONE. That is precisely the property that
        # lied: BUG-274 T5 measured Notepad's WinUI3 MenuBarItem reporting
        # ExpandCollapseState = Expanded while no flyout rendered anywhere, verified
        # with two independent oracles. The state is paired here with a real content
        # check - did the number of top-level windows change, which is what a flyout
        # or dropdown actually does. `confirmed` is false when the state moved but
        # nothing appeared, which is the WinUI3 provider defect showing itself rather
        # than being reported as a successful click.
        if (-not $mechanism) {
            try {
                $expandPattern = $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) -as [System.Windows.Automation.ExpandCollapsePattern]
                if ($expandPattern) {
                    $tried += 'expand-collapse'
                    $before = [string]$expandPattern.Current.ExpandCollapseState
                    $windowsBefore = Get-TopLevelWindowCount $TargetPid
                    if ($before -eq 'Expanded') { $expandPattern.Collapse() } else { $expandPattern.Expand() }
                    # BUG-397 follow-up: same fixed-settle false negative as rung 1
                    # above, and this rung's oracle IS the window count, so it was
                    # the more exposed of the two. Waits only when nothing moved.
                    $windowsAfter = Wait-ForWindowCountChange $TargetPid $windowsBefore 900
                    $after = [string]$expandPattern.Current.ExpandCollapseState
                    $mechanism = 'expand-collapse'
                    $oracle = @{
                        name = 'top-level-window-count'
                        before = $before; after = $after
                        windowsBefore = $windowsBefore; windowsAfter = $windowsAfter
                        confirmed = ($windowsBefore -ne $windowsAfter)
                    }
                }
            } catch { }
        }

        # Rung 5 - RangeValuePattern. Sliders, scrollbars, spinners.
        # Oracle: Value moved. A click on a slider nudges it by one small step, which
        # is the closest honest reading of "click" for a range control. Read-only
        # ranges are skipped rather than attempted.
        if (-not $mechanism) {
            try {
                $rangePattern = $el.GetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern) -as [System.Windows.Automation.RangeValuePattern]
                if ($rangePattern -and -not $rangePattern.Current.IsReadOnly) {
                    $tried += 'range-value'
                    $before = [double]$rangePattern.Current.Value
                    $min = [double]$rangePattern.Current.Minimum
                    $max = [double]$rangePattern.Current.Maximum
                    $step = [double]$rangePattern.Current.SmallChange
                    if ($step -le 0) { $step = [Math]::Max((($max - $min) / 100), 1) }
                    $target = [Math]::Min($max, [Math]::Max($min, ($before + $step)))
                    if ($target -eq $before) { $target = [Math]::Max($min, ($before - $step)) }
                    $rangePattern.SetValue($target)
                    Start-Sleep -Milliseconds 120
                    $after = [double]$rangePattern.Current.Value
                    $mechanism = 'range-value'
                    $oracle = @{ name = 'range-value'; before = $before; after = $after; confirmed = ($before -ne $after) }
                }
            } catch { }
        }

        if (-not $mechanism) {
            $name = ''
            try { $name = [string]$el.Current.Name } catch { }
            return ('This element exposes none of the UIA patterns a click can drive (Invoke, Toggle, SelectionItem, ExpandCollapse, RangeValue)' +
                $(if ($name) { ' - element "' + $name + '"' } else { '' }) +
                '. Clicking its centre with synthetic input would report success whether or not it reacted, so it is not done silently. ' +
                'Use click_at with its coordinates for a deliberate synthetic click, see_and_click to find it by its visible text with OCR, ' +
                'or cua_click to hit-test the exact pixel.')
        }

        $result = @{
            clicked = $true
            invoked = ($mechanism -eq 'invoke')
            mechanism = $mechanism
            path = $elementPath
        }
        if ($tried.Count -gt 1) { $result.mechanismsTried = $tried }
        if ($null -ne $oracle) { $result.oracle = $oracle }
        # BUG-397: when the caller passed a name, hand back the path it resolved
        # to. The model then HAS the real indices for its next call instead of
        # deriving them, which is the whole point.
        if ($null -ne $resolvedByName) { $result.matchedName = $resolvedByName }
        return $result
    } catch {
        return ('Click failed: ' + $_.Exception.Message)
    }
}

# WAVE 2 - the read-back oracle. Nothing in this file could previously READ text
# back out of a control, which is why "SendInput accepted 46 events" was the
# strongest evidence ui_type had, and why an empty Notepad could be reported as
# holding 23 typed characters.
#
# Reads the text of the currently FOCUSED element (whatever actually received the
# keystrokes, which is the honest thing to inspect - not the element we hoped for).
# Two patterns, in order of directness:
#   ValuePattern  - edit boxes, most Win32/WinForms/WPF single-line controls.
#   TextPattern   - documents; Notepad, Word, and most rich editors expose this.
# Returns @{ text; via } or $null when the element exposes neither. $null is a
# legitimate, common answer (games, canvas-drawn Electron surfaces) and MUST be
# reported as "cannot confirm" rather than as failure.
#
# TextPattern is READ-ONLY in UI Automation - it has no insertion API, so it can
# serve as an oracle but never as a typing mechanism.
# Chromium/Electron builds its accessibility tree LAZILY, on first UIA query - the
# gotcha this repo already documents for Spotify. Measured live 2026-07-31 against
# an Electron editor: the first Read-FocusedElementText returned $null, and every
# call in a later process returned via=ValuePattern immediately, because the first
# query is what triggered the tree to build.
#
# Without a retry, the FIRST type into a freshly-started Slack/Discord/Electron app
# would report unverified even though the text landed - honest, but needlessly so,
# and it would also deny that type its Enter under Wave 2's messaging guard. One
# retry converts that into a real confirmation.
function Read-FocusedElementText() {
    $r = Read-FocusedElementTextOnce
    if ($null -ne $r) { return $r }
    Start-Sleep -Milliseconds 250
    return Read-FocusedElementTextOnce
}

function Read-FocusedElementTextOnce() {
    try {
        $el = [System.Windows.Automation.AutomationElement]::FocusedElement
        if (-not $el) { return $null }

        try {
            $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern]
            if ($vp) { return @{ text = [string]$vp.Current.Value; via = 'ValuePattern' } }
        } catch { }

        try {
            $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern) -as [System.Windows.Automation.TextPattern]
            if ($tp) { return @{ text = [string]$tp.DocumentRange.GetText(-1); via = 'TextPattern' } }
        } catch { }

        return $null
    } catch {
        return $null
    }
}

# Whitespace-insensitive containment. Typing normalises newlines and some controls
# report a trailing NUL or \r\n the caller never sent, so an exact compare would
# report false mismatches on text that genuinely landed.
function Test-TextLanded($Haystack, $Needle) {
    if ($null -eq $Haystack) { return $false }
    $h = ([string]$Haystack) -replace '\s', ''
    $n = ([string]$Needle) -replace '\s', ''
    if (-not $n) { return $false }
    return $h.Contains($n)
}

# Wave 3 (2026-08-13) - ctrl+s's UIA equivalent, scoped deliberately narrow (see
# Handle-SendKey's combo branch: this is the ONE combo that gets an escalation
# path, not a general mechanism). Finds the first on-screen, invokable element
# literally named 'Save' or 'Save As' anywhere in $Root's tree - a menu item or
# button, whichever the app exposes. Same "bounded by UIA itself" scan as
# Find-EditableDescendants below; a window's control tree is small enough that
# TrueCondition over Descendants is not slow in practice.
function Find-InvokableSaveDescendant($Root) {
    if (-not $Root) { return $null }
    $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($el in $all) {
        try {
            if ($el.Current.IsOffscreen) { continue }
            $name = ([string]$el.Current.Name).Trim().TrimEnd('.', "`u{2026}")
            if ($name -ne 'Save' -and $name -ne 'Save As') { continue }
            $ip = $el.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern]
            if ($ip) { return @{ element = $el; invoke = $ip; name = $name } }
        } catch { }
    }
    return $null
}

# BUG-219 follow-up, investigated live 2026-08-13 and left UNRESOLVED - see
# BUGS.md for the full record. Find-InvokableSaveDescendant above only ever
# finds a 'Save'/'Save As' element that is ALREADY on screen; on Windows 11's
# current Notepad that element does not exist until the top-level 'File' menu
# is opened (confirmed by live UIA enumeration: MenuBar > MenuBarItem
# 'File'/automationId 'File' exists at rest, 'Save'/'Save As'/'Save all' do
# not appear anywhere in the same tree until File is expanded).
#
# This function's mechanism - re-resolve the window fresh by pid rather than
# trust a carried-over element reference, explicitly re-focus the target
# window (Handle-FocusWindow's own AttachThreadInput workaround) before
# invoking, unconditionally force a Collapse-then-Expand toggle rather than
# trust a possibly-stale ExpandCollapseState, then re-scan both the original
# root and the current foreground window with one retry - is correct code.
#
# CORRECTED 2026-08-20. This header used to say the no-op happened
# "SPECIFICALLY when the calling PowerShell process was spawned as a Node
# child_process", and treated a plain `powershell.exe -File script.ps1` run as a
# clean baseline that "opens the File menu and finds Save/Save As/Save all every
# time". BUG-274 T5 (commit d9f2ad2, 2026-08-19) overturned both halves: the
# no-op REPRODUCES in a direct, non-adapter spawn, which falsifies the original
# 2026-08-13 "works standalone" report, and every remaining client-side
# hypothesis was then measured and refuted - -NonInteractive/windowsHide;
# window-station, desktop and integrity level (identical on every field via the
# new uia_context command and scripts/probe-pc-child-context.js); and the
# message-pump / STA-apartment axis (four variants x two hosts via
# uia_pump_probe, all eight runs identical).
#
# The stale version cost a session: it named a cause, so the next reader
# re-opened a closed question from a comment. Same class as BUG-274 T1 and T2 -
# a claim fixed in one place and left standing in another.
#
# WHAT IT ACTUALLY IS: a defect in Notepad's own UIA provider.
# ExpandCollapseState reports 'Expanded' while no flyout renders, verified with
# two independent oracles, on this one WinUI3 MenuBarItem. Not a defect in how
# pc-child calls it - launch/focus/type/click all pass live and oracle-backed on
# both a Win32 app (charmap) and an MSIX app (notepad).
#
# ONE CHECK REMAINS, and it is the operator's to run: the original "works
# standalone" claim came from a script run in a terminal a person opened - a
# CONSOLE-ATTACHED host that probe-uia-pump.js cannot produce, because libuv maps
# `detached` to DETACHED_PROCESS, i.e. no console at all. Run the one-line
# command that probe prints, from a real interactive terminal, against a live
# Notepad. If saveAnywhere is still 0 the console-attached axis closes too and
# Save's honest-failure path (which names write_file) is the permanent answer.
#
# DO NOT open a sixth client-side hypothesis. Kept in the file rather than
# reverted: harmless when it fails (never opens the menu -> never finds Save ->
# the caller's honest-failure path below is unchanged), and it is the correct
# code for any host where the provider behaves.
function Find-SaveViaFileMenu($Root, $TargetPid) {
    if ($TargetPid) {
        try {
            $freshRoot = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
                [System.Windows.Automation.TreeScope]::Children,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid)))
            if ($freshRoot) { $Root = $freshRoot }
        } catch { }
    }
    if (-not $Root) { return $null }
    $fileEl = $null
    try {
        $idCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'File')
        $fileEl = $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $idCond)
    } catch { }
    if (-not $fileEl) {
        try {
            $nameCond = New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::NameProperty, 'File')
            $fileEl = $Root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $nameCond)
        } catch { }
    }
    if (-not $fileEl) { return $null }

    if ($TargetPid) { try { Handle-FocusWindow $TargetPid | Out-Null } catch { } }
    Start-Sleep -Milliseconds 100

    try { $fileEl.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern] | ForEach-Object { $_.Invoke() } } catch { }
    $ecp = $null
    try { $ecp = $fileEl.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) -as [System.Windows.Automation.ExpandCollapsePattern] } catch { }
    $opened = $false
    if ($ecp) {
        try { $ecp.Collapse() } catch { }
        Start-Sleep -Milliseconds 150
        try { $ecp.Expand(); $opened = $true } catch { }
    }
    if (-not $opened) { return $null }

    Start-Sleep -Milliseconds 300
    $scanRoot = $Root
    if ($TargetPid) {
        try {
            $freshRoot2 = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
                [System.Windows.Automation.TreeScope]::Children,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid)))
            if ($freshRoot2) { $scanRoot = $freshRoot2 }
        } catch { }
    }
    $saveEl = Find-InvokableSaveDescendant $scanRoot
    if (-not $saveEl) {
        try {
            $fgNow = [NativeInput]::GetForegroundWindow()
            $fgRoot = [System.Windows.Automation.AutomationElement]::FromHandle($fgNow)
            $saveEl = Find-InvokableSaveDescendant $fgRoot
        } catch { }
    }
    if (-not $saveEl) {
        # Route 2 - one short retry: a flyout's own children can populate a
        # beat after the popup window itself becomes visible.
        Start-Sleep -Milliseconds 300
        $saveEl = Find-InvokableSaveDescendant $scanRoot
        if (-not $saveEl) {
            try {
                $fgNow2 = [NativeInput]::GetForegroundWindow()
                $fgRoot2 = [System.Windows.Automation.AutomationElement]::FromHandle($fgNow2)
                $saveEl = Find-InvokableSaveDescendant $fgRoot2
            } catch { }
        }
    }
    if (-not $saveEl) {
        # Never leave the menu open for whatever runs next. Collapse() via
        # the same pattern we already have a live reference to - SendInput
        # Escape is the same MSIX-blackhole-prone path this whole function
        # exists to route around, so it is the fallback, not the primary.
        try { $ecp.Collapse() } catch {
            try { Send-VkKeyDown $VK_CODES['escape']; Send-VkKeyUp $VK_CODES['escape'] } catch { }
        }
        return $null
    }
    return $saveEl
}

# Every editable, keyboard-focusable, on-screen descendant of $Root, as candidate
# records. Extracted from Handle-FocusMessageBox (Wave 7) so Handle-UiType can use
# the same live-proven search - measured 2026-07-31 against a real Electron window:
# 7 candidates found, SetFocus via TextPattern.
#
# Callers rank the results themselves, because "the place text goes" differs by
# intent: a chat app's compose box is the LOWEST box on screen, while a text
# editor's document is the LARGEST. One shared search, two honest pick strategies.
function Find-EditableDescendants($Root) {
    $candidates = @()
    if (-not $Root) { return $candidates }
    # Bounded by UIA itself; a window's tree is small enough that this is not slow.
    $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
        [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($el in $all) {
        try {
            if (-not $el.Current.IsKeyboardFocusable) { continue }
            if ($el.Current.IsOffscreen) { continue }
            $editable = $false
            $via = $null
            try {
                $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern]
                if ($vp -and -not $vp.Current.IsReadOnly) { $editable = $true; $via = 'ValuePattern' }
            } catch { }
            if (-not $editable) {
                try {
                    $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern) -as [System.Windows.Automation.TextPattern]
                    if ($tp) { $editable = $true; $via = 'TextPattern' }
                } catch { }
            }
            if (-not $editable) { continue }
            $r = $el.Current.BoundingRectangle
            if ($r.Width -le 0 -or $r.Height -le 0) { continue }
            # ControlType matters for the editor case: a read-only document also
            # exposes TextPattern, so Edit/Document is the signal that this is
            # where typing belongs rather than merely somewhere text can be read.
            $ctName = 'unknown'
            try { $ctName = [string]$el.Current.ControlType.ProgrammaticName } catch { }
            $candidates += @{
                element = $el
                name = [string]$el.Current.Name
                via = $via
                controlType = $ctName
                isTextEntry = ($ctName -match 'ControlType\.(Edit|Document)$')
                area = [double]($r.Width * $r.Height)
                bottom = [double]($r.Y + $r.Height)
                cx = [int]($r.X + $r.Width / 2)
                cy = [int]($r.Y + $r.Height / 2)
            }
        } catch { }
    }
    return $candidates
}

# WAVE 9 (BUG-070) - "is this the same application?" by process ancestry.
#
# A WebView2 app spans two processes: the shell owns the window the caller knows
# about, the renderer child owns the text boxes AND takes the foreground once
# anything inside it is focused. So a guard written as `foregroundPid -ne callerPid`
# rejects the app's own renderer. That already bit the Enter guard (BUG-066) and then
# bit clear_focused_box and focus_message_box the same way.
#
# Ancestry in EITHER direction counts: the caller may hold the shell pid while the
# renderer is foreground, or the reverse.
function Test-SameApp($PidA, $PidB) {
    if (-not $PidA -or -not $PidB) { return $false }
    $a = [int]$PidA; $b = [int]$PidB
    if ($a -eq $b) { return $true }
    $parentOf = @{}
    try {
        foreach ($proc in (Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
            $parentOf[[int]$proc.ProcessId] = [int]$proc.ParentProcessId
        }
    } catch { return $false }
    foreach ($pair in @(@($a, $b), @($b, $a))) {
        $cur = $pair[0]
        for ($h = 0; $h -lt 8; $h++) {
            if (-not $parentOf.ContainsKey($cur)) { break }
            $cur = $parentOf[$cur]
            if ($cur -eq 0) { break }
            if ($cur -eq $pair[1]) { return $true }
        }
    }
    return $false
}

# WAVE 9 (BUG-065) - find the surface that actually holds the text boxes.
#
# A window's own UIA tree is not always where its UI lives. WhatsApp Desktop's
# foreground window is a WinUI shell (~8 elements) while the whole interface is a
# msedgewebview2 CHILD PROCESS registered as a SEPARATE desktop child, so walking
# down from the foreground hwnd finds nothing editable at all. Teams and other
# WebView2 apps share this shape.
#
# The link is PROCESS PARENTAGE. Geometry was tried first and was wrong: "the
# window whose centre lies inside the foreground window" matched a Notepad that
# merely overlapped WhatsApp and offered ITS document as the message box - BUG-052
# (right-looking target, wrong app) with a human on the other end. Titles are no
# better; they break on localisation and on the unread prefix ("(194) WhatsApp").
#
# Returns @{ root; candidates; embeddedPid } or $null. embeddedPid is non-null only
# when the surface was found in a descendant process rather than the window itself.
function Resolve-EditableSurface($Hwnd) {
    if ($Hwnd -eq [IntPtr]::Zero) { return $null }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($Hwnd)
    if (-not $root) { return $null }

    $candidates = Find-EditableDescendants $root
    if ($candidates.Count -eq 0) {
        # Chromium builds its accessibility tree lazily, on first query.
        Start-Sleep -Milliseconds 300
        $candidates = Find-EditableDescendants $root
    }
    if ($candidates.Count -gt 0) {
        return @{ root = $root; candidates = $candidates; embeddedPid = $null }
    }

    $fgPid = 0
    [void][NativeInput]::GetWindowThreadProcessId($Hwnd, [ref]$fgPid)

    $parentOf = @{}
    try {
        foreach ($proc in (Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
            $parentOf[[int]$proc.ProcessId] = [int]$proc.ParentProcessId
        }
    } catch { }
    $isDescendant = {
        param($CandidatePid)
        if ($CandidatePid -eq $fgPid) { return $true }
        $cur = $CandidatePid
        for ($hops = 0; $hops -lt 8; $hops++) {
            if (-not $parentOf.ContainsKey($cur)) { return $false }
            $cur = $parentOf[$cur]
            if ($cur -eq 0) { return $false }
            if ($cur -eq $fgPid) { return $true }
        }
        return $false
    }

    $desktop = [System.Windows.Automation.AutomationElement]::RootElement
    $siblings = $desktop.FindAll([System.Windows.Automation.TreeScope]::Children,
        [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($s in $siblings) {
        try {
            if ($s.Current.IsOffscreen) { continue }
            $spid = [int]$s.Current.ProcessId
            if ($spid -eq $fgPid) { continue }              # already searched above
            if (-not (& $isDescendant $spid)) { continue }
            $found = Find-EditableDescendants $s
            if ($found.Count -gt 0) {
                return @{ root = $s; candidates = $found; embeddedPid = $spid }
            }
        } catch { }
    }
    return $null
}

# WAVE 9 (BUG-059) - put the caret in a real edit control before injecting.
#
# 2026-07-31 20:03: focus_window reported focused:true, ui_type's foreground
# pre-check passed, typedIntoTitle read "Untitled - Notepad", SendInput injected 7
# events - and the document stayed empty, with the read-back finding a focused
# element exposing NEITHER ValuePattern NOR TextPattern. That combination only
# happens when the focused element is the window frame, not its editor: a
# SYNTHETIC foreground grant (AttachThreadInput / lock-timeout / minimize-restore)
# activates a window without giving any child keyboard focus, so the keystrokes
# had no editable target at all.
#
# So the read-back's $null was never only a verification gap - it was the symptom
# of the typing failure itself. Finding an editable descendant and focusing it
# fixes both halves: the keystrokes get a target, and the oracle gets a patterned
# element to read.
function Focus-EditableDescendant($Hwnd) {
    try {
        if ($Hwnd -eq [IntPtr]::Zero) { return @{ focused = $false; reason = 'no foreground window' } }
        # Resolve-EditableSurface, not FromHandle alone: a WebView2 app (WhatsApp,
        # Teams) keeps its text boxes in a child process's separate desktop window,
        # so searching only the foreground window's own tree finds nothing and the
        # caret is never placed - measured against WhatsApp on 2026-07-31.
        $surface = Resolve-EditableSurface $Hwnd
        if (-not $surface) {
            return @{ focused = $false; reason = 'neither the foreground window nor any surface it embeds contains an editable, keyboard-focusable element' }
        }
        $candidates = $surface.candidates

        # A text editor's document is the biggest editable surface in its window;
        # Edit/Document control types outrank anything else that merely exposes a
        # text pattern (toolbars, read-only panes).
        $pick = $candidates | Sort-Object -Property @{ Expression = 'isTextEntry'; Descending = $true },
                                                    @{ Expression = 'area'; Descending = $true } |
                Select-Object -First 1

        $method = $null
        try { $pick.element.SetFocus(); $method = 'uia-setfocus'; Start-Sleep -Milliseconds 120 } catch { }

        $read = Read-FocusedElementText
        if ($null -eq $read) {
            # SetFocus is advisory - some controls ignore it. A click on the
            # element's centre is what a human would do.
            try {
                Click-AtScreenCoords $pick.cx $pick.cy
                $method = 'click-center'
                Start-Sleep -Milliseconds 180
                $read = Read-FocusedElementText
            } catch { }
        }

        if ($null -eq $read) {
            return @{
                focused = $false
                reason = ('found ' + $candidates.Count + ' editable element(s) in the foreground window but could not put the caret in one (tried UIA SetFocus and a click)')
                candidateCount = $candidates.Count
            }
        }

        return @{
            focused = $true
            method = $method
            via = $pick.via
            controlType = $pick.controlType
            name = $pick.name
            candidateCount = $candidates.Count
        }
    } catch {
        return @{ focused = $false; reason = ('could not search the foreground window for an edit control: ' + $_.Exception.Message) }
    }
}

# The caret's owner, as UIA sees it. This is where a keystroke actually goes, and it
# is NOT the same thing as the foreground window: on 2026-08-02 WhatsApp (pid 2132)
# held the foreground while Brave (pid 7972) held the caret, so SendInput typed into
# Brave's address bar while every foreground-based guard passed. Defined next to its
# two callers (Handle-UiType, Handle-SendKey) rather than beside the other pid helpers
# so the guard and the thing it measures stay readable together.
#
# Returns 0 when UIA cannot answer. 0 means UNKNOWN, never "no owner" - callers must
# not treat it as a mismatch.
function Get-CaretOwnerPid() {
    try {
        $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($fe) { return [int]$fe.Current.ProcessId }
    } catch { }
    return 0
}

function Handle-UiType($text, $TargetPid, $elementPath) {
    if (-not $text) { return 'Text is required.' }
    try {
        # If a target element is specified, try to set focus there first.
        #
        # SetFocus is ADVISORY and throws on elements that refuse focus -
        # "Target element cannot receive focus." Win11's WinUI3 Notepad does
        # exactly that. This call was the only unguarded SetFocus in the file
        # (the other three are wrapped), so that exception escaped to the outer
        # catch and aborted the WHOLE handler with "Type failed: ...", before a
        # single typing route ran. It killed uia-setvalue and wm-char-post -
        # the two routes that need no focus at all and are the measured-working
        # ones on MSIX Notepad. Live failure 2026-08-14, ui_type into pid 11604.
        # Focus here is an optimisation, never a precondition: on failure fall
        # through and let the escalation ladder do its job.
        $preFocusNote = $null
        if ($TargetPid -and $elementPath) {
            $element = Resolve-UIAElement -TargetPid $TargetPid -ElementPath $elementPath
            if (-not $element.error) {
                try {
                    $element.element.SetFocus()
                    Start-Sleep -Milliseconds 50
                } catch {
                    $preFocusNote = 'target element refused focus (' + $_.Exception.Message + '); continued via the escalation ladder'
                }
            }
        }

        # FIX 3 (belt-and-suspenders on top of FIX 2's honest focus_window):
        # SendInput types into whatever window the OS currently has foreground,
        # not whatever the caller intended. When a target pid is known, confirm
        # the foreground window is actually owned by that pid before injecting
        # a single keystroke - a stale/drifted foreground (e.g. a confirm-dialog
        # round trip that moved focus away) must surface as an honest failure
        # so the retry loop re-attempts instead of typing into the wrong window.
        if ($TargetPid) {
            $fgHwnd = [NativeInput]::GetForegroundWindow()
            $fgPid = 0
            [void][NativeInput]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid)
            # Same-APP, not same-pid (BUG-070). A WebView2 app's renderer child owns
            # the foreground window once one of its text boxes has focus, so strict
            # equality aborted a legitimate type into WhatsApp. Typing into a
            # DIFFERENT application is still refused, which is the property that matters.
            if (-not (Test-SameApp $fgPid $TargetPid)) {
                return ('Type aborted: foreground window belongs to PID ' + $fgPid +
                    ', which is not part of target PID ' + $TargetPid + "'s application.")
            }

            # CARET-OWNER GUARD (2026-08-02). The check above is necessary and was never
            # sufficient. Measured live: WhatsApp (pid 2132) held the FOREGROUND and
            # passed this guard, while Brave (pid 7972) held the CARET - so SendInput,
            # which follows the caret and not the window, typed "mom" into Brave's
            # address bar, and the read-back then read Brave's address bar and called it
            # confirmed. Foreground is where the window is; the caret is where the
            # keystrokes go. Both have to belong to the target.
            #
            # A caret owner of 0 means UIA could not tell us - an honest unknown, and the
            # Focus-EditableDescendant path below exists precisely to fix "nothing is
            # focused", so that case must NOT abort here.
            $caretPid = Get-CaretOwnerPid
            if ($caretPid -and -not (Test-SameApp $caretPid $TargetPid)) {
                $caretLabel = ''
                try { $caretLabel = ' (' + (Get-Process -Id $caretPid -ErrorAction Stop).ProcessName + ')' } catch { }
                return ('Type aborted: the keyboard caret belongs to PID ' + $caretPid + $caretLabel +
                    ', which is not part of target PID ' + $TargetPid + "'s application. The " +
                    'foreground window is the target but the caret is not, so the keystrokes would ' +
                    'have gone into the wrong app. Nothing was typed.')
            }
        }

        # Audit honesty: capture what is ACTUALLY foreground at injection time,
        # TargetPid or not - when the caller omits pid (the "type into whatever
        # has focus" contract), typed:true previously gave zero visibility into
        # where the keystrokes landed. Best-effort: a lookup failure must never
        # block typing.
        $typedIntoPid = 0
        $typedIntoTitle = $null
        try {
            $curFgHwnd = [NativeInput]::GetForegroundWindow()
            [void][NativeInput]::GetWindowThreadProcessId($curFgHwnd, [ref]$typedIntoPid)
            $sb = New-Object System.Text.StringBuilder 512
            [void][NativeInput]::GetWindowText($curFgHwnd, $sb, 512)
            $typedIntoTitle = $sb.ToString()
        } catch { }

        # WAVE 2 - snapshot the target's text BEFORE injecting. Comparing only the
        # AFTER state is not enough: Notepad hands back the whole document, so text
        # left over from an earlier run would read as a successful type. Requiring
        # the content to have CHANGED as well is what makes this a real oracle.
        $beforeRead = Read-FocusedElementText

        # WAVE 9 (BUG-059) - no editable control has the caret. Foreground is not
        # focus: a synthetic activation puts the window in front without focusing
        # anything inside it, and SendInput then injects into nothing. Place the
        # caret first, then read the BEFORE state again from the element we chose.
        $caretPlacement = $null
        if ($null -eq $beforeRead) {
            $curFg = [NativeInput]::GetForegroundWindow()
            $caretPlacement = Focus-EditableDescendant $curFg
            if ($caretPlacement.focused) {
                $beforeRead = Read-FocusedElementText
            }
        }

        # WAVE 9 (BUG-061) - TRY, VERIFY, ESCALATE. The real root cause of BUG-051.
        #
        # Measured 2026-07-31 against Win11 Notepad, with diagnose_type fixed so its
        # inter-route clear no longer rides the mechanism under test:
        #
        #   uia-valuepattern-setvalue     LANDED
        #   uia-setfocus-then-sendinput   did NOT land  (48 events "injected")
        #   sendinput-unicode             did NOT land  (48 events "injected")
        #   wm-char-post                  LANDED
        #
        # SendInput is documented to fail silently when blocked by UIPI: "neither
        # GetLastError nor the return value will indicate the failure". Win11's
        # packaged Notepad is such a target, so the production path reported a full
        # injection into a document that never received a character. No amount of
        # focus or window work fixes that - the MECHANISM is blocked.
        #
        # SendInput stays FIRST: it is the only route that honours the caret's
        # position, and the only one proven against Chromium/Electron (BUG-053's
        # stray Enter reached a real Slack DM). The Wave 2 read-back then decides
        # whether to escalate, which turns verification into recovery instead of
        # just reporting.
        $mechanism = 'sendinput-unicode'
        $mechanismsTried = @('sendinput-unicode')
        $script:LastVkSent = $null
        Send-UnicodeText $text
        # BUG-042-class honest failure: SendInput injected zero events (UIPI /
        # a higher-integrity foreground app blocked it) - report failure instead
        # of the silent typed:$true that shipped before this fix.
        if ($null -ne $script:LastVkSent -and $script:LastVkSent -lt 1) {
            return "Type failed: SendInput injected 0 events (input may be blocked by a higher-integrity foreground app)."
        }

        # Escalate ONLY on proof that nothing landed: the oracle answered, the text
        # is absent, AND the content is byte-identical to the before-state. An
        # unreadable or partially-changed control is ambiguous, and retrying there
        # would type the text twice - a duplicated message is worse than an honest
        # "I could not confirm this".
        Start-Sleep -Milliseconds 120
        $probe = Read-FocusedElementText
        $provablyAbsent = ($null -ne $probe) -and ($null -ne $beforeRead) -and
                          (-not (Test-TextLanded $probe.text $text)) -and
                          ([string]$probe.text -eq [string]$beforeRead.text)

        if ($provablyAbsent) {
            # Route 2 - UIA ValuePattern.SetValue, which does not travel through the
            # input stack at all, so UIPI cannot block it. SetValue REPLACES the
            # whole value, so the existing content is re-supplied explicitly and the
            # new text appended; passing $text alone would silently wipe the
            # operator's document. Caret position is lost (append-at-end), which is
            # why this is the fallback and not the default.
            $mechanismsTried += 'uia-setvalue'
            try {
                $el = [System.Windows.Automation.AutomationElement]::FocusedElement
                $vp = $null
                if ($el) { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern] }
                if ($vp -and -not $vp.Current.IsReadOnly) {
                    $vp.SetValue(([string]$beforeRead.text) + $text)
                    Start-Sleep -Milliseconds 120
                    $probe = Read-FocusedElementText
                    if ($null -ne $probe -and (Test-TextLanded $probe.text $text)) { $mechanism = 'uia-setvalue' }
                }
            } catch { }

            if ($mechanism -eq 'sendinput-unicode') {
                # Route 3 - WM_CHAR posted straight to the focused child control.
                # GetFocus is thread-local, so our input queue must be attached to
                # the foreground thread's first, or it reports our own (windowless)
                # focus and the characters go nowhere.
                $mechanismsTried += 'wm-char-post'
                try {
                    $fgH2 = [NativeInput]::GetForegroundWindow()
                    $fgP2 = 0
                    $fgThread = [NativeInput]::GetWindowThreadProcessId($fgH2, [ref]$fgP2)
                    $ourThread = [NativeInput]::GetCurrentThreadId()
                    $attached2 = [NativeInput]::AttachThreadInput($ourThread, $fgThread, $true)
                    $target = [IntPtr]::Zero
                    try { if ($attached2) { $target = [NativeInput]::GetFocus() } }
                    finally { if ($attached2) { [void][NativeInput]::AttachThreadInput($ourThread, $fgThread, $false) } }
                    if ($target -eq [IntPtr]::Zero) { $target = $fgH2 }
                    foreach ($ch in $text.ToCharArray()) {
                        [void][NativeInput]::PostMessage($target, [NativeInput]::WM_CHAR, [IntPtr][int][char]$ch, [IntPtr]0)
                        Start-Sleep -Milliseconds 3
                    }
                    Start-Sleep -Milliseconds 150
                    $probe = Read-FocusedElementText
                    if ($null -ne $probe -and (Test-TextLanded $probe.text $text)) { $mechanism = 'wm-char-post' }
                } catch { }
            }
        }

        $result = @{ typed = $true; length = $text.Length; typedIntoPid = [int]$typedIntoPid; typedIntoTitle = $typedIntoTitle }
        $result.mechanism = $mechanism
        # 2026-08-10 (BUG-066, second half). caretSameApp below fixed the CARET
        # comparison for WebView2 apps; the FOREGROUND comparison in from-pc.js was
        # left doing strict pid equality and fails the same way. Measured live in
        # vault/Audit/2026-08-09.jsonl: two whatsapp_send attempts refused with
        # 'the text went to "Chrome Legacy Window" (pid 15956), not the target
        # (pid 15928)' - 15956 is WhatsApp.Root's own msedgewebview2 child, i.e.
        # the same application, and the message really was typed in the right
        # place. Same rule as caretSameApp: Test-SameApp is the only thing that
        # knows a shell and its renderer child are one app, so that knowledge
        # stays here and JS reads the verdict. Reported, not enforced.
        if ($TargetPid -and $typedIntoPid) {
            $result.typedIntoSameApp = [bool](Test-SameApp $typedIntoPid $TargetPid)
        }
        if ($mechanismsTried.Count -gt 1) { $result.mechanismsTried = $mechanismsTried }

        # Whether the caret had to be placed, and how. This is the diagnostic that
        # was missing on 2026-07-31: "unavailable" alone could not distinguish
        # "this surface has no readable pattern" from "nothing was focused at all".
        if ($null -ne $caretPlacement) {
            $result.caretPlaced = [bool]$caretPlacement.focused
            if ($caretPlacement.focused) {
                $result.caretPlacedVia = [string]$caretPlacement.method
                $result.caretControlType = [string]$caretPlacement.controlType
            } else {
                $result.caretPlacementReason = [string]$caretPlacement.reason
            }
        }

        # WAVE 9 (BUG-066) - which process actually owns the caret.
        #
        # typedIntoPid is the FOREGROUND window's pid, and for a WebView2 app that is
        # the shell (WhatsApp.Root), while the caret sits in its renderer child
        # (msedgewebview2). Enter goes to the caret, not to the shell, so a guard
        # comparing Enter's target against typedIntoPid refuses a legitimate send -
        # measured against WhatsApp on 2026-07-31. Report the caret's real owner so
        # the Enter guard can tell "a child of the same app" from "a different app".
        try {
            $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($fe) {
                $result.focusedPid = [int]$fe.Current.ProcessId
                # 2026-08-02: focusedPid alone could not be turned into a sentence. The
                # cross-check in from-pc.js has to tell the operator WHICH app the
                # keystrokes went to ("they went to Brave, not WhatsApp"), and a bare
                # number cannot do that. Best-effort - a name lookup must never break a
                # type that otherwise worked.
                try { $result.focusedProcess = [string](Get-Process -Id $result.focusedPid -ErrorAction Stop).ProcessName } catch { }
                # Whether the caret STILL belongs to the target, evaluated here - after
                # injection and immediately before the read-back. The pre-injection guard
                # cannot cover this moment: the caret can drift mid-type, and
                # Focus-EditableDescendant can legitimately move it. This is the flag
                # from-pc.js needs in order to know whether the read-back it is about to
                # receive describes the target's control or some other app's.
                #
                # Reported, not enforced, and only when a target was named. Test-SameApp
                # is the one place that knows a WebView2 shell and its renderer child are
                # the same application, so that knowledge is not duplicated in JS.
                if ($TargetPid) {
                    $result.caretSameApp = [bool](Test-SameApp $result.focusedPid $TargetPid)
                }
            }
        } catch { }

        # Read back. A brief settle first: SendInput is asynchronous, so the control
        # has usually not processed the last character when SendInput returns.
        Start-Sleep -Milliseconds 120
        $afterRead = Read-FocusedElementText

        if ($null -eq $afterRead) {
            # No readable pattern. Genuinely unknown - not a failure.
            $result.readBack = 'unavailable'
            if ($null -ne $caretPlacement -and -not $caretPlacement.focused) {
                # The stronger statement, and the one that was true tonight: nothing
                # editable held the caret, so the keystrokes most likely went nowhere.
                $result.readBackReason = 'nothing editable had the keyboard caret and one could not be focused (' +
                    [string]$caretPlacement.reason + '), so the keystrokes probably went nowhere'
            } else {
                $result.readBackReason = 'the focused control exposes neither ValuePattern nor TextPattern, so its text cannot be read back'
            }
        } elseif (Test-TextLanded $afterRead.text $text) {
            $changed = ($null -eq $beforeRead) -or ($beforeRead.text -ne $afterRead.text)
            if ($changed) {
                $result.readBack = 'confirmed'
                $result.readBackVia = $afterRead.via
                # Bounded: a whole document could be megabytes, and this value is
                # spoken aloud and written to episodic memory.
                $t = [string]$afterRead.text
                if ($t.Length -gt 400) { $t = $t.Substring($t.Length - 400) }
                $result.readBackText = $t
            } else {
                # The text is present but nothing changed: it was already there, so
                # this injection cannot be shown to have done anything.
                $result.readBack = 'unchanged'
                $result.readBackVia = $afterRead.via
                $result.readBackReason = 'the control already contained this text and its contents did not change, so the keystrokes cannot be confirmed to have landed'
            }
        } else {
            # The oracle spoke and contradicted us. This is the empty-Notepad case.
            $result.readBack = 'mismatch'
            $result.readBackVia = $afterRead.via
            $a = [string]$afterRead.text
            if ($a.Length -gt 400) { $a = $a.Substring(0, 400) }
            $result.readBackText = $a
            $result.readBackReason = 'the control does not contain the text after injection'
        }

        # A refused pre-focus is not a failure, but it must not vanish either:
        # it is the difference between "the ladder was never needed" and "the
        # ladder is the only reason this worked".
        if ($preFocusNote) { $result.preFocus = $preFocusNote }

        return $result
    } catch {
        return ('Type failed: ' + $_.Exception.Message)
    }
}

# WAVE 7 - find and focus a real message box inside a window, then PROVE the
# caret is in it.
#
# app_reply needs to type into the compose box of whatever chat app is already
# open. Guessing a coordinate is how you type into a search field, a channel name,
# or someone's message history. So the box is located through UIA: an element that
# is genuinely editable (ValuePattern that is not read-only, or TextPattern) AND
# keyboard-focusable, preferring the one lowest on screen - in every chat client
# the compose box sits at the bottom, while search sits at the top.
#
# SetFocus first (reliable, no pointer involved), falling back to a click at the
# element's centre for surfaces that ignore programmatic focus - the same
# escalation philosophy as Handle-UiClick. Either way it then re-reads
# FocusedElement and confirms the thing now holding the caret is editable. No
# editable element, or focus that will not take, is an honest stop: "I can see the
# app, I cannot find its message box" beats typing into the wrong field.
# WAVE 9 (BUG-068): $Role selects WHICH box. Measured 2026-08-01 - typing into a
# chat app's search field cannot go through ui_type alone, because ui_type places the
# caret in the LARGEST text entry when nothing readable holds it, and a composer
# (612x34 in WhatsApp) always beats a search field (367x31). A search term therefore
# landed in the operator's message composer. The box has to be chosen deliberately.
#
#   'compose' (default) - lowest on screen, unchanged behaviour for app_reply.
#   'search'            - an editable element whose Name says search, else the
#                         HIGHEST on screen. Both chat clients tested put search at
#                         the top; the name match is preferred because position is a
#                         weaker signal than the app's own label.
function Handle-FocusMessageBox($TargetPid, $Role) {
    if (-not $TargetPid) { return 'PID is required.' }
    try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$TargetPid)
        $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
        if (-not $win) { return ('No window found for PID ' + $TargetPid + '.') }

        # A WebView2 app (WhatsApp, Teams) keeps its text boxes in a child process's
        # own desktop window, so searching this window's tree alone finds nothing.
        $candidates = Find-EditableDescendants $win
        if ($candidates.Count -eq 0) {
            # Try the pid's own main window first, then whatever is actually in front
            # - once a WebView2 app's box has been focused its RENDERER owns the
            # foreground window, and that is the tree holding the text boxes.
            $proc = $null
            try { $proc = Get-Process -Id $TargetPid -ErrorAction Stop } catch { }
            if ($proc -and $proc.MainWindowHandle -ne [IntPtr]::Zero) {
                $surface = Resolve-EditableSurface $proc.MainWindowHandle
                if ($surface) { $candidates = $surface.candidates }
            }
            if ($candidates.Count -eq 0) {
                $fgH = [NativeInput]::GetForegroundWindow()
                $fgP = 0
                [void][NativeInput]::GetWindowThreadProcessId($fgH, [ref]$fgP)
                if (Test-SameApp $fgP $TargetPid) {
                    $surface2 = Resolve-EditableSurface $fgH
                    if ($surface2) { $candidates = $surface2.candidates }
                }
            }
        }

        if ($candidates.Count -eq 0) {
            return ('Found the window for PID ' + $TargetPid + ' but no editable, keyboard-focusable element in it - cannot locate a message box.')
        }

        $wantSearch = ([string]$Role -eq 'search')
        if ($wantSearch) {
            $named = @($candidates | Where-Object { [string]$_.name -match 'search' })
            if ($named.Count -gt 0) {
                $pick = $named | Sort-Object -Property bottom | Select-Object -First 1
            } else {
                # Highest on screen - search sits above the conversation.
                $pick = $candidates | Sort-Object -Property bottom | Select-Object -First 1
            }
        } else {
            # Lowest on screen: the compose box, not the search field.
            $pick = $candidates | Sort-Object -Property bottom -Descending | Select-Object -First 1
        }

        $method = $null
        try { $pick.element.SetFocus(); $method = 'uia-setfocus'; Start-Sleep -Milliseconds 120 } catch { }

        $focused = Read-FocusedElementText
        if ($null -eq $focused) {
            # SetFocus did not take (or the focused element is unreadable) - click it.
            try {
                Click-AtScreenCoords $pick.cx $pick.cy
                $method = 'click-center'
                Start-Sleep -Milliseconds 180
                $focused = Read-FocusedElementText
            } catch { }
        }

        if ($null -eq $focused) {
            return ('Located a message box in PID ' + $TargetPid + ' but could not put the caret in it (tried UIA SetFocus and a click), so typing there cannot be trusted.')
        }

        return @{
            focused = $true
            method = $method
            via = $pick.via
            name = $pick.name
            x = $pick.cx
            y = $pick.cy
            candidateCount = $candidates.Count
            # What is already sitting in the box. app_reply reports this so a draft
            # someone else was writing is never silently appended to.
            existingText = [string]$focused.text
        }
    } catch {
        return ('Could not find a message box: ' + $_.Exception.Message)
    }
}

# WAVE 9 (BUG-064) - WHO is this message addressed to?
#
# whatsapp_send verified the WINDOW it typed into and never the RECIPIENT. The
# window title is "(194) WhatsApp" whether the open conversation is your mother or
# your employer, so if the deep link failed to switch conversations the message
# would be typed into whichever chat happened to be open and Enter pressed on it.
# That is BUG-052's mistake (right pid, wrong target) pointed at a human instead of
# a text editor, and it is not a recoverable error.
#
# Measured against WhatsApp Desktop 2026-07-31: its compose box is
# ControlType.Edit with Name "Type a message to <recipient>" and a WRITABLE
# ValuePattern. The Name is the oracle - the app itself telling us who it will send
# to. A second, independent one exists as the conversation-header Button
# ("<recipient> ... Message yourself"), returned as headerName.
#
# The compose box is the LOWEST writable Edit in the window (y~898 versus the
# search box's y~254), which is Wave 7's message-box heuristic reused.
function Handle-ReadComposeBox($TargetPid) {
    try {
        $hwnd = [NativeInput]::GetForegroundWindow()
        if ($TargetPid) {
            $fgP = 0
            [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgP)
            # Same-APP, not same-pid - see Test-SameApp (BUG-070).
            if (-not (Test-SameApp $fgP $TargetPid)) {
                return ('The foreground window belongs to PID ' + $fgP + ', which is not part of PID ' + $TargetPid + "'s application.")
            }
        }
        # The text boxes are not always in the foreground window's own tree: a
        # WebView2 app (WhatsApp, Teams) keeps them in a child process registered
        # as a separate desktop window. Resolve-EditableSurface handles that, by
        # process parentage rather than geometry - see its header for why geometry
        # offered up an overlapping Notepad as the message box.
        $surface = Resolve-EditableSurface $hwnd
        if (-not $surface) {
            return 'No editable element found in the foreground window (or any surface embedded in it), so its message box cannot be identified.'
        }
        $candidates = $surface.candidates
        $root = $surface.root
        $readFromPid = $surface.embeddedPid

        $pick = $candidates | Sort-Object -Property bottom -Descending | Select-Object -First 1

        # The conversation header: an independent second opinion on who is open.
        $headerName = $null
        try {
            $btns = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [System.Windows.Automation.ControlType]::Button)))
            $best = $null
            foreach ($b in $btns) {
                try {
                    $rb = $b.Current.BoundingRectangle
                    # Header row: above the message area, right of the chat list.
                    if ($rb.Y -gt 260 -or $rb.Y -lt 60) { continue }
                    if ($rb.Width -lt 200) { continue }
                    if ($null -eq $best -or $rb.Width -gt $best.Current.BoundingRectangle.Width) { $best = $b }
                } catch { }
            }
            if ($best) { $headerName = [string]$best.Current.Name }
        } catch { }

        return @{
            name = [string]$pick.name
            controlType = [string]$pick.controlType
            currentText = [string](& {
                try {
                    $vp = $pick.element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern]
                    if ($vp) { return [string]$vp.Current.Value }
                } catch { }
                return ''
            })
            headerName = $headerName
            candidateCount = $candidates.Count
            # Non-null when the compose box was found in a surface EMBEDDED in the
            # foreground window rather than in the window's own tree.
            readFromPid = $readFromPid
        }
    } catch {
        return ('Could not read the message box: ' + $_.Exception.Message)
    }
}

# WAVE 9 (BUG-069) - empty a text box, provably.
#
# Needed because ctrl+a and Delete both ride SendInput, which MSIX/WebView2 apps
# silently discard (BUG-061), and UIA SetValue('') is ignored by React-controlled
# inputs like WhatsApp's composer. WM_CHAR is the one mechanism measured to reach
# them, so this deletes character by character with WM_CHAR backspace and then reads
# the box to confirm it is actually empty.
#
# Used to clear a stale draft before typing, and to put a box back as it was found
# after a probe. Returns honestly if the box will not empty rather than assuming it did.
function Handle-ClearFocusedBox($TargetPid, $Count) {
    try {
        $hwnd = [NativeInput]::GetForegroundWindow()
        if ($TargetPid) {
            $fgP = 0
            [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgP)
            # Same-APP, not same-pid: focusing a WebView2 app's text box makes its
            # renderer child the foreground window (BUG-070).
            if (-not (Test-SameApp $fgP $TargetPid)) {
                return ('The foreground window belongs to PID ' + $fgP + ', which is not part of PID ' + $TargetPid + "'s application.")
            }
        }

        $before = Read-FocusedElementText
        if ($null -eq $before) { return 'Nothing readable holds the caret, so there is no box to clear.' }

        $beforeText = [string]$before.text
        if (-not $beforeText.Trim()) {
            return @{ cleared = $true; wasEmpty = $true; removed = 0 }
        }

        # A generous bound: the caret may sit mid-text, so delete forwards as well.
        # Explicit count wins when the caller knows the length.
        $n = 0
        if ($Count) { $n = [int]$Count } else { $n = $beforeText.Length + 4 }
        if ($n -gt 4000) { $n = 4000 }

        $fgP2 = 0
        $fgThread = [NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgP2)
        $ourThread = [NativeInput]::GetCurrentThreadId()
        $attached = [NativeInput]::AttachThreadInput($ourThread, $fgThread, $true)
        $target = [IntPtr]::Zero
        try { if ($attached) { $target = [NativeInput]::GetFocus() } }
        finally { if ($attached) { [void][NativeInput]::AttachThreadInput($ourThread, $fgThread, $false) } }
        if ($target -eq [IntPtr]::Zero) { $target = $hwnd }

        # WM_KEYDOWN/WM_KEYUP first: React editors handle Backspace and Delete as KEY
        # events, and WM_CHAR 0x08 is silently ignored by them (measured against
        # WhatsApp - the text was completely untouched). WM_CHAR is kept as a fallback
        # for plain Win32 edit controls, which do honour it.
        $via = $null
        for ($i = 0; $i -lt $n; $i++) {
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYDOWN, [IntPtr][NativeInput]::VK_BACK, [IntPtr]0)
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYUP, [IntPtr][NativeInput]::VK_BACK, [IntPtr]0)
            Start-Sleep -Milliseconds 2
        }
        for ($i = 0; $i -lt 8; $i++) {
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYDOWN, [IntPtr][NativeInput]::VK_DELETE, [IntPtr]0)
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYUP, [IntPtr][NativeInput]::VK_DELETE, [IntPtr]0)
            Start-Sleep -Milliseconds 2
        }
        Start-Sleep -Milliseconds 300
        $after = Read-FocusedElementText
        if ($null -ne $after -and -not ([string]$after.text).Trim()) { $via = 'wm-keydown-backspace' }

        if (-not $via) {
            for ($i = 0; $i -lt $n; $i++) {
                [void][NativeInput]::PostMessage($target, [NativeInput]::WM_CHAR, [IntPtr]8, [IntPtr]0)
                Start-Sleep -Milliseconds 2
            }
            Start-Sleep -Milliseconds 250
            $after = Read-FocusedElementText
            if ($null -ne $after -and -not ([string]$after.text).Trim()) { $via = 'wm-char-backspace' }
        }

        $afterText = if ($null -eq $after) { $null } else { [string]$after.text }
        if ($null -eq $afterText) {
            return 'The box cannot be read after clearing, so it cannot be confirmed empty.'
        }
        if (-not $via) {
            $left = $afterText
            if ($left.Length -gt 120) { $left = $left.Substring(0, 120) }
            return ('Tried ' + $n + ' backspaces as key events and as characters, and the box still contains "' +
                $left.Trim() + '", so it was NOT cleared.')
        }
        return @{ cleared = $true; wasEmpty = $false; removed = $beforeText.Length; via = $via }
    } catch {
        return ('Could not clear the box: ' + $_.Exception.Message)
    }
}

# WAVE 9 (BUG-067) - a send that can be PROVEN, because Enter cannot.
#
# 2026-08-01: whatsapp_send reported sent:true and the message was still sitting in
# the composer. Enter rides SendInput, which this MSIX app silently discards
# (BUG-061), so `send_key enter` was "accepted" and nothing was submitted - the
# exact shape of lie this whole plan exists to remove, one layer further out.
#
# from-pc.js's keyPressed() already predicted both the problem and the fix in a
# comment: "read the compose box back and treat 'it is now empty' as evidence the
# message went. That is a real oracle." That is what this does.
#
# Mechanisms, in order of provability, each verified by the same oracle:
#   1. Invoke the app's own Send button through UIA (measured present in WhatsApp as
#      Button name='Send', invokable) - no input stack involved at all.
#   2. WM_CHAR carriage return to the focused control (WM_CHAR is the mechanism that
#      succeeded for TYPING into this app, so it is the best keystroke bet).
#   3. SendInput Enter - the old path, kept last because it is the one measured to
#      fail here.
#
# The oracle is the composer emptying. A composer that was empty to begin with is
# reported as "nothing to send" rather than as a success.
function Handle-SubmitMessage($TargetPid) {
    try {
        $hwnd = [NativeInput]::GetForegroundWindow()
        if ($TargetPid) {
            $fgP = 0
            [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgP)
            # Same-APP, not same-pid (BUG-070). Submitting in a DIFFERENT application
            # is still refused - that is the property protecting the operator here.
            if (-not (Test-SameApp $fgP $TargetPid)) {
                return ('Refusing to submit: the foreground window belongs to PID ' + $fgP +
                    ', which is not part of PID ' + $TargetPid + "'s application.")
            }
        }

        $surface = Resolve-EditableSurface $hwnd
        if (-not $surface) { return 'No message box found in the foreground window, so there is nothing to submit.' }

        $box = $surface.candidates | Sort-Object -Property bottom -Descending | Select-Object -First 1
        $readBox = {
            try {
                $vp = $box.element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern]
                if ($vp) { return [string]$vp.Current.Value }
            } catch { }
            try {
                $tp = $box.element.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern) -as [System.Windows.Automation.TextPattern]
                if ($tp) { return [string]$tp.DocumentRange.GetText(-1) }
            } catch { }
            return $null
        }

        $before = & $readBox
        if ($null -eq $before) {
            return 'The message box cannot be read, so a send could not be verified either way. Nothing was submitted.'
        }
        if (-not ([string]$before).Trim()) {
            return 'The message box is empty - there is nothing to send.'
        }

        $tried = @()
        $mechanism = $null

        # 1. The app's own Send button.
        $tried += 'uia-invoke-send'
        try {
            $btns = $surface.root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [System.Windows.Automation.ControlType]::Button)))
            foreach ($b in $btns) {
                try {
                    if ([string]$b.Current.Name -notmatch '^\s*send\s*$') { continue }
                    $ip = $b.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern]
                    if ($ip) { $ip.Invoke(); Start-Sleep -Milliseconds 600; break }
                } catch { }
            }
        } catch { }
        $after = & $readBox
        if ($null -ne $after -and -not ([string]$after).Trim()) { $mechanism = 'uia-invoke-send' }

        # 2. WM_CHAR carriage return - the mechanism that works for typing here.
        if (-not $mechanism) {
            $tried += 'wm-char-return'
            try {
                $fgP2 = 0
                $fgThread = [NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgP2)
                $ourThread = [NativeInput]::GetCurrentThreadId()
                $attached = [NativeInput]::AttachThreadInput($ourThread, $fgThread, $true)
                $target = [IntPtr]::Zero
                try { if ($attached) { $target = [NativeInput]::GetFocus() } }
                finally { if ($attached) { [void][NativeInput]::AttachThreadInput($ourThread, $fgThread, $false) } }
                if ($target -eq [IntPtr]::Zero) { $target = $hwnd }
                [void][NativeInput]::PostMessage($target, [NativeInput]::WM_CHAR, [IntPtr]13, [IntPtr]0)
                Start-Sleep -Milliseconds 600
            } catch { }
            $after = & $readBox
            if ($null -ne $after -and -not ([string]$after).Trim()) { $mechanism = 'wm-char-return' }
        }

        # 3. SendInput Enter, last because it is measured to fail for this app class.
        if (-not $mechanism) {
            $tried += 'sendinput-enter'
            try { Send-VkKey 0x0D; Start-Sleep -Milliseconds 600 } catch { }
            $after = & $readBox
            if ($null -ne $after -and -not ([string]$after).Trim()) { $mechanism = 'sendinput-enter' }
        }

        if (-not $mechanism) {
            $stillThere = [string]$after
            if ($stillThere.Length -gt 200) { $stillThere = $stillThere.Substring(0, 200) }
            return ('Tried ' + ($tried -join ', ') + ' and the message is STILL in the box ("' +
                $stillThere.Trim() + '"), so it was NOT sent.')
        }

        $sentText = [string]$before
        if ($sentText.Length -gt 400) { $sentText = $sentText.Substring(0, 400) }
        return @{
            submitted = $true
            mechanism = $mechanism
            mechanismsTried = $tried
            # The oracle, stated: this text was in the box and the box is now empty.
            clearedText = $sentText.Trim()
        }
    } catch {
        return ('Could not submit the message: ' + $_.Exception.Message)
    }
}

# WAVE 9 (BUG-062) - "open notepad" must mean a BLANK document, every time.
#
# Win11 Notepad is a single-instance, TAB-BASED app with session restore. On
# 2026-07-31 the operator asked for a fresh Notepad and got their own .env file
# reopened in a restored tab; the launch had reported freshDocument:true because
# it fired ctrl+n and only checked that send_key returned ok. Measured tonight:
# ctrl+n does NOT open a tab, because it rides SendInput, which this app silently
# discards (see BUG-061). The claim was unfalsifiable and false.
#
# So the new tab is opened the way UIA can prove: invoke the Add-New-Tab button
# (AutomationId 'AddButton', read off the live app rather than guessed - its Name
# is localised, its AutomationId is not) and require the TAB COUNT to rise and the
# active document to be EMPTY. Keystrokes are only a fallback, and they have to
# pass the same check.
function Handle-NewDocument($TargetPid) {
    if (-not $TargetPid) { return 'PID is required.' }
    try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, [int]$TargetPid)
        $win = $root.FindFirst([System.Windows.Automation.TreeScope]::Children, $cond)
        if (-not $win) { return ('No window found for PID ' + $TargetPid + '.') }

        $tabCond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
            [System.Windows.Automation.ControlType]::TabItem)
        $countTabs = { @($win.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)).Count }

        # The active document is the one holding the caret; fall back to the first
        # Document element when nothing is focused yet.
        $activeText = {
            $r = Read-FocusedElementText
            if ($null -ne $r) { return [string]$r.text }
            $d = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
                    [System.Windows.Automation.ControlType]::Document)))
            if (-not $d) { return $null }
            try {
                $tp = $d.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern) -as [System.Windows.Automation.TextPattern]
                if ($tp) { return [string]$tp.DocumentRange.GetText(-1) }
            } catch { }
            return $null
        }

        $tabsBefore = & $countTabs
        $textBefore = & $activeText

        # Already blank: opening another empty tab would just litter the app.
        if ($null -ne $textBefore -and -not $textBefore.Trim()) {
            return @{ fresh = $true; created = $false; via = 'already-blank'; tabs = $tabsBefore }
        }

        $via = $null
        $add = $win.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
            (New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'AddButton')))
        if ($add) {
            try {
                $ip = $add.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern]
                if ($ip) { $ip.Invoke(); $via = 'uia-invoke-addbutton'; Start-Sleep -Milliseconds 500 }
            } catch { }
        }

        $tabsAfter = & $countTabs
        $textAfter = & $activeText

        # Fallback: ctrl+n. Held to the SAME oracle - a keystroke that reports
        # "sent" proves nothing about whether a tab appeared.
        if (($tabsAfter -le $tabsBefore) -or ($null -eq $textAfter) -or $textAfter.Trim()) {
            try {
                Send-VkCombo @(0x11) 0x4E    # ctrl+n
                Start-Sleep -Milliseconds 600
                $via = if ($via) { $via + '+ctrl-n' } else { 'ctrl-n' }
            } catch { }
            $tabsAfter = & $countTabs
            $textAfter = & $activeText
        }

        if ($null -eq $textAfter) {
            return ('Asked PID ' + $TargetPid + ' for a new document but its text cannot be read, so a blank document cannot be confirmed.')
        }
        if ($textAfter.Trim()) {
            return ('Asked PID ' + $TargetPid + ' for a new document but the active document still contains text, so it is NOT a fresh one (tried ' + [string]$via + ').')
        }

        return @{
            fresh = $true
            created = $true
            via = $via
            tabsBefore = $tabsBefore
            tabsAfter = $tabsAfter
        }
    } catch {
        return ('Could not open a new document: ' + $_.Exception.Message)
    }
}

# WAVE 2 - which window has the keyboard RIGHT NOW. The foreground-pid oracle.
# Needed because "is Enter about to send a Slack message" cannot be answered from
# anything remembered: focus moves without telling us (the operator alt-tabs, a
# confirm dialog closes), and on 2026-07-31 two Enters went into a real Slack DM
# before any text had verifiably reached it.
function Handle-GetForegroundWindow() {
    try {
        $hwnd = [NativeInput]::GetForegroundWindow()
        if ($hwnd -eq [IntPtr]::Zero) { return 'No foreground window.' }
        $fgPid = 0
        [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$fgPid)
        $sb = New-Object System.Text.StringBuilder 512
        [void][NativeInput]::GetWindowText($hwnd, $sb, 512)
        $procName = $null
        try { $procName = (Get-Process -Id $fgPid -ErrorAction Stop).ProcessName } catch { }
        return @{
            pid = [int]$fgPid
            title = $sb.ToString()
            process = $procName
        }
    } catch {
        return ('Could not read the foreground window: ' + $_.Exception.Message)
    }
}

# WAVE 2 STEP A - the mechanism experiment, not a guess.
#
# On 2026-07-31 11:28:09, against a foreground window confirmed as "Untitled -
# Notepad", SendInput reported a full 23-character injection and the screenshot 28
# seconds later showed an empty document. The plausible explanation is a Win11
# Notepad UIPI/injection quirk, but this codebase has had plausible theories be
# wrong at least three times, so the mechanism is MEASURED instead.
#
# Tries each route against the currently focused control and READS THE TEXT BACK
# after each, reporting which ones actually landed. Every attempt is preceded by a
# select-all + delete so the routes cannot contaminate one another, and the whole
# thing is a diagnostic: it types junk into whatever is focused and is never on a
# voice path.
#
# Deliberate deviation from the plan: "UIA TextPattern insertion" is not a
# mechanism. TextPattern is read-only in UI Automation - no insertion API exists.
# Route 2 is instead UIA SetFocus followed by SendInput, which is a genuinely
# different route (it fixes focus through UIA rather than trusting the OS
# foreground) and is the one most likely to explain the Notepad case.
function Handle-DiagnoseType($text, $TargetPid) {
    if (-not $text) { $text = 'MYTHOS diagnostic ' + [DateTime]::UtcNow.ToString('HHmmss') }
    $text = [string]$text

    $fgHwnd = [NativeInput]::GetForegroundWindow()
    $fgPid = 0
    [void][NativeInput]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid)
    $sb = New-Object System.Text.StringBuilder 512
    [void][NativeInput]::GetWindowText($fgHwnd, $sb, 512)

    $probe = Read-FocusedElementText
    $attempts = @()

    # Clear the field between mechanisms. This MUST NOT use keystrokes: ctrl+a +
    # delete ride SendInput, the very mechanism under test, so when SendInput is
    # blocked the clear silently does nothing and every later route reports
    # landed:$true on the FIRST route's leftover text. Measured 2026-07-31 against
    # Win11 Notepad: routes 2-4 all claimed success over text that UIA SetValue
    # (route 1) had put there. An instrument that rides the mechanism it measures
    # cannot falsify it - the screen_look/Wave 4 mistake in a different costume.
    #
    # UIA SetValue is independent of the input stack, so it clears honestly. It
    # returns whether the field was actually emptied, and each attempt records
    # that, so a route riding a dirty field is visible instead of invisible.
    $clear = {
        try {
            $el = [System.Windows.Automation.AutomationElement]::FocusedElement
            if ($el) {
                $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern]
                if ($vp -and -not $vp.Current.IsReadOnly) { $vp.SetValue('') }
            }
            Start-Sleep -Milliseconds 80
            $chk = Read-FocusedElementText
            if ($null -eq $chk) { return $null }          # unknown
            return [bool](-not [string]$chk.text)          # $true when genuinely empty
        } catch { return $null }
    }

    $record = {
        param($Name, $Detail, $FieldWasEmpty)
        Start-Sleep -Milliseconds 150
        $after = Read-FocusedElementText
        $landed = $false
        $seen = $null
        if ($after) {
            $landed = Test-TextLanded $after.text $text
            $seen = [string]$after.text
            if ($seen.Length -gt 200) { $seen = $seen.Substring(0, 200) }
        }
        # A "landed" over a field that was never emptied proves nothing: the text
        # may be a previous route's. Downgrade it and say so.
        $trustworthy = ($FieldWasEmpty -eq $true)
        if ($landed -and -not $trustworthy) {
            $landed = $false
            $Detail = [string]$Detail + ' - INCONCLUSIVE: the field could not be cleared first, so matching text may be left over from an earlier route'
        }
        return @{
            mechanism = $Name
            landed = $landed
            readable = [bool]($null -ne $after)
            via = if ($after) { $after.via } else { $null }
            observed = $seen
            fieldClearedFirst = $FieldWasEmpty
            detail = $Detail
        }
    }

    # --- 1: UIA ValuePattern.SetValue - no keystrokes at all -----------------
    $wasEmpty = & $clear
    $d1 = 'not attempted'
    try {
        $el = [System.Windows.Automation.AutomationElement]::FocusedElement
        $vp = $null
        if ($el) { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern) -as [System.Windows.Automation.ValuePattern] }
        if ($vp) {
            if ($vp.Current.IsReadOnly) { $d1 = 'ValuePattern present but read-only' }
            else { $vp.SetValue($text); $d1 = 'SetValue called' }
        } else { $d1 = 'no ValuePattern on the focused element' }
    } catch { $d1 = 'threw: ' + $_.Exception.Message }
    $attempts += (& $record 'uia-valuepattern-setvalue' $d1 $wasEmpty)

    # --- 2: UIA SetFocus, then SendInput ------------------------------------
    $wasEmpty = & $clear
    $d2 = 'not attempted'
    try {
        $el2 = [System.Windows.Automation.AutomationElement]::FocusedElement
        if ($el2) { $el2.SetFocus(); Start-Sleep -Milliseconds 80; $d2 = 'SetFocus + SendInput' }
        else { $d2 = 'no focused element; SendInput only' }
        $script:LastVkSent = $null
        Send-UnicodeText $text
        $d2 += ' (events=' + [string]$script:LastVkSent + ')'
    } catch { $d2 = 'threw: ' + $_.Exception.Message }
    $attempts += (& $record 'uia-setfocus-then-sendinput' $d2 $wasEmpty)

    # --- 3: SendInput unicode - the current production path ------------------
    $wasEmpty = & $clear
    $d3 = 'not attempted'
    try {
        $script:LastVkSent = $null
        Send-UnicodeText $text
        $d3 = 'events=' + [string]$script:LastVkSent
    } catch { $d3 = 'threw: ' + $_.Exception.Message }
    $attempts += (& $record 'sendinput-unicode' $d3 $wasEmpty)

    # --- 4: WM_CHAR posted to the focused CONTROL ---------------------------
    # GetFocus is thread-local, so the foreground thread's input queue has to be
    # attached to ours first, otherwise it reports our own (windowless) focus.
    $wasEmpty = & $clear
    $d4 = 'not attempted'
    try {
        $fgThread = [NativeInput]::GetWindowThreadProcessId($fgHwnd, [ref]$fgPid)
        $ourThread = [NativeInput]::GetCurrentThreadId()
        $attached = [NativeInput]::AttachThreadInput($ourThread, $fgThread, $true)
        $target = [IntPtr]::Zero
        try {
            if ($attached) { $target = [NativeInput]::GetFocus() }
        } finally {
            if ($attached) { [void][NativeInput]::AttachThreadInput($ourThread, $fgThread, $false) }
        }
        if ($target -eq [IntPtr]::Zero) { $target = $fgHwnd; $d4 = 'no focused child; posted to the top-level window' }
        else { $d4 = 'posted to the focused child control' }
        foreach ($ch in $text.ToCharArray()) {
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_CHAR, [IntPtr][int][char]$ch, [IntPtr]0)
        }
    } catch { $d4 = 'threw: ' + $_.Exception.Message }
    $attempts += (& $record 'wm-char-post' $d4 $wasEmpty)

    # Leave the field as we found it. $clear now RETURNS a verdict, so discard it
    # explicitly - an unassigned call would emit into this function's output and
    # turn the returned hashtable into an array.
    $null = & $clear

    $worked = @($attempts | Where-Object { $_.landed } | ForEach-Object { $_.mechanism })
    return @{
        text = $text
        foregroundPid = [int]$fgPid
        foregroundTitle = $sb.ToString()
        readableVia = if ($probe) { $probe.via } else { $null }
        readable = [bool]($null -ne $probe)
        attempts = $attempts
        worked = $worked
        # The honest headline: with no readable pattern this run proves nothing
        # about any mechanism, because the oracle itself was unavailable.
        conclusive = [bool]($null -ne $probe)
    }
}

# VK codes for send_key - real virtual keystrokes for keys that Chromium/Electron
# apps (Spotify, etc.) don't reliably accept as Unicode WM_CHAR events.
$VK_CODES = @{
    enter  = 0x0D
    tab    = 0x09
    escape = 0x1B
    space  = 0x20
    up     = 0x26
    down   = 0x28
    left   = 0x25
    right  = 0x27
    # Letters, so modifier combos like ctrl+n (new document) and ctrl+a (select
    # all) are expressible. Bare letters are intentionally NOT useful on their own
    # -- plain text goes through ui_type/SendInput Unicode, not virtual keys.
    a = 0x41; b = 0x42; c = 0x43; d = 0x44; e = 0x45; f = 0x46; g = 0x47
    h = 0x48; i = 0x49; j = 0x4A; k = 0x4B; l = 0x4C; m = 0x4D; n = 0x4E
    o = 0x4F; p = 0x50; q = 0x51; r = 0x52; s = 0x53; t = 0x54; u = 0x55
    v = 0x56; w = 0x57; x = 0x58; y = 0x59; z = 0x5A
    delete = 0x2E
    home   = 0x24
    end    = 0x23
    # BUG-398 E4: voice had NO working way to scroll a page. scroll_at is
    # withheld from the voice allowlist by design (the 2026-08-09 Spotify
    # wandering incident), browser_scroll needs a live CDP browser, and send_key
    # answered `Invalid key: "pagedown"`. PageUp/PageDown are contiguous with
    # End and Home above (0x21..0x24), which is why they belong here rather than
    # anywhere else in this table.
    pageup   = 0x21
    pagedown = 0x22
    # BUG-077: function keys - needed to express alt+f4 ("close Spotify"). VK_F1
    # is 0x70 and they're contiguous through VK_F12 (0x7B).
    f1 = 0x70; f2 = 0x71; f3 = 0x72; f4 = 0x73; f5 = 0x74; f6 = 0x75
    f7 = 0x76; f8 = 0x77; f9 = 0x78; f10 = 0x79; f11 = 0x7A; f12 = 0x7B
}

$VK_MODIFIERS = @{
    ctrl    = 0x11
    control = 0x11
    shift   = 0x10
    alt     = 0x12
    win     = 0x5B
}

# Send a modifier combo ("ctrl+n", "ctrl+shift+t"): modifiers down in order, the
# base key down/up, then modifiers up in reverse. Without this, send_key could
# only press one virtual key at a time, so Ctrl+N -- the only reliable way to get
# a blank Notepad document on Windows 11, which restores previous tabs on launch
# -- was not expressible at all.
function Send-VkCombo($modifierVks, $vk) {
    $script:LastVkSent = 0
    $total = 0
    foreach ($m in $modifierVks) {
        Send-VkKeyDown $m
        $total += $script:LastVkSent
    }
    Send-VkKey $vk
    $total += $script:LastVkSent
    $reversed = @($modifierVks)
    [array]::Reverse($reversed)
    foreach ($m in $reversed) {
        Send-VkKeyUp $m
        $total += $script:LastVkSent
    }
    $script:LastVkSent = $total
}

# Single key-down / key-up events. SizeOf is taken from the INSTANCE, matching
# Send-VkKey above -- the [Type] overload is unreliable for a nested type name on
# PowerShell 5.1.
function Send-VkKeyDown($vk) {
    if (-not (Test-InputLandingAllowed 'keys')) { $script:LastVkSent = 0; return }
    $inputs = @([NativeInput]::MakeKey([uint16]$vk, 0, 0))
    $script:LastVkSent = [NativeInput]::SendInput(1, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
}

function Send-VkKeyUp($vk) {
    if (-not (Test-InputLandingAllowed 'keys')) { $script:LastVkSent = 0; return }
    $inputs = @([NativeInput]::MakeKey([uint16]$vk, 0, [NativeInput]::KEYEVENTF_KEYUP))
    $script:LastVkSent = [NativeInput]::SendInput(1, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
}

# Keys whose successful press MUST change the focused control's text, and are
# therefore the only ones the read-back oracle can grade. Enter either submits
# (composer empties) or inserts a newline; space/delete/letters edit in place.
#
# Everything else - tab, escape, home, end, the arrows, f1-f12 - moves the caret,
# changes selection, or talks to the app, all WITHOUT touching the text. For those,
# "the text did not change" is the expected outcome of a SUCCESSFUL press, so it is
# not evidence of anything and must never trigger an escalation.
#
# Backspace is deliberately absent: it has no entry in $VK_CODES, and clearing a box
# already has its own verified path (Clear-MessageBox, WM_KEYDOWN/WM_CHAR + read-back).
$KEYS_WITH_TEXT_ORACLE = @('enter', 'space', 'delete')

function Handle-SendKey($key, $TargetPid) {
    if (-not $key) { return 'Key name is required.' }
    $raw = ([string]$key).ToLower().Trim()

    # CARET-OWNER GUARD (2026-08-02). Handle-UiType's guard checks the FOREGROUND
    # window's pid, which is why the Brave incident sailed through it: foreground was
    # the target, the caret was not. A keystroke follows the caret, so the caret is
    # what has to be checked. Same-APP rather than same-pid, for the WebView2 reason
    # documented at Handle-UiType (a shell pid and its renderer child both mean
    # "this app").
    if ($TargetPid) {
        $caretPid = Get-CaretOwnerPid
        if ($caretPid -and -not (Test-SameApp $caretPid $TargetPid)) {
            # RUNG 0 - CARET RE-ACQUISITION (Wave 3, 2026-08-13). Before aborting,
            # try to put the caret back where it belongs, the same way Handle-UiType's
            # WAVE 9 fix does for typing (Focus-EditableDescendant: UIA SetFocus on the
            # target window's largest editable descendant, falling back to a click at
            # its center). Reuses that exact helper rather than a second detector -
            # the caret drifting to another app (a confirm-dialog round trip, a stray
            # click) is the same failure mode typing already recovers from; send_key
            # never got the same recovery and just gave up.
            try {
                $tProc = Get-Process -Id $TargetPid -ErrorAction Stop
                if ($tProc.MainWindowHandle -ne [IntPtr]::Zero) {
                    [void](Focus-EditableDescendant $tProc.MainWindowHandle)
                    Start-Sleep -Milliseconds 100
                    $caretPid = Get-CaretOwnerPid
                }
            } catch { }
        }
        if ($caretPid -and -not (Test-SameApp $caretPid $TargetPid)) {
            $caretLabel = ''
            try { $caretLabel = ' (' + (Get-Process -Id $caretPid -ErrorAction Stop).ProcessName + ')' } catch { }
            return ("Key '$raw' aborted: the keyboard caret belongs to PID $caretPid" + $caretLabel +
                ", which is not part of target PID $TargetPid's application (tried re-focusing an " +
                'editable element in the target window first). The keystroke would have gone to the ' +
                'wrong window, so nothing was sent.')
        }
    }

    if ($raw.Contains('+')) {
        $parts = @($raw.Split('+') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        if ($parts.Count -lt 2) { return "Unknown key: $key." }
        $baseName = $parts[$parts.Count - 1]
        $modNames = @($parts[0..($parts.Count - 2)])
        $vk = $VK_CODES[$baseName]
        if (-not $vk) { return @("Unknown key: $baseName. Valid: $($VK_CODES.Keys -join ', ')") }
        $modVks = @()
        foreach ($m in $modNames) {
            $mv = $VK_MODIFIERS[$m]
            if (-not $mv) { return @("Unknown modifier: $m. Valid: $($VK_MODIFIERS.Keys -join ', ')") }
            $modVks += $mv
        }
        # Wave 3-fix (live-verified 2026-08-13): the pre-send title is captured
        # ONLY for ctrl+s (gated below), needed to tell a real MSIX blackhole
        # apart from a real save - see the comment at $msixBlackhole below.
        $fgTitleBefore = $null
        if ($raw -eq 'ctrl+s') {
            $fgHwndBefore = [NativeInput]::GetForegroundWindow()
            $sbBefore = New-Object System.Text.StringBuilder 512
            [void][NativeInput]::GetWindowText($fgHwndBefore, $sbBefore, 512)
            $fgTitleBefore = $sbBefore.ToString()
        }
        $script:LastVkSent = $null
        Send-VkCombo $modVks $vk
        $comboSentZero = ($null -ne $script:LastVkSent -and $script:LastVkSent -lt 1)

        # Wave 3 (2026-08-13) - ctrl+s is the ONE explicit exception to "combos get
        # no escalation ladder" (comment below, unchanged for every other combo).
        # A save is common enough, and unambiguous enough (there is exactly one
        # verifiable equivalent action, not N possible base-key mismatches like
        # "ctrl+n"), to be worth the exception. Checked here, gated on the raw
        # string, not generalized to the branch above.
        if ($raw -eq 'ctrl+s') {
            Start-Sleep -Milliseconds 300
            $fgHwnd2 = [NativeInput]::GetForegroundWindow()
            $sb2 = New-Object System.Text.StringBuilder 512
            [void][NativeInput]::GetWindowText($fgHwnd2, $sb2, 512)
            $fgTitle2 = $sb2.ToString()
            # A Save-As dialog appearing is neither success nor failure of the save
            # itself - it's the app asking a question this call cannot answer.
            # Reported as its own distinct outcome; dismissing it is the caller's
            # next verifiable step (e.g. send_key('enter') or send_key('escape')).
            $saveAsOpened = ($fgTitle2 -match 'Save As')

            # LIVE-VERIFIED FIX (2026-08-13): $comboSentZero is driven purely by
            # SendInput()'s OS-level return value - the number of INPUT structs
            # the OS accepted into the input stream. On Win11's MSIX Notepad that
            # is (almost) never zero: the OS always accepts the events, then the
            # MSIX app's message loop silently discards them - the exact
            # blackhole adapters/CLAUDE.md documents ("silently discard SendInput
            # while reporting the injected event as successful"). Verified live:
            # comboSentZero was false, "sent:true" was returned, no Save-As
            # dialog ever opened, and the title never lost its "*" unsaved
            # marker - the save never happened, but the ONLY escalation gate
            # that existed (comboSentZero) never fires for this exact case,
            # making the whole fallback below dead code on the app it names in
            # its own header. A title that still starts with "*" (Notepad's own
            # unsaved-changes marker) and did not change at all is the same
            # class of proof-of-absence every other route in this file already
            # requires before falling through - not a guess, a re-check of the
            # oracle the file already trusts elsewhere.
            $msixBlackhole = (-not $saveAsOpened) -and $fgTitleBefore -and
                $fgTitleBefore.StartsWith('*') -and ($fgTitle2 -eq $fgTitleBefore)

            if (-not $comboSentZero -and -not $msixBlackhole) {
                $result = @{ key = $raw; sent = $true; combo = $true; mechanism = 'sendinput-vk' }
                if ($saveAsOpened) { $result.result = 'save-as-dialog-opened' }
                return $result
            }

            # SendInput delivered nothing (the MSIX blackhole every other route in
            # this file works around), OR it reported delivery but the title proves
            # the app never acted on it (the same blackhole, self-reported as a
            # false success instead of comboSentZero) - try the app's own Save UI
            # element via UIA, which does not travel through the input stack
            # SendInput uses.
            $saveEl = $null
            try {
                $root2 = [System.Windows.Automation.AutomationElement]::FromHandle($fgHwnd2)
                $saveEl = Find-InvokableSaveDescendant $root2
            } catch { }
            $blackholeReason = if ($comboSentZero) { 'SendInput injected 0 events' } else { "SendInput reported success but the window title ($fgTitle2) never changed" }
            $viaFileMenu = $false
            if (-not $saveEl -and $root2) {
                # BUG-219 follow-up - the direct scan above only finds a
                # 'Save'/'Save As' element already on screen; Notepad's is
                # inside the 'File' menu's flyout, never resting-state
                # visible. Narrow, named-menu-only escalation - see
                # Find-SaveViaFileMenu's own header for why.
                try { $saveEl = Find-SaveViaFileMenu $root2 $TargetPid } catch { $script:LastFileMenuDebug = @('outer-err:' + $_.Exception.Message) }
                if ($saveEl) { $viaFileMenu = $true }
            }
            if (-not $saveEl) {
                # 2026-08-14 - the message names the WAY OUT, not just the wall.
                # BUG-219's root cause is proven and narrow (on this WinUI3
                # MenuBarItem, Invoke()/Expand() are a silent no-op specifically
                # when PowerShell is spawned by pc-child; identical from a
                # standalone powershell.exe; -NonInteractive/windowsHide/UIPI all
                # ruled out), so this rung cannot be won and no further UIA rung
                # will win it either - see adapters/CLAUDE.md.
                #
                # What made it expensive was not the failure, it was the dead end:
                # given only "no invokable Save element was found", the model spent
                # five minutes on ctrl+s and four File-menu clicks, then closed the
                # window and lost the operator's recipe. A file-write tool was
                # reachable the entire time. Same lesson as the anomaly-payload
                # rule: a failure the model can ACT on beats one it can only
                # report.
                #
                # The tools it names must themselves be voice-reachable: this repo's
                # own standing lesson (BUG-099) is that a hint pointing at an
                # unreachable tool is a dead end WITH a hint. write_file was promoted
                # to live-tools.js's DEFAULT_ALLOWLIST in the same change for exactly
                # that reason; write_note is deliberately NOT named here, because it
                # is not on the voice surface.
                $dbg = if ($script:LastFileMenuDebug) { ' [debug: ' + ($script:LastFileMenuDebug -join ', ') + ']' } else { '' }
                return ("Send key 'ctrl+s' failed: $blackholeReason, and no invokable " +
                    "'Save'/'Save As' element was found in the foreground window ($fgTitle2) or its File menu to use instead. " +
                    "This app's save command cannot be driven from here at all - it is a known, narrow limitation of " +
                    "some packaged Windows apps, not a transient failure. Do NOT retry ctrl+s, the File menu, or more " +
                    "clicking: none of them will work. Save the content by writing it to a file directly instead - use " +
                    "write_file when a specific path or filename matters, or note_take for a plain titled note - and tell " +
                    "the operator where you put it.$dbg")
            }
            try { $saveEl.invoke.Invoke() } catch {
                return "Send key 'ctrl+s' failed: $blackholeReason, and invoking the UIA '$($saveEl.name)' element threw: $($_.Exception.Message)"
            }
            Start-Sleep -Milliseconds 300
            $fgHwnd3 = [NativeInput]::GetForegroundWindow()
            $sb3 = New-Object System.Text.StringBuilder 512
            [void][NativeInput]::GetWindowText($fgHwnd3, $sb3, 512)
            $fgTitle3 = $sb3.ToString()
            $saveAsOpenedNow = ($fgTitle3 -match 'Save As')
            $mechanism = if ($viaFileMenu) { 'uia-invoke-save-via-file-menu' } else { 'uia-invoke-save' }
            # Same oracle discipline as the SendInput leg above: invoking the
            # element is not itself proof anything happened. A Save-As dialog
            # opening IS proof (its own distinct outcome, unchanged). Absent
            # that, the title must have actually changed - still '*'-prefixed
            # and byte-identical to before is exactly the "reported success,
            # nothing happened" shape this whole fix exists to stop reporting.
            if ($saveAsOpenedNow) {
                return @{ key = $raw; sent = $true; combo = $true; mechanism = $mechanism; result = 'save-as-dialog-opened' }
            }
            if ($fgTitleBefore -and $fgTitleBefore.StartsWith('*') -and ($fgTitle3 -eq $fgTitleBefore)) {
                # Same dead end as the rung above, reached one step later: the
                # element existed and Invoke() returned, and still nothing happened.
                # It gets the same way out, for the same reason.
                return ("Send key 'ctrl+s' failed: invoked the '$($saveEl.name)' element via " +
                    "$mechanism, but the window title ($fgTitle3) still shows unsaved changes and no " +
                    'Save-As dialog opened - nothing verifiably happened. Do not retry this path; save the ' +
                    'content by writing it to a file directly instead (write_file for a specific path, or ' +
                    'note_take for a plain titled note) and tell the operator where you put it.')
            }
            return @{ key = $raw; sent = $true; combo = $true; mechanism = $mechanism }
        }

        if ($comboSentZero) {
            return "Send key '$key' failed: SendInput injected 0 events (input may be blocked by a higher-integrity foreground app)."
        }
        # Combos deliberately get NO escalation ladder. WM_KEYDOWN carries a single
        # virtual key and no modifier state, so posting the base key of "ctrl+n" would
        # deliver a bare 'n' - a wrong action dressed up as a recovered one. A combo
        # that SendInput cannot deliver is reported honestly instead.
        return @{ key = $raw; sent = $true; combo = $true; mechanism = 'sendinput-vk' }
    }

    $vk = $VK_CODES[$raw]
    if (-not $vk) {
        return @("Unknown key: $key. Valid: $($VK_CODES.Keys -join ', ')")
    }

    # MECHANISM LADDER (2026-08-02) - the send_key analogue of Handle-UiType's.
    #
    # MSIX-packaged apps (Win11 Notepad, WhatsApp Desktop) silently discard SendInput
    # while reporting the events as injected: UIPI blocks it and, per Microsoft's own
    # documentation, "neither GetLastError nor the return value will indicate the
    # failure". So the old zero-events check could never fire for them, and send_key
    # returned sent:$true while WhatsApp received nothing at all. That is why Enter had
    # to be pressed by hand on 2026-08-02, and it is the same blackhole ui_type already
    # escalates around ('sendinput-unicode' -> 'uia-setvalue' -> 'wm-char-post').
    #
    # ESCALATION IS GATED ON PROOF OF ABSENCE, exactly as in Handle-UiType. A key that
    # DID land and is then re-sent through route 2 fires the action twice - for Enter in
    # a chat app that means sending the message twice, which is worse than an honest
    # "I could not confirm this". So a route only runs when the oracle positively shows
    # the control unchanged, and when no oracle is available nothing escalates.
    $beforeRead = $null
    $hasOracle = $KEYS_WITH_TEXT_ORACLE -contains $raw
    if ($hasOracle) { $beforeRead = Read-FocusedElementText }

    $mechanism = 'sendinput-vk'
    $mechanismsTried = @('sendinput-vk')
    $script:LastVkSent = $null
    Send-VkKey $vk
    # Same BUG-042-class honest failure as Handle-MediaKey/Handle-UiType.
    if ($null -ne $script:LastVkSent -and $script:LastVkSent -lt 1) {
        return "Send key '$key' failed: SendInput injected 0 events (input may be blocked by a higher-integrity foreground app)."
    }

    $landed = $null   # $true / $false / $null = unknown
    if ($hasOracle -and $null -ne $beforeRead) {
        Start-Sleep -Milliseconds 150
        $after = Read-FocusedElementText
        if ($null -ne $after) { $landed = ([string]$after.text -ne [string]$beforeRead.text) }
    }

    if ($landed -eq $false) {
        # Route 2 - WM_KEYDOWN/WM_KEYUP posted straight at the focused child control.
        # This bypasses the input stack UIPI guards, and unlike WM_CHAR it carries a
        # real virtual key, so editors that treat Enter/Delete as key events (React
        # composers, Chromium) see what they expect. GetFocus is thread-local, so our
        # queue must be attached to the foreground thread's first or it reports our own
        # windowless focus and the message goes nowhere.
        $mechanismsTried += 'wm-key-post'
        try {
            $fgH = [NativeInput]::GetForegroundWindow()
            $fgP = 0
            $fgThread = [NativeInput]::GetWindowThreadProcessId($fgH, [ref]$fgP)
            $ourThread = [NativeInput]::GetCurrentThreadId()
            $attached = [NativeInput]::AttachThreadInput($ourThread, $fgThread, $true)
            $target = [IntPtr]::Zero
            try { if ($attached) { $target = [NativeInput]::GetFocus() } }
            finally { if ($attached) { [void][NativeInput]::AttachThreadInput($ourThread, $fgThread, $false) } }
            if ($target -eq [IntPtr]::Zero) { $target = $fgH }
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYDOWN, [IntPtr][int]$vk, [IntPtr]0)
            [void][NativeInput]::PostMessage($target, [NativeInput]::WM_KEYUP, [IntPtr][int]$vk, [IntPtr]0)
            Start-Sleep -Milliseconds 250
            $after = Read-FocusedElementText
            if ($null -ne $after -and [string]$after.text -ne [string]$beforeRead.text) {
                $mechanism = 'wm-key-post'
                $landed = $true
            }
        } catch { }
    }

    if ($landed -eq $false -and $raw -eq 'enter') {
        # Route 3 - ask the app to do the thing Enter means, through UIA. Only Enter has
        # a defensible UIA equivalent: invoke the default action of whatever holds the
        # caret. There is no UIA analogue of "press Delete", so the other oracle keys
        # stop at route 2 rather than invoking something arbitrary.
        $mechanismsTried += 'uia-invoke-focused'
        try {
            $fe = [System.Windows.Automation.AutomationElement]::FocusedElement
            $ip = $null
            if ($fe) { $ip = $fe.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern) -as [System.Windows.Automation.InvokePattern] }
            if ($ip) {
                $ip.Invoke()
                Start-Sleep -Milliseconds 300
                $after = Read-FocusedElementText
                if ($null -ne $after -and [string]$after.text -ne [string]$beforeRead.text) {
                    $mechanism = 'uia-invoke-focused'
                    $landed = $true
                }
            }
        } catch { }
    }

    if ($landed -eq $false -and $raw -eq 'enter') {
        # Route 4 - WM_CHAR posted with \r, same mechanism Handle-UiType's route 3
        # (wm-char-post) already uses for ordinary text, applied to Enter specifically.
        # Route 2 (wm-key-post) carries a real virtual key and is preferred when it
        # works; this exists for controls that only listen for the CHARACTER form of
        # Enter (some RichEdit/Chromium composers treat WM_KEYDOWN(VK_RETURN) and
        # WM_CHAR('\r') as distinct signals and only act on one of them). Gated on the
        # same proof-of-absence as every other route here, so a key that already
        # landed via route 2/3 never reaches this and cannot double-fire.
        $mechanismsTried += 'wm-char-post'
        try {
            $fgH3 = [NativeInput]::GetForegroundWindow()
            $fgP3 = 0
            $fgThread3 = [NativeInput]::GetWindowThreadProcessId($fgH3, [ref]$fgP3)
            $ourThread3 = [NativeInput]::GetCurrentThreadId()
            $attached3 = [NativeInput]::AttachThreadInput($ourThread3, $fgThread3, $true)
            $target3 = [IntPtr]::Zero
            try { if ($attached3) { $target3 = [NativeInput]::GetFocus() } }
            finally { if ($attached3) { [void][NativeInput]::AttachThreadInput($ourThread3, $fgThread3, $false) } }
            if ($target3 -eq [IntPtr]::Zero) { $target3 = $fgH3 }
            [void][NativeInput]::PostMessage($target3, [NativeInput]::WM_CHAR, [IntPtr][int][char]"`r", [IntPtr]0)
            Start-Sleep -Milliseconds 250
            $after = Read-FocusedElementText
            if ($null -ne $after -and [string]$after.text -ne [string]$beforeRead.text) {
                $mechanism = 'wm-char-post'
                $landed = $true
            }
        } catch { }
    }

    if ($landed -eq $false) {
        # Every route ran and the oracle still shows the control untouched. This is the
        # MSIX blackhole reported honestly instead of as sent:$true.
        return ("Send key '$raw' failed: tried " + ($mechanismsTried -join ', ') +
            ' and the focused control is unchanged, so the key did not reach the app.')
    }

    $result = @{ key = $raw; sent = $true; mechanism = $mechanism }
    if ($mechanismsTried.Count -gt 1) { $result.mechanismsTried = $mechanismsTried }
    # State the oracle's verdict rather than leaving the caller to infer it. A proven
    # failure already returned above, so the only two states left are PROVEN LANDED and
    # UNKNOWN - and they get different field names so no consumer can mistake the second
    # for the first, or for a failure.
    if ($landed -eq $true) {
        $result.keyLanded = $true
        $result.landedVia = 'focused-control-text-changed'
    } else {
        $result.keyLandedUnknown = $true
        $result.keyLandedReason = 'this key has no text-visible effect to read back (or the focused control exposes no readable text), so whether it reached the app cannot be confirmed'
    }
    $result.caretOwnerPid = Get-CaretOwnerPid
    return $result
}

function Handle-MediaStatus {
    try {
        # Try to use Windows SMTC API (Windows 10 1903+)
        # This requires PowerShell 5.1+ with Windows Runtime support
        # BUG-139: use the script-scope type resolved once at startup (see line ~70)
        # instead of re-resolving it on every call.
        $type = $script:SmtcManagerType
        if (-not $type) {
            # BUG-348: a BARE STRING, because this is a FAILURE. This file's
            # convention is hashtable = success, string = failure, and one hoisted
            # gate before Write-Response turns a string into ok:false. Returning a
            # hashtable here shipped the failure as ok:TRUE - so the route took its
            # success branch and the media widget, which reads neither 'available'
            # nor this 'error', drew a broken SMTC as an idle player. Being unable
            # to tell is not the same as knowing nothing is playing.
            return 'SMTC API not available (requires Windows 10 1903+ and PowerShell 5.1+)'
        }

        # Get the session manager
        $sessionManagerOp = $type::RequestAsync()
        $sessionManager = Await-WinRTOperation $sessionManagerOp $type
        if (-not $sessionManager) {
            # BUG-348: string, not hashtable - see the note above.
            return 'Failed to get the SMTC session manager'
        }

        # BUG-348: ONE shared selector, the same one Send-SmtcControl uses, so a
        # status poll and the next transport press cannot act on different apps.
        $allSessions = Get-SmtcSessions $sessionManager
        $currentSession = Get-PrimarySmtcSession $sessionManager
        if (-not $currentSession) {
            # NOT a failure. Nothing playing is a true and useful answer, and
            # turning it into ok:false would show the operator an error every time
            # they are simply not listening to anything.
            return @{ available = $true; playing = $false; source = 'none'; sessionCount = $allSessions.Length }
        }

        # Get playback info
        $playbackInfo = $currentSession.GetPlaybackInfo()
        $playbackStatus = $playbackInfo.PlaybackStatus

        # Map SMTC status to simple boolean
        $isPlaying = ($playbackStatus -eq 'Playing')

        # Get media properties (title, artist, album, thumbnail)
        $mediaPropsType = [Type]::GetType('Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
        $mediaPropsOp = $currentSession.TryGetMediaPropertiesAsync()
        $mediaProps = Await-WinRTOperation $mediaPropsOp $mediaPropsType

        $result = @{
            available = $true
            playing = $isPlaying
            # BUG-348: the greedy -replace that lived here turned every unpackaged
            # app into the string 'exe'.
            source = Get-SmtcSourceName $currentSession.SourceAppUserModelId
            # The raw id, so a wrong pick is identifiable rather than merely wrong,
            # and the count, so a pick made from several is visibly a choice.
            sourceId = [string]$currentSession.SourceAppUserModelId
            sessionCount = $allSessions.Length
            # WHICH rule chose this session. 'playing-override' means MYTHOS is
            # reporting a session Windows did not nominate - the one case where this
            # fix can be the thing that is wrong.
            selectedBy = [string]$script:LastSmtcSelectedBy
            playingCount = [int]$script:LastSmtcPlayingCount
        }

        if ($mediaProps) {
            if ($mediaProps.Title) { $result.title = $mediaProps.Title }
            if ($mediaProps.Artist) { $result.artist = $mediaProps.Artist }
            if ($mediaProps.AlbumTitle) { $result.album = $mediaProps.AlbumTitle }

            # Thumbnail (album art). RE-ENABLED 2026-07-17: the earlier "indefinite
            # hang" (BUG-038) turned out not to be a hang at all -- the response line
            # was silently corrupted in transit by the OEM console codepage best-fitting
            # curly quotes in the title down to raw ASCII '"', producing invalid JSON
            # that the Node parent dropped, so the command just timed out. Fixed at the
            # top of this file (UTF-8 console encoding) and in Write-Response (ASCII-safe
            # \uXXXX escaping). Design change on top of that: the art bytes go to a temp
            # FILE and only the path travels over the pipe -- no ~240KB base64 JSON
            # lines through stdout, ever. Failure here is non-fatal: title/artist/album
            # above are already in $result.
            if ($mediaProps.Thumbnail) {
                try {
                    $streamType = [Type]::GetType('Windows.Storage.Streams.IRandomAccessStreamWithContentType, Windows.Storage.Streams, Version=255.255.255.255, Culture=neutral, PublicKeyToken=null, ContentType=WindowsRuntime')
                    $streamOp = $mediaProps.Thumbnail.OpenReadAsync()
                    $artStream = Await-WinRTOperation $streamOp $streamType
                    if ($artStream) {
                        $bytes = Read-WinRTStreamBytes $artStream
                        if ($bytes -and $bytes.Length -gt 0) {
                            $artPath = Join-Path $env:TEMP 'mythos-media-art.bin'
                            [System.IO.File]::WriteAllBytes($artPath, $bytes)
                            $result.artPath = $artPath
                            $mime = [string]$artStream.ContentType
                            $result.artMime = if ($mime) { $mime } else { 'image/png' }
                        }
                    }
                } catch {
                    # Art is best-effort -- never fail the whole media_status over it.
                    $result.artError = $_.Exception.Message
                }
            }
        }

        # Timeline (position/duration) - synchronous properties; guard separately
        # so a timeline failure never degrades the rest of media_status.
        try {
            $timeline = $currentSession.GetTimelineProperties()
            if ($timeline) {
                $result.positionSec = [int]$timeline.Position.TotalSeconds
                $result.durationSec = [int]$timeline.EndTime.TotalSeconds
            }
        } catch { }

        return $result
    } catch {
        # BUG-348: string, not hashtable. This branch used to ship a thrown SMTC
        # read as ok:true with playing:$false, which is indistinguishable on the
        # dashboard from a paused player. The message is kept verbatim - a failure
        # whose cause is dropped is worse than the failure.
        return ('media_status failed: ' + $_.Exception.Message)
    }
}

# WAVE 9 (BUG-072) - Chromium/Electron builds its a11y tree LAZILY, on first UIA
# query (the same gotcha Read-FocusedElementText already retries once for,
# elsewhere in this file). A path resolved against an earlier turn's snapshot
# can go stale before a freshly-opened window's tree has settled, surfacing as
# "Element path index 0 out of range (parent has 0 children)" - a real example
# against WhatsApp at 20:10:36. One retry after a short settle, reusing that
# same precedent, before treating the path as genuinely gone.
# BUG-397. The 250ms retry rescues a tree that is still rendering. It CANNOT
# rescue a path that was never in any tool result, which measurement shows is the
# population it actually meets - re-running an identical walk against an
# extrapolated path returns the identical error. Kept because it is free and does
# help the render race; recorded here as NOT the mitigation for fabricated paths,
# so nobody credits it with work it has never done.
function Resolve-UIAElement($TargetPid, $elementPath, $Hwnd) {
    $result = Resolve-UIAElementOnce $TargetPid $elementPath $Hwnd
    if (-not $result.error) { return $result }
    if ($result.error -notmatch 'out of range') { return $result }
    Start-Sleep -Milliseconds 250
    return Resolve-UIAElementOnce $TargetPid $elementPath $Hwnd
}

function Resolve-UIAElementOnce($TargetPid, $elementPath, $Hwnd) {
    try {
        # One shared window resolver with ui_elements - see Find-UIAWindow. This
        # used to be its own FindFirst(), which is how a path read against the
        # app window could be resolved against its dialog and nobody was told.
        $found = Find-UIAWindow $TargetPid $Hwnd
        if ($found.error) { return @{ error = $found.error } }
        $windowEl = $found.element
        $current = $windowEl
        $treeCondition = [System.Windows.Automation.Condition]::TrueCondition
        foreach ($idx in $elementPath) {
            $children = $current.FindAll([System.Windows.Automation.TreeScope]::Children, $treeCondition)
            $i = [int]$idx
            if ($i -ge 0 -and $i -lt $children.Count) {
                $current = $children[$i]
            } else {
                # Report what the tree actually holds RIGHT NOW, so the model can
                # re-address the element instead of getting a bare index error.
                $labels = @()
                foreach ($c in $children) {
                    try {
                        $labels += ([string]$c.Current.ControlType.LocalizedControlType + ':' + [string]$c.Current.Name)
                    } catch { }
                }
                $labelText = if ($labels.Count -gt 0) { ' - current children: ' + ($labels -join ', ') } else { '' }
                # BUG-397. 'parent has 0 children' is the signature of an
                # EXTRAPOLATED path: the walk reached a real leaf and was asked
                # for its child. That is a different failure from a stale path
                # (which reports a non-zero count), and it has a different
                # remedy, so the two are no longer given the same advice.
                $extraText = if ($children.Count -eq 0) {
                    ' That parent is a leaf, so this index was never in any ui_elements result - deeper indices cannot be inferred from a shallower walk. Call ui_click with name instead, or re-read with a larger depth.'
                } else { '' }
                return @{ error = ('Element path index ' + $idx + ' out of range (parent has ' + $children.Count + ' children)' + $labelText + $extraText) }
            }
        }
        return @{ element = $current }
    } catch {
        return @{ error = ('Element resolution failed: ' + $_.Exception.Message) }
    }
}

function Click-AtScreenCoords($x, $y) {
    if (-not (Test-InputLandingAllowed 'point' $x $y)) { return [uint32]0 }
    # SendInput absolute move + left click
    # Normalize to 0-65535 range for MOUSEEVENTF_ABSOLUTE
    $screenW = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Width
    $screenH = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds.Height
    $normX = [int]($x * 65535 / $screenW)
    $normY = [int]($y * 65535 / $screenH)

    # BUG-485: factory-built structs (PowerShell nested assignment zeroes them).
    $inputs = @(
        [NativeInput]::MakeMouse($normX, $normY, 0, ([NativeInput]::MOUSEEVENTF_MOVE -bor [NativeInput]::MOUSEEVENTF_ABSOLUTE)),
        [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_LEFTDOWN),
        [NativeInput]::MakeMouse(0, 0, 0, [NativeInput]::MOUSEEVENTF_LEFTUP)
    )

    # BUG-485: return the injected-event count so Handle-ClickAt can fail
    # honestly when SendInput drops the input (previously [void]-discarded and
    # reported clicked:true while nothing moved).
    $sent = [NativeInput]::SendInput(3, $inputs, [System.Runtime.InteropServices.Marshal]::SizeOf($inputs[0]))
    return $sent
}

function Handle-ClickAt($x, $y) {
    if ($null -eq $x -or $null -eq $y) { return 'x and y coordinates are required.' }
    try {
        $sent = Click-AtScreenCoords ([int]$x) ([int]$y)
        if ($null -eq $sent -or [uint32]$sent -lt 3) {
            return ('click_at failed: SendInput injected ' + [string]$sent + ' of 3 events (input blocked or dropped by a higher-integrity foreground app).')
        }
        return @{ clicked = $true; x = [int]$x; y = [int]$y }
    } catch {
        return ('Click failed: ' + $_.Exception.Message)
    }
}

# Task 3 (step 5, desktop gaps) - clipboard read/write. Same Handle-*
# convention as every other command here: return a hashtable on success, a
# bare string on failure (the dispatch loop below treats a string result as
# ok:false).
function Handle-GetClipboard {
    try {
        $text = Get-Clipboard -Raw -ErrorAction Stop
        if ($null -eq $text) { $text = '' }
        return @{ text = $text }
    } catch {
        return ('get_clipboard failed: ' + $_.Exception.Message)
    }
}

function Handle-SetClipboard($text) {
    if ($null -eq $text) { return 'text is required.' }
    try {
        Set-Clipboard -Value ([string]$text) -ErrorAction Stop
        return @{ set = $true }
    } catch {
        return ('set_clipboard failed: ' + $_.Exception.Message)
    }
}

# sec 7.7 (step 5, desktop gaps) - wallpaper engine via SystemParametersInfo
# P/Invoke (NativeInput class above). Path validation/sandboxing happens on
# the JS side (from-pc.js's resolveSandboxed, reused from from-computer.js)
# before this ever runs - this function only checks the resolved path
# actually exists, matching this file's own Handle-X convention.
function Handle-SetWallpaper($path) {
    if (-not $path) { return 'A wallpaper image path is required.' }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return "Wallpaper image not found: $path" }
    try {
        $full = (Resolve-Path -LiteralPath $path).Path
        $ok = [NativeInput]::SystemParametersInfo([NativeInput]::SPI_SETDESKWALLPAPER, 0, $full,
            ([NativeInput]::SPIF_UPDATEINIFILE -bor [NativeInput]::SPIF_SENDCHANGE))
        if (-not $ok) {
            $errCode = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
            return "SystemParametersInfo failed (Win32 error $errCode)."
        }
        return @{ set = $true; path = $full }
    } catch {
        return ('set_wallpaper failed: ' + $_.Exception.Message)
    }
}

function Handle-WriteNote($text, $title) {
    if (-not $text) { return 'Note text is required.' }
    try {
        # Use sticky notes or simple file-based approach
        # Write to user's Notes folder as a .txt file
        $notesDir = Join-Path $env:USERPROFILE 'NOVA-Notes'
        if (-not (Test-Path $notesDir)) {
            New-Item -ItemType Directory -Path $notesDir -Force | Out-Null
        }
        $safeTitle = if ($title) { ($title -replace '[<>:"/\\|?*]', '_') } else { ('note_' + (Get-Date -Format 'yyyyMMdd_HHmmss')) }
        $fileName = $safeTitle + '.txt'
        $filePath = Join-Path $notesDir $fileName
        Set-Content -Path $filePath -Value $text -Encoding UTF8
        return @{ saved = $true; path = $filePath; title = $safeTitle }
    } catch {
        return ('Write note failed: ' + $_.Exception.Message)
    }
}

# ---- BUG-274 W2: the automation host's own execution context ----------------
#
# Why this exists. `InvokePattern.Invoke()`/`ExpandCollapsePattern.Expand()` on
# Win11 Notepad's WinUI3 MenuBarItem work every time from a plain
# `powershell.exe -File` process and silently no-op - no exception, state even
# reports 'Expanded', no flyout renders - when the SAME script runs as
# pc-child's spawned child. Three things were ruled out live on 2026-08-13:
# `-NonInteractive`, `windowsHide`, and (2026-08-19) "make it a persistent
# daemon", which was withdrawn as a false premise - this file has ALWAYS been a
# persistent daemon (one long-lived process, `while ($true)` over stdin).
#
# So the remaining hypothesis is the one nobody measured: the spawned process
# tree's interaction context. This handler reports it and nothing else - it is
# read-only, takes no target, and changes no behaviour. Run it BOTH ways and
# diff: `scripts/probe-pc-child-context.js` drives the real Node->pc-child round
# trip and a standalone spawn of this same file, because a PowerShell self-test
# is itself subject to the thing being measured (adapters/CLAUDE.md) and lies
# about it.
#
# Q1 - WHAT ELSE MATCHES THIS? "Invoke no-oped" is not one condition, and an
# environment diff is not a cause. If every field below comes back IDENTICAL in
# both hosts, that REFUTES the desktop/window-station/integrity hypothesis
# rather than confirming anything - a result worth having, and the same shape as
# the two BUG-274 items that turned out not to be faults. Report the diff; do
# not infer a mechanism from it.
#
# `apartmentState` is here deliberately: it has never been measured, UIA's COM
# client is apartment-sensitive, and a flyout that needs a pumped STA thread
# would fail in exactly this shape - silently, with state still transitioning.
# That makes it the cheapest untested candidate, not the answer.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;

public static class HostContext {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetThreadDesktop(uint dwThreadId);
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();
    [DllImport("kernel32.dll")]
    public static extern IntPtr GetConsoleWindow();
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);
    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool GetUserObjectInformationW(IntPtr hObj, int nIndex,
        StringBuilder pvInfo, uint nLength, out uint lpnLengthNeeded);

    // UOI_NAME = 2. Returns null rather than throwing: a probe that dies tells
    // you nothing, and "could not read" is itself a datum worth logging.
    public static string NameOf(IntPtr hObj) {
        if (hObj == IntPtr.Zero) return null;
        StringBuilder sb = new StringBuilder(256);
        uint needed;
        if (!GetUserObjectInformationW(hObj, 2, sb, 256 * 2, out needed)) return null;
        return sb.ToString();
    }
}
'@ -ErrorAction SilentlyContinue

function Handle-UiaContext {
    $out = [ordered]@{}
    $out.pid = $PID
    try { $out.sessionId = (Get-Process -Id $PID).SessionId } catch { $out.sessionId = $null }
    # The COM apartment the UIA client actually runs on. Never measured before.
    try { $out.apartmentState = [string]$Host.Runspace.ApartmentState } catch { $out.apartmentState = $null }
    try { $out.threadApartment = [string][System.Threading.Thread]::CurrentThread.GetApartmentState() } catch { $out.threadApartment = $null }
    try { $out.userInteractive = [Environment]::UserInteractive } catch { $out.userInteractive = $null }
    try { $out.inputRedirected = [Console]::IsInputRedirected } catch { $out.inputRedirected = $null }
    try { $out.outputRedirected = [Console]::IsOutputRedirected } catch { $out.outputRedirected = $null }
    try { $out.hasConsoleWindow = ([HostContext]::GetConsoleWindow() -ne [IntPtr]::Zero) } catch { $out.hasConsoleWindow = $null }
    try { $out.windowStation = [HostContext]::NameOf([HostContext]::GetProcessWindowStation()) } catch { $out.windowStation = $null }
    try { $out.desktop = [HostContext]::NameOf([HostContext]::GetThreadDesktop([HostContext]::GetCurrentThreadId())) } catch { $out.desktop = $null }
    # The desktop currently receiving user input. If this differs from `desktop`
    # above, the host is automating a desktop nobody is looking at, which would
    # explain a render that never happens while state still transitions.
    try {
        $h = [HostContext]::OpenInputDesktop(0, $false, 1)   # DESKTOP_READOBJECTS
        if ($h -ne [IntPtr]::Zero) {
            $out.inputDesktop = [HostContext]::NameOf($h)
            [void][HostContext]::CloseDesktop($h)
        } else {
            # Access denied here is itself informative: this process cannot even
            # read the input desktop.
            $out.inputDesktop = $null
            $out.inputDesktopError = 'OpenInputDesktop failed, GetLastError=' + [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
        }
    } catch { $out.inputDesktop = $null }
    try {
        $wid = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $out.isElevated = (New-Object System.Security.Principal.WindowsPrincipal($wid)).IsInRole(
            [System.Security.Principal.WindowsBuiltInRole]::Administrator)
        # Mandatory Label SID is S-1-16-<rid>. 4096 Medium, 8192 High, 12288 System.
        # WindowsIdentity.Groups does NOT carry the mandatory label on this Windows
        # build - measured 2026-08-19, it returned null - so read it from the token
        # the way the OS reports it. A probe that silently reports null for the field
        # it was added to measure is the failure mode this whole item is about.
        $rid = $null
        # ABSOLUTE path deliberately. A bare `whoami` resolves through PATH, and on a
        # machine with Git for Windows on PATH it hits /usr/bin/whoami, which does not
        # understand /groups and fails - measured 2026-08-19. The whole point of this
        # probe is that it reports different things in different hosts, so a lookup
        # whose own resolution depends on the host is worse than useless here.
        try {
            $wa = Join-Path $env:SystemRoot 'System32\whoami.exe'
            $rows = & $wa /groups /fo csv 2>$null | ConvertFrom-Csv
            $label = $rows | Where-Object { $_.SID -like 'S-1-16-*' } | Select-Object -First 1
            if ($label) { $parts = ([string]$label.SID).Split('-'); $rid = [int]$parts[$parts.Length - 1] }
        } catch { $rid = $null }
        if ($null -eq $rid) {
            $label2 = $wid.Groups | Where-Object { $_.Value -like 'S-1-16-*' } | Select-Object -First 1
            if ($label2) { $parts2 = ([string]$label2.Value).Split('-'); $rid = [int]$parts2[$parts2.Length - 1] }
        }
        $out.integrityRid = $rid
        $out.integrityLevel = if ($null -eq $rid) { $null }
            elseif ($rid -eq 0) { 'Untrusted' }
            elseif ($rid -eq 4096) { 'Medium' }
            elseif ($rid -eq 8192) { 'High' }
            elseif ($rid -eq 12288) { 'System' }
            else { 'Other(' + $rid + ')' }
    } catch { $out.isElevated = $null; $out.integrityRid = $null; $out.integrityLevel = $null }
    try {
        $ppid = (Get-CimInstance Win32_Process -Filter ('ProcessId=' + $PID) -ErrorAction Stop).ParentProcessId
        $out.parentPid = [int]$ppid
        $out.parentName = (Get-Process -Id $ppid -ErrorAction Stop).ProcessName
    } catch { $out.parentPid = $null; $out.parentName = $null }
    # Does the UIA client resolve at all from here? A dead RootElement would make
    # EVERY route fail, not only Invoke, so a healthy value here narrows it.
    try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $out.uiaRootOk = ($null -ne $root)
        $out.uiaRootName = if ($root) { [string]$root.Current.Name } else { $null }
    } catch { $out.uiaRootOk = $false; $out.uiaRootName = $null }
    return $out
}

# ---- BUG-274 W2: the message-pump axis -------------------------------------
#
# THE LAST UNTESTED HYPOTHESIS. Everything else about the WinUI3 Invoke/Expand
# no-op is now closed: `-NonInteractive` and `windowsHide` (2026-08-13), "make it
# a persistent daemon" (2026-08-19, a false premise - it always was one), and the
# window-station / desktop / integrity-level context (2026-08-19, refuted by
# `uia_context`: pc-child and a direct spawn are identical on every axis).
#
# What is left is the one thing the context table cannot see. UIA is COM. This
# daemon's main thread is STA and spends its entire life blocked in
# `[Console]::In.ReadLine()`, which does NOT pump the message queue an STA
# apartment requires to service cross-apartment calls and callbacks. A WinUI3
# flyout whose provider needs the caller to pump would fail in exactly the shape
# recorded: no exception, ExpandCollapseState transitions to 'Expanded', and no
# flyout ever renders.
#
# WHY THIS IS A DECISIVE EXPERIMENT AND THE CONTEXT PROBE WAS NOT. `uia_context`
# compares environments, and an environment diff is only ever a candidate. This
# runs the SAME call, in the SAME process, on the SAME control, changing exactly
# one thing - whether the calling thread pumps - and reads the ORIGINAL failure
# signature as its oracle. If the pumped variant finds Save/Save As and the direct
# one does not, that is a cause, not a correlation.
#
# Q1 - WHAT ELSE MATCHES THIS? "The flyout appeared" has other explanations: the
# menu may already have been open from a previous variant, or the app may render
# it late regardless of pumping. So every variant COLLAPSES first and re-reads the
# state, the scan is scoped to elements that are on-screen NOW, and the variants
# run in a fixed order with the same settle time. A variant that starts from an
# already-expanded menu reports `stateBefore` so the reader can discard it.
#
# Q2 - DOES THIS HIDE EVIDENCE? Each variant reports pattern availability, whether
# the call threw, the state before AND after, the element count and the elapsed
# time - separately. Collapsing "pattern missing" into "invoked and nothing
# happened" is the original defect; this handler must never do it.
#
# Read-only in intent, but NOT side-effect free: it opens and closes a menu on a
# live window. It takes an explicit pid so it can never wander onto whatever
# happens to be focused.
function Get-VisibleSaveCount($Root) {
    if (-not $Root) { return -1 }
    $n = 0
    try {
        $all = $Root.FindAll([System.Windows.Automation.TreeScope]::Descendants,
            [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($el in $all) {
            try {
                if ($el.Current.IsOffscreen) { continue }
                $name = ([string]$el.Current.Name).Trim().TrimEnd('.', "`u{2026}")
                if ($name -eq 'Save' -or $name -eq 'Save As' -or $name -eq 'Save all') { $n++ }
            } catch { }
        }
    } catch { return -1 }
    return $n
}

# Q1, THE ALTERNATIVE EXPLANATION THAT HAD TO BE RULED OUT. Get-VisibleSaveCount
# above walks the descendants of ONE top-level window element. WinUI3 renders menu
# flyouts into a SEPARATE top-level popup window owned by the app, which is not a
# descendant of the main window - so a count of 0 from that scan is consistent with
# BOTH "the menu never opened" AND "the menu opened somewhere I did not look".
# Concluding the first from that evidence alone would be exactly the kind of
# plausible-but-unverified call this repo has been wrong about three times.
#
# This scans from the desktop root, restricted to the target process, so any
# popup window the app owns is inside the search. Reported ALONGSIDE the
# window-scoped count, never instead of it: if the two disagree, the disagreement
# is the finding.
function Get-VisibleSaveCountAnywhere($TargetPid) {
    $n = 0
    try {
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid)
        $all = [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
            [System.Windows.Automation.TreeScope]::Descendants, $cond)
        foreach ($el in $all) {
            try {
                if ($el.Current.IsOffscreen) { continue }
                $name = ([string]$el.Current.Name).Trim().TrimEnd('.', "`u{2026}")
                if ($name -eq 'Save' -or $name -eq 'Save As' -or $name -eq 'Save all') { $n++ }
            } catch { }
        }
    } catch { return -1 }
    return $n
}

# How many top-level windows the process owns. A flyout that rendered as its own
# window shows up here as a count that went up, which is a signal independent of
# any name matching - so a menu whose items are named something unexpected still
# leaves a trace.
function Get-TopLevelWindowCount($TargetPid) {
    try {
        $cond = New-Object System.Windows.Automation.PropertyCondition(
            [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid)
        return ([System.Windows.Automation.AutomationElement]::RootElement.FindAll(
            [System.Windows.Automation.TreeScope]::Children, $cond)).Count
    } catch { return -1 }
}
# BUG-397. ExpandCollapseState if the element has one, $null if it does not.
# Returning $null (rather than a string like 'None') is what lets the invoke
# oracle tell "this element cannot expand" apart from "it can, and it did not" -
# only the second is evidence of anything.
# BUG-397 FOLLOW-UP (2026-08-31 live run). A fixed settle is the wrong shape for
# this oracle and it fails in the FALSE-NEGATIVE direction, which is the direction
# that makes a working click report as a broken one.
#
# Measured: ui_click name "Save as" on Notepad genuinely opened the Save As
# dialog - the very next probe walked into it and found "Organize", "New folder",
# "Namespace Tree Control" - while the oracle, re-reading the window count 180ms
# after the invoke, saw 4 windows before and 4 after and reported confirmed:false.
# The dialog simply did not exist yet.
#
# So: wait UNTIL it changes, bounded. Costs nothing on the happy path (returns as
# soon as the count moves) and bounds the unhappy one. The minimum settle is kept
# so the paired ExpandCollapseState read is not taken before the provider has
# updated it either.
function Wait-ForWindowCountChange($TargetPid, $Before, $TimeoutMs) {
    Start-Sleep -Milliseconds 180
    $now = Get-TopLevelWindowCount $TargetPid
    if ($now -ne $Before) { return $now }
    $waited = 180
    while ($waited -lt $TimeoutMs) {
        Start-Sleep -Milliseconds 120
        $waited += 120
        $now = Get-TopLevelWindowCount $TargetPid
        if ($now -ne $Before) { return $now }
    }
    return $now
}

# BUG-397 follow-up. Direct children of the window the click is aimed at. This is
# the signal that sees a menu flyout, which renders INSIDE the window rather than
# as a new top-level one. Returns -1 when it cannot be read, and the caller
# compares only when both reads succeeded - an unreadable count must never look
# like "nothing changed".
function Get-WindowChildCount($TargetPid, $Hwnd) {
    try {
        $found = Find-UIAWindow $TargetPid $Hwnd
        if ($found.error) { return -1 }
        return [int]($found.element.FindAll(
            [System.Windows.Automation.TreeScope]::Children,
            [System.Windows.Automation.Condition]::TrueCondition)).Count
    } catch { return -1 }
}

# BUG-486 (Slice 4, 2026-12-18). Bounded UIA subtree signature - the signal the
# invoke oracle was missing for Chromium/Electron in-page updates (BUG-486: an
# in-page DOM change leaves windows, window children and foreground untouched,
# so ui_click reported a working invoke as confirmed:false). Deliberately
# bounded like the controls snapshot: depth 16, 240 nodes, 600 ms. Offscreen
# subtrees are skipped (they cannot be what a click on a visible control
# changed, and they are most of a long page's tree). A read that hits ANY bound
# (time, nodes, depth, unreadable) says limitedBy so the caller never compares
# a partial hash.
$Script:UIA_SUBTREE_SIG_MAX_DEPTH = 16
$Script:UIA_SUBTREE_SIG_MAX_NODES = 240
$Script:UIA_SUBTREE_SIG_BUDGET_MS = 600

function Add-UiaSignatureNodes($Node, $Depth, $State) {
    if ($State.Aborted) { return }
    if ($Depth -gt $Script:UIA_SUBTREE_SIG_MAX_DEPTH) { $State.Truncated = $true; return }
    if ($State.Count -ge $Script:UIA_SUBTREE_SIG_MAX_NODES) { $State.Truncated = $true; return }
    if ([DateTime]::UtcNow -gt $State.Deadline) { $State.Aborted = $true; return }
    $children = $null
    try {
        $children = $Node.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
    } catch {
        $State.Unreadable = $true
        return
    }
    for ($i = 0; $i -lt $children.Count; $i++) {
        if ($State.Aborted) { return }
        if ($State.Count -ge $Script:UIA_SUBTREE_SIG_MAX_NODES) { $State.Truncated = $true; return }
        if ([DateTime]::UtcNow -gt $State.Deadline) { $State.Aborted = $true; return }
        $child = $children[$i]
        $offscreen = $false
        try { $offscreen = [bool]$child.Current.IsOffscreen } catch { $offscreen = $false }
        if ($offscreen) { continue }
        $childName = ''
        try { $childName = [string]$child.Current.Name } catch { $childName = '' }
        $State.Count = $State.Count + 1
        [void]$State.Names.Append($childName.Replace("`r", ' ').Replace("`n", ' '))
        [void]$State.Names.Append("`n")
        Add-UiaSignatureNodes $child ($Depth + 1) $State
    }
}

function Get-UiaDocumentRoot($Element) {
    # BUG-486 (Slice 4): the nearest Document ancestor of the invoked element,
    # or $null when the element is not inside one (native Win32/WinForms/etc.).
    # Scoping the subtree signature here keeps browser chrome (tab tooltips such
    # as Brave's changing "Memory usage ...") out of an in-page click's oracle.
    if ($null -eq $Element) { return $null }
    try {
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        $cur = $Element
        $hops = 0
        while ($null -ne $cur -and $hops -lt 40) {
            try {
                if ($cur.Current.ControlType.ProgrammaticName -eq 'ControlType.Document') { return $cur }
            } catch { return $null }
            try { $cur = $walker.GetParent($cur) } catch { return $null }
            $hops = $hops + 1
        }
    } catch { }
    return $null
}

function Get-UiaSubtreeSignature($TargetPid, $Hwnd, $RootElement = $null) {
    try {
        $root = $RootElement
        if ($null -eq $root) {
            $found = Find-UIAWindow $TargetPid $Hwnd
            if ($found.error) { return @{ ok = $false; error = [string]$found.error } }
            $root = $found.element
        }
        $state = @{
            Names = New-Object System.Text.StringBuilder
            Count = 0
            Truncated = $false
            Aborted = $false
            Unreadable = $false
            Deadline = [DateTime]::UtcNow.AddMilliseconds($Script:UIA_SUBTREE_SIG_BUDGET_MS)
        }
        $rootName = ''
        try { $rootName = [string]$root.Current.Name } catch { $rootName = '' }
        [void]$state.Names.Append($rootName.Replace("`r", ' ').Replace("`n", ' '))
        [void]$state.Names.Append("`n")
        Add-UiaSignatureNodes $root 0 $state

        $limitedBy = $null
        if ($state.Aborted) { $limitedBy = 'time' }
        elseif ($state.Truncated) { $limitedBy = 'nodes' }
        elseif ($state.Unreadable) { $limitedBy = 'unreadable' }

        $digest = ''
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $bytes = [System.Text.Encoding]::UTF8.GetBytes([string]$state.Names.ToString())
            $digest = ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLower()
        } finally {
            $sha.Dispose()
        }
        return @{ ok = $true; hash = $digest.Substring(0, 16); count = $state.Count; limitedBy = $limitedBy }
    } catch {
        return @{ ok = $false; error = [string]$_.Exception.Message }
    }
}

function Get-ExpandStateOrNull($Element) {
    try {
        $p = $Element.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) -as [System.Windows.Automation.ExpandCollapsePattern]
        if (-not $p) { return $null }
        return [string]$p.Current.ExpandCollapseState
    } catch { return $null }
}

function Get-FileMenuElement($TargetPid) {
    $root = $null
    try {
        $root = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
            [System.Windows.Automation.TreeScope]::Children,
            (New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $TargetPid)))
    } catch { }
    if (-not $root) { return $null }
    $fileEl = $null
    try {
        $fileEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
            (New-Object System.Windows.Automation.PropertyCondition(
                [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'File')))
    } catch { }
    if (-not $fileEl) {
        try {
            $fileEl = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                (New-Object System.Windows.Automation.PropertyCondition(
                    [System.Windows.Automation.AutomationElement]::NameProperty, 'File')))
        } catch { }
    }
    return @{ root = $root; file = $fileEl }
}

# Pump the current thread's message queue for $Ms milliseconds. DoEvents is the
# blunt instrument, and it is the right one here: the question is not "which pump
# is best" but "does pumping at all change the outcome".
function Invoke-Pump($Ms) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $Ms) {
        [System.Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    }
    $sw.Stop()
}

function Handle-UiaPumpProbe($TargetPid) {
    if (-not $TargetPid) { return 'uia_pump_probe requires a pid' }
    $pidInt = 0
    if (-not [int]::TryParse([string]$TargetPid, [ref]$pidInt)) { return 'uia_pump_probe: pid must be an integer' }

    $found = Get-FileMenuElement $pidInt
    if (-not $found -or -not $found.file) {
        return ("uia_pump_probe: no 'File' menu element found for pid $pidInt - " +
                'without the control the original defect is about, every variant would ' +
                'report the same nothing and look like agreement')
    }
    $root = $found.root
    $fileEl = $found.file

    $out = [ordered]@{}
    $out.targetPid = $pidInt
    $out.mainThreadId = [System.Threading.Thread]::CurrentThread.ManagedThreadId
    $out.mainApartment = [string][System.Threading.Thread]::CurrentThread.GetApartmentState()
    $out.baselineSaveCount = Get-VisibleSaveCount $root
    $out.baselineSaveAnywhere = Get-VisibleSaveCountAnywhere $pidInt
    $out.baselineTopLevelWindows = Get-TopLevelWindowCount $pidInt
    $variants = @()

    $ecpOf = {
        param($el)
        try { return $el.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) -as [System.Windows.Automation.ExpandCollapsePattern] } catch { return $null }
    }
    $stateOf = {
        param($el)
        try { return [string]$el.GetCurrentPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty) } catch { return $null }
    }
    $resetMenu = {
        param($el)
        $p = & $ecpOf $el
        if ($p) { try { $p.Collapse() } catch { } }
        Start-Sleep -Milliseconds 250
    }

    # --- variant 1: direct, no pump. Production behaviour today. -------------
    & $resetMenu $fileEl
    $v = [ordered]@{ name = 'direct-no-pump' }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $ecp = & $ecpOf $fileEl
    $v.patternAvailable = ($null -ne $ecp)
    $v.stateBefore = & $stateOf $fileEl
    $v.threw = $null
    if ($ecp) {
        try { $ecp.Expand() } catch { $v.threw = $_.Exception.Message }
        Start-Sleep -Milliseconds 600
    }
    $v.stateAfter = & $stateOf $fileEl
    $v.saveCount = Get-VisibleSaveCount $root
    $v.saveAnywhere = Get-VisibleSaveCountAnywhere $pidInt
    $v.topLevelWindows = Get-TopLevelWindowCount $pidInt
    $sw.Stop(); $v.elapsedMs = [int]$sw.ElapsedMilliseconds
    $variants += $v

    # --- variant 2: same call, but the calling thread pumps afterwards -------
    & $resetMenu $fileEl
    $v = [ordered]@{ name = 'expand-then-pump' }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $ecp = & $ecpOf $fileEl
    $v.patternAvailable = ($null -ne $ecp)
    $v.stateBefore = & $stateOf $fileEl
    $v.threw = $null
    if ($ecp) {
        try { $ecp.Expand() } catch { $v.threw = $_.Exception.Message }
        Invoke-Pump 600
    }
    $v.stateAfter = & $stateOf $fileEl
    $v.saveCount = Get-VisibleSaveCount $root
    $v.saveAnywhere = Get-VisibleSaveCountAnywhere $pidInt
    $v.topLevelWindows = Get-TopLevelWindowCount $pidInt
    $sw.Stop(); $v.elapsedMs = [int]$sw.ElapsedMilliseconds
    $variants += $v

    # --- variant 3: pump BEFORE and after, in case the provider needs the ----
    #     caller responsive at call time rather than only afterwards.
    & $resetMenu $fileEl
    $v = [ordered]@{ name = 'pump-around-expand' }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $ecp = & $ecpOf $fileEl
    $v.patternAvailable = ($null -ne $ecp)
    $v.stateBefore = & $stateOf $fileEl
    $v.threw = $null
    if ($ecp) {
        Invoke-Pump 200
        try { $ecp.Expand() } catch { $v.threw = $_.Exception.Message }
        Invoke-Pump 800
    }
    $v.stateAfter = & $stateOf $fileEl
    $v.saveCount = Get-VisibleSaveCount $root
    $v.saveAnywhere = Get-VisibleSaveCountAnywhere $pidInt
    $v.topLevelWindows = Get-TopLevelWindowCount $pidInt
    $sw.Stop(); $v.elapsedMs = [int]$sw.ElapsedMilliseconds
    $variants += $v

    # --- variant 4: a genuinely different STA thread, with its own pump ------
    #     The main thread has been blocked in Console.ReadLine for the life of the
    #     process before this command arrived; a thread that has never blocked is a
    #     different proposition, and this is the only variant that tests it.
    & $resetMenu $fileEl
    $v = [ordered]@{ name = 'fresh-sta-thread' }
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $v.patternAvailable = $null
    $v.stateBefore = & $stateOf $fileEl
    $v.threw = $null
    $rs = $null
    try {
        $rs = [runspacefactory]::CreateRunspace()
        $rs.ApartmentState = 'STA'
        $rs.ThreadOptions = 'UseNewThread'
        $rs.Open()
        $psx = [powershell]::Create()
        $psx.Runspace = $rs
        [void]$psx.AddScript({
            param($p)
            Add-Type -AssemblyName UIAutomationClient
            Add-Type -AssemblyName System.Windows.Forms
            $res = @{ threadId = [System.Threading.Thread]::CurrentThread.ManagedThreadId
                      apartment = [string][System.Threading.Thread]::CurrentThread.GetApartmentState()
                      patternAvailable = $false; threw = $null; stateAfter = $null
                      saveCount = -1; saveAnywhere = -1; topLevelWindows = -1 }
            try {
                $r = [System.Windows.Automation.AutomationElement]::RootElement.FindFirst(
                    [System.Windows.Automation.TreeScope]::Children,
                    (New-Object System.Windows.Automation.PropertyCondition(
                        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p)))
                if (-not $r) { $res.threw = 'no root for pid'; return $res }
                $f = $r.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                    (New-Object System.Windows.Automation.PropertyCondition(
                        [System.Windows.Automation.AutomationElement]::AutomationIdProperty, 'File')))
                if (-not $f) {
                    $f = $r.FindFirst([System.Windows.Automation.TreeScope]::Descendants,
                        (New-Object System.Windows.Automation.PropertyCondition(
                            [System.Windows.Automation.AutomationElement]::NameProperty, 'File')))
                }
                if (-not $f) { $res.threw = 'no File element'; return $res }
                $pat = $f.GetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern) -as [System.Windows.Automation.ExpandCollapsePattern]
                $res.patternAvailable = ($null -ne $pat)
                if ($pat) {
                    try { $pat.Expand() } catch { $res.threw = $_.Exception.Message }
                    $sw2 = [System.Diagnostics.Stopwatch]::StartNew()
                    while ($sw2.ElapsedMilliseconds -lt 800) {
                        [System.Windows.Forms.Application]::DoEvents()
                        Start-Sleep -Milliseconds 15
                    }
                }
                try { $res.stateAfter = [string]$f.GetCurrentPropertyValue([System.Windows.Automation.ExpandCollapsePattern]::ExpandCollapseStateProperty) } catch { }
                $n = 0
                try {
                    foreach ($el in $r.FindAll([System.Windows.Automation.TreeScope]::Descendants,
                        [System.Windows.Automation.Condition]::TrueCondition)) {
                        try {
                            if ($el.Current.IsOffscreen) { continue }
                            $nm = ([string]$el.Current.Name).Trim().TrimEnd('.', "`u{2026}")
                            if ($nm -eq 'Save' -or $nm -eq 'Save As' -or $nm -eq 'Save all') { $n++ }
                        } catch { }
                    }
                    $res.saveCount = $n
                    $m = 0
                    $c2 = New-Object System.Windows.Automation.PropertyCondition(
                        [System.Windows.Automation.AutomationElement]::ProcessIdProperty, $p)
                    foreach ($el2 in [System.Windows.Automation.AutomationElement]::RootElement.FindAll(
                        [System.Windows.Automation.TreeScope]::Descendants, $c2)) {
                        try {
                            if ($el2.Current.IsOffscreen) { continue }
                            $nm2 = ([string]$el2.Current.Name).Trim().TrimEnd('.', "`u{2026}")
                            if ($nm2 -eq 'Save' -or $nm2 -eq 'Save As' -or $nm2 -eq 'Save all') { $m++ }
                        } catch { }
                    }
                    $res.saveAnywhere = $m
                    $res.topLevelWindows = ([System.Windows.Automation.AutomationElement]::RootElement.FindAll(
                        [System.Windows.Automation.TreeScope]::Children, $c2)).Count
                } catch { }
            } catch { $res.threw = $_.Exception.Message }
            return $res
        }).AddArgument($pidInt)
        $ret = $psx.Invoke()
        $psx.Dispose()
        if ($ret -and $ret.Count -gt 0) {
            $r0 = $ret[0]
            $v.threadId = $r0.threadId
            $v.apartment = $r0.apartment
            $v.patternAvailable = $r0.patternAvailable
            $v.threw = $r0.threw
            $v.stateAfter = $r0.stateAfter
            $v.saveCount = $r0.saveCount
            $v.saveAnywhere = $r0.saveAnywhere
            $v.topLevelWindows = $r0.topLevelWindows
        } else {
            $v.threw = 'the STA runspace returned nothing'
        }
    } catch {
        $v.threw = 'runspace failed: ' + $_.Exception.Message
    } finally {
        if ($rs) { try { $rs.Close(); $rs.Dispose() } catch { } }
    }
    if ($null -eq $v.saveCount) { $v.saveCount = -1 }
    $sw.Stop(); $v.elapsedMs = [int]$sw.ElapsedMilliseconds
    $variants += $v

    # Leave the target as it was found. A probe that walks away with a menu open
    # is a side effect the next command would inherit.
    & $resetMenu $fileEl

    $out.variants = $variants
    return $out
}

# ---- Main Loop ----
# ---- Input gate (2026-09-29 audit, B2e) ----
#
# THE DEFECT. ui_type, send_key, click_at and the other input commands below
# sent keystrokes and clicks to whatever window would receive them, and nothing
# looked at what that window was. Two kinds of window turn input into action:
#   - a COMMAND window - cmd, PowerShell, Windows Terminal, the Run box, Start
#     search, File Explorer's address bar, an editor's built-in terminal: typed
#     text followed by Enter RUNS. With a voice session connected, ui_type and
#     click_at are auto-allowed ("operator-present-trusted") and send_key is
#     tier 2, so a model steered by a web page or a document could type a command
#     into a terminal and press Enter with no prompt at all.
#   - MYTHOS's OWN window. Its confirm dialog lives there, so send_key tab then
#     space reached Approve: a held call could approve itself.
#
# THE FIX. Every input command is checked HERE, when this process is about to
# run it, against the window that will actually receive it - not against what
# the model named, and not seconds earlier when it was approved:
#   own window      -> refused, always. Nothing can approve it.
#   command window  -> refused unless the command carries the operator's approval
#                      for THAT window: same process id AND the same process
#                      start time (a new process that reuses the id is a
#                      different window), and the same window handle when one
#                      was recorded.
#   no window, or a window whose program cannot be named -> refused: input with
#                      no known destination is not sent.
#   anything else   -> runs exactly as before.
# input_target returns the same classification without acting, and the leash's
# approval prompt is built from it, so the prompt and this gate cannot disagree.
# The "approved" list reaches this process only from pc-child/input-approval.js,
# which strips it from every command that was not sent inside a consent-checked
# call (see that file).
#
# WHICH WINDOW RECEIVES IT. Keystrokes go to the foreground window, so the keys
# commands are checked against it, and against the target pid's window as well
# when a pid is given (a UIA SetFocus inside the handler can move focus there).
# A click goes to the window under the point. A pid-only command (it focuses
# that pid itself) is checked against that pid's window. A command missing what
# it needs to act (no text, no key, no numeric point) is left to its handler,
# which refuses it: nothing is sent, so there is nothing to check.
#
# NOT COVERED, and said so: every SendInput is re-judged (Test-InputLandingAllowed,
# below), so what remains is the instant between that check and the send; a program not on the lists below is ordinary even if
# it has a way to run commands (a browser's address bar, an app's own console);
# an elevated process's start time cannot be read from here, so its identity is
# its pid alone - Windows' UIPI drops input into an elevated window only while
# MYTHOS itself runs unelevated. An approval covers a whole window: a terminal's
# tabs switched after approval are the same window. File dialogs, launchers not
# listed here, and command lines inside ordinary programs are ordinary.

$script:InputOwnPidSet = @{}
foreach ($p in ([string]$InputOwnPids -split '[,;\s]+')) {
    $n = 0
    if ([int]::TryParse($p, [ref]$n) -and $n -gt 0) { $script:InputOwnPidSet[$n] = $true }
}
# The HUD's own title (ui/public/index.html). "MYTHOS" alone, or a browser's
# "MYTHOS - Google Chrome" when the HUD runs in a tab. Case-sensitive, so a file
# called mythos-notes.txt is not MYTHOS's window.
# Edge with other tabs open writes "MYTHOS and 2 more pages - Personal - Microsoft Edge"
# (B2e review, 2026-09-30), so the tab count is allowed before the browser part.
$script:InputOwnTitleRe = '^MYTHOS( and \d+ more pages?)?( [-\u2013\u2014] .*)?$'
$script:InputCommandClasses = @{
    'ConsoleWindowClass' = 'a console window'
    'PseudoConsoleWindow' = 'a console window'
    'CASCADIA_HOSTING_WINDOW_CLASS' = 'Windows Terminal'
    'mintty' = 'a terminal (mintty)'
    'VirtualConsoleClass' = 'a terminal (ConEmu)'
    'PuTTY' = 'a remote shell (PuTTY)'
}
$script:InputCommandProcesses = @{
    # shells and terminals
    'cmd' = 'Command Prompt'; 'powershell' = 'Windows PowerShell'; 'pwsh' = 'PowerShell'
    'powershell_ise' = 'PowerShell ISE'; 'windowsterminal' = 'Windows Terminal'; 'wt' = 'Windows Terminal'
    'openconsole' = 'a console window'; 'conhost' = 'a console window'; 'bash' = 'a bash shell'
    'wsl' = 'a Linux shell (WSL)'; 'wslhost' = 'a Linux shell (WSL)'; 'mintty' = 'a terminal (mintty)'
    'alacritty' = 'a terminal (Alacritty)'; 'wezterm-gui' = 'a terminal (WezTerm)'; 'hyper' = 'a terminal (Hyper)'
    'tabby' = 'a terminal (Tabby)'; 'kitty' = 'a terminal (kitty)'; 'putty' = 'a remote shell (PuTTY)'
    'conemu' = 'a terminal (ConEmu)'; 'conemu64' = 'a terminal (ConEmu)'; 'cmder' = 'a terminal (Cmder)'
    # places in Windows where typed text or a click runs a program or changes the system
    'explorer' = 'Windows Explorer (its address bar and the Run box run commands; a double-click runs a file)'
    'searchhost' = 'Windows search (it runs what is typed)'; 'searchapp' = 'Windows search (it runs what is typed)'
    'searchui' = 'Windows search (it runs what is typed)'; 'startmenuexperiencehost' = 'the Start menu'
    'taskmgr' = 'Task Manager (it can run a new task and end processes)'; 'regedit' = 'Registry Editor'
    'mmc' = 'a Windows management console'; 'systemsettings' = 'Windows Settings'
    'sechealthui' = 'Windows Security'; 'control' = 'Control Panel'; 'rundll32' = 'a Control Panel dialog'
    'credentialuibroker' = 'a Windows credential prompt'; 'msiexec' = 'a Windows installer'
    # editors with a built-in terminal
    'code' = 'VS Code (its built-in terminal runs commands)'; 'code - insiders' = 'VS Code (its built-in terminal runs commands)'
    'cursor' = 'Cursor (its built-in terminal runs commands)'; 'windsurf' = 'Windsurf (its built-in terminal runs commands)'
    'devenv' = 'Visual Studio (its built-in terminal runs commands)'
    'idea64' = 'IntelliJ IDEA (its built-in terminal runs commands)'; 'pycharm64' = 'PyCharm (its built-in terminal runs commands)'
    'webstorm64' = 'WebStorm (its built-in terminal runs commands)'; 'rider64' = 'Rider (its built-in terminal runs commands)'
    'clion64' = 'CLion (its built-in terminal runs commands)'; 'goland64' = 'GoLand (its built-in terminal runs commands)'
    'phpstorm64' = 'PhpStorm (its built-in terminal runs commands)'; 'rustrover64' = 'RustRover (its built-in terminal runs commands)'
    'studio64' = 'Android Studio (its built-in terminal runs commands)'
    'vscodium' = 'VSCodium (its built-in terminal runs commands)'
    # launchers - the Run box by another name (B2e review, 2026-09-30)
    'powertoys.powerlauncher' = 'PowerToys Run (it runs what is typed; ">" runs a shell command)'
    'microsoft.cmdpal.ui' = 'the PowerToys Command Palette (it runs what is typed)'
    'flow.launcher' = 'Flow Launcher (it runs what is typed)'; 'everything' = 'Everything (it opens and runs files)'
    # editors with a way to run commands
    'notepad++' = 'Notepad++ (its Run menu runs commands)'; 'gvim' = 'Vim (:! runs commands)'; 'vim' = 'Vim (:! runs commands)'
    'sublime_text' = 'Sublime Text (its console runs code)'; 'emacs' = 'Emacs (it runs commands)'; 'runemacs' = 'Emacs (it runs commands)'
    'pythonw' = 'a Python window (IDLE runs code)'
    # remote and virtual machines - input there reaches another computer's desktop
    'mstsc' = 'Remote Desktop'; 'vmconnect' = 'a Hyper-V virtual machine'; 'virtualboxvm' = 'a VirtualBox virtual machine'
    'mobaxterm' = 'MobaXterm (a remote shell)'; 'securecrt' = 'SecureCRT (a remote shell)'; 'termius' = 'Termius (a remote shell)'
}
$script:InputKeysCmds = @("ui_type", "send_key", "diagnose_type", "submit_message", "clear_focused_box")
$script:InputPidCmds = @("ui_click", "focus_message_box", "new_document", "uia_pump_probe", "controls_click")
$script:InputPointCmds = @("click_at", "right_click_at", "scroll_at")
$script:InputGuardedCmds = $script:InputKeysCmds + $script:InputPidCmds + $script:InputPointCmds + @("drag")

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class InputGuardNative {
    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }
    [DllImport("user32.dll")]
    public static extern IntPtr WindowFromPoint(POINT p);
    [DllImport("user32.dll")]
    public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool IsWindowEnabled(IntPtr hWnd);
}
'@ -Language CSharp

function Test-InputNumber($v) {
    $d = 0.0
    return ($null -ne $v) -and [double]::TryParse([string]$v, [ref]$d)
}

# Who owns this window: its top-level window, that window's process, and the
# process's start time (UTC ticks, as a string - JSON numbers lose precision).
function Get-InputWindowIdentity([IntPtr]$hwnd) {
    if ($hwnd -eq [IntPtr]::Zero) { return $null }
    $root = [InputGuardNative]::GetAncestor($hwnd, 2)   # GA_ROOT
    if ($root -ne [IntPtr]::Zero) { $hwnd = $root }
    $wpid = 0
    [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$wpid)
    $cls = New-Object System.Text.StringBuilder 256
    [void][InputGuardNative]::GetClassName($hwnd, $cls, 256)
    if ($cls.ToString() -eq 'ApplicationFrameWindow') {
        # A Store app's frame belongs to ApplicationFrameHost; the app itself owns
        # the CoreWindow inside it (Windows Settings, Calculator), so name that.
        $core = [InputGuardNative]::FindWindowEx($hwnd, [IntPtr]::Zero, 'Windows.UI.Core.CoreWindow', $null)
        if ($core -ne [IntPtr]::Zero) {
            $cpid = 0
            [void][NativeInput]::GetWindowThreadProcessId($core, [ref]$cpid)
            if ($cpid) { $wpid = $cpid }
        }
    }
    $ttl = New-Object System.Text.StringBuilder 512
    [void][NativeInput]::GetWindowText($hwnd, $ttl, 512)
    $name = $null
    $start = ''
    try {
        $proc = Get-Process -Id ([int]$wpid) -ErrorAction Stop
        $name = $proc.ProcessName
        try { $start = $proc.StartTime.ToUniversalTime().Ticks.ToString() } catch { }
    } catch { }
    return @{ hwnd = [int64]$hwnd; pid = [int]$wpid; start = $start; process = $name; className = $cls.ToString(); title = $ttl.ToString() }
}

function Get-InputPidIdentity($TargetPid) {
    $n = 0
    if (-not [int]::TryParse([string]$TargetPid, [ref]$n) -or $n -le 0) { return $null }
    try { $proc = Get-Process -Id $n -ErrorAction Stop } catch { return $null }
    if ($proc.MainWindowHandle -ne [IntPtr]::Zero) {
        # The window's identity, even when it names another pid: for an
        # ApplicationFrameHost frame it is the Store app inside (B2e review).
        $w = Get-InputWindowIdentity $proc.MainWindowHandle
        if ($w) { return $w }
    }
    $start = ''
    try { $start = $proc.StartTime.ToUniversalTime().Ticks.ToString() } catch { }
    return @{ hwnd = [int64]0; pid = $n; start = $start; process = $proc.ProcessName; className = ''; title = [string]$proc.MainWindowTitle }
}

function Get-InputPointIdentity($x, $y) {
    $pt = New-Object InputGuardNative+POINT
    $pt.X = [int][double]$x
    $pt.Y = [int][double]$y
    return Get-InputWindowIdentity ([InputGuardNative]::WindowFromPoint($pt))
}

# The windows this command would put input into, each with a role. An empty
# list means "not enough to act on" - the handler refuses it.
function Get-InputWindows($c) {
    $list = @()
    $name = [string]$c.cmd
    if ($script:InputPointCmds -contains $name) {
        if ((Test-InputNumber $c.x) -and (Test-InputNumber $c.y)) {
            $list += , @{ role = 'the window under the point'; window = (Get-InputPointIdentity $c.x $c.y) }
        }
    } elseif ($name -eq "drag") {
        if ((Test-InputNumber $c.x1) -and (Test-InputNumber $c.y1) -and (Test-InputNumber $c.x2) -and (Test-InputNumber $c.y2)) {
            $list += , @{ role = 'the window the drag starts in'; window = (Get-InputPointIdentity $c.x1 $c.y1) }
            $list += , @{ role = 'the window the drag ends in'; window = (Get-InputPointIdentity $c.x2 $c.y2) }
        }
    } elseif ($name -eq "controls_click" -and $null -ne $script:ControlSnapshot -and $null -ne $script:ControlSnapshot.window) {
        # Slice 2: the snapshot window is authoritative. Judging pid/hwnd from the
        # request would let a caller name an ordinary window in the request while
        # the handler clicks a command window from the snapshot.
        $snapHwnd = [IntPtr][int64]$script:ControlSnapshot.window.hwnd
        $list += , @{ role = 'the target window'; window = (Get-InputWindowIdentity $snapHwnd) }
    } elseif ($script:InputPidCmds -contains $name) {
        # The handler casts hwnd with [int], which reads "0x10" as 16 and "0" as no
        # handle, so this parses it the same way (B2e review: "0" and "0x10" used to
        # leave the list EMPTY and the command unjudged).
        $h = 0L
        try { if ($null -ne $c.hwnd -and [string]$c.hwnd -ne '') { $h = [int64]$c.hwnd } } catch { $h = 0L }
        if ($h -gt 0) {
            $list += , @{ role = 'the target window'; window = (Get-InputWindowIdentity ([IntPtr]$h)) }
        } elseif ($c.pid) {
            $list += , @{ role = 'the target window'; window = (Get-InputPidIdentity $c.pid) }
        } elseif ($name -eq "ui_click") {
            $list += , @{ role = 'the window with the keyboard'; window = (Get-InputWindowIdentity ([NativeInput]::GetForegroundWindow())) }
        }
    } elseif ($script:InputKeysCmds -contains $name) {
        $hasPayload = $true
        if ($name -eq "ui_type") { $hasPayload = [bool]$c.text }
        if ($name -eq "send_key") { $hasPayload = [bool]$c.key }
        if ($hasPayload) {
            # With a pid the handler brings that window forward (or refuses when the
            # caret is elsewhere), so the command is judged by it; where the keys
            # finally land is judged again at SendInput (Test-InputLandingAllowed).
            if ($c.pid) { $list += , @{ role = 'the target window'; window = (Get-InputPidIdentity $c.pid) } }
            else { $list += , @{ role = 'the window with the keyboard'; window = (Get-InputWindowIdentity ([NativeInput]::GetForegroundWindow())) } }
        }
    }
    return , $list
}

# 'own' | 'command' | 'unknown' | 'ordinary', with a plain-words reason.
function Get-InputWindowKind($w) {
    if ($null -eq $w -or -not $w.pid) { return @{ kind = 'unknown'; why = 'no window is there' } }
    if ($script:InputOwnPidSet.ContainsKey([int]$w.pid)) { return @{ kind = 'own'; why = 'it belongs to MYTHOS itself (pid ' + $w.pid + ')' } }
    if ([string]$w.title -cmatch $script:InputOwnTitleRe) { return @{ kind = 'own'; why = 'it is titled "' + $w.title + '", which is MYTHOS''s own window' } }
    if (-not $w.process) { return @{ kind = 'unknown'; why = 'the program that owns it (pid ' + $w.pid + ') cannot be named' } }
    $cls = [string]$w.className
    if ($cls -and $script:InputCommandClasses.ContainsKey($cls)) { return @{ kind = 'command'; why = $script:InputCommandClasses[$cls] } }
    $p = ([string]$w.process).ToLowerInvariant()
    if ($script:InputCommandProcesses.ContainsKey($p)) { return @{ kind = 'command'; why = $script:InputCommandProcesses[$p] } }
    return @{ kind = 'ordinary'; why = '' }
}

function Test-InputApproved($c, $w) {
    # Exactly "approved": PowerShell reads properties case-insensitively, and the
    # JS stamp strips only that spelling, so an "Approved" must count for nothing.
    $prop = $null
    if ($c -and $c.PSObject) { $prop = $c.PSObject.Properties | Where-Object { $_.Name -ceq 'approved' } | Select-Object -First 1 }
    foreach ($a in @($(if ($prop) { $prop.Value } else { @() }))) {
        if ($null -eq $a) { continue }
        $samePid = ([int]$a.pid -eq [int]$w.pid)
        $sameStart = ([string]$a.start -eq [string]$w.start)
        $aHwnd = 0L
        [void][int64]::TryParse([string]$a.hwnd, [ref]$aHwnd)
        $sameWindow = ($aHwnd -eq 0) -or ($aHwnd -eq [int64]$w.hwnd)
        if ($samePid -and $sameStart -and $sameWindow) { return $true }
    }
    return $false
}

function Get-InputDescription($w) {
    return ([string]$w.process + '.exe, "' + [string]$w.title + '"')
}

# $null when the command may run; otherwise the refusal, in plain words.
function Test-InputAllowed($c) {
    foreach ($entry in (Get-InputWindows $c)) {
        $w = $entry.window
        $k = Get-InputWindowKind $w
        if ($k.kind -eq 'own') {
            return ('Refused: ' + $entry.role + ' is MYTHOS''s own window - ' + $k.why + '. MYTHOS never types or clicks into itself; its prompts are the operator''s to answer.')
        }
        if ($k.kind -eq 'unknown') {
            return ('Refused: nothing was sent, because ' + $entry.role + ' could not be identified - ' + $k.why + '.')
        }
        if ($k.kind -eq 'command' -and -not (Test-InputApproved $c $w)) {
            return ('Refused: ' + $entry.role + ' is ' + (Get-InputDescription $w) + ' - ' + $k.why + '. Input there can run commands, so it needs the operator''s approval for this one call, for this exact window.')
        }
    }
    return $null
}

# RE-JUDGED AT SENDINPUT (B2e review, 2026-09-30). The gate above judges a command
# before its handler runs, but handlers take time and move focus themselves:
# ui_type clicks into an edit box and types character by character, new_document
# falls back to ctrl+n in whatever is in front. So every SendInput below first asks
# Test-InputLandingAllowed where THIS keystroke or click lands, and sends nothing
# when that window is MYTHOS's own, unidentifiable, or a command window this call
# was not approved for. The dispatcher then reports the refusal. The window last
# found allowed is remembered by handle for the rest of the command, so typing a
# long text is one lookup, not one per character. Outside a gated command (a
# media key) it allows. What remains is the instant between this check and the
# SendInput call on the next line.
$script:InputGateCmd = $null
$script:InputLandingRefusal = $null
$script:InputLandingOkHwnd = [IntPtr]::Zero

function Test-InputLandingAllowed($mode, $x, $y) {
    if ($null -eq $script:InputGateCmd) { return $true }
    if ($script:InputLandingRefusal) { return $false }
    try {
        if ($mode -eq 'keys') {
            $h = [NativeInput]::GetForegroundWindow()
            if ($h -ne [IntPtr]::Zero -and $h -eq $script:InputLandingOkHwnd) { return $true }
            $w = Get-InputWindowIdentity $h
            $role = 'the window with the keyboard'
        } else {
            $w = Get-InputPointIdentity $x $y
            $role = 'the window under the point'
        }
        $k = Get-InputWindowKind $w
        $why = $null
        if ($k.kind -eq 'own') { $why = 'Refused while sending: ' + $role + ' is MYTHOS''s own window - ' + $k.why + '. Nothing more was sent.' }
        elseif ($k.kind -eq 'unknown') { $why = 'Refused while sending: ' + $role + ' could not be identified - ' + $k.why + '. Nothing more was sent.' }
        elseif ($k.kind -eq 'command' -and -not (Test-InputApproved $script:InputGateCmd $w)) { $why = 'Refused while sending: ' + $role + ' is ' + (Get-InputDescription $w) + ' - ' + $k.why + ', which this call was not approved for. Nothing more was sent.' }
        if ($why) { $script:InputLandingRefusal = $why; return $false }
        if ($mode -eq 'keys') { $script:InputLandingOkHwnd = $h }
        return $true
    } catch {
        $script:InputLandingRefusal = 'Refused while sending: the input check itself failed (' + $_.Exception.Message + '), so nothing more was sent.'
        return $false
    }
}

# Read-only twin of the gate for the leash's prepare step: what would receive
# $target's input, and how each window is classified. Never acts.
function Handle-InputTarget($target) {
    if ($null -eq $target -or -not $target.cmd) { return 'input_target needs the command it should check.' }
    if (-not ($script:InputGuardedCmds -contains [string]$target.cmd)) { return ('input_target: "' + $target.cmd + '" is not an input command.') }
    $out = @()
    foreach ($entry in (Get-InputWindows $target)) {
        $w = $entry.window
        $k = Get-InputWindowKind $w
        $row = @{ role = $entry.role; kind = $k.kind; why = $k.why }
        if ($w) { foreach ($key in @('hwnd', 'pid', 'start', 'process', 'className', 'title')) { $row[$key] = $w[$key] } }
        $out += , $row
    }
    return @{ windows = $out }
}

# ---- Controls snapshot / numbered click (Slice 2, 2026-12-17) ----
# PORTED FROM OpenSky (https://github.com/saadkamal/opensky), MIT License,
# Copyright (c) 2026 Saad Kamal and Opensky contributors. Adapted from
# app/controls/windows.js: the bounded UIA walk (600 ms, 512 nodes, depth 32,
# at most 96 controls), the role allowlist, the hashed runtime-id identity, the
# FromPoint hit-test before recording and before acting, and the strict
# window/element revalidation at click time. MYTHOS runs a persistent
# PowerShell daemon and reuses Handle-UiClick's existing UIA pattern ladder for
# the invoke instead of OpenSky's spawn-per-request helper. Full notice:
# mythos/THIRD_PARTY_NOTICES.md.
$Script:CONTROL_SNAPSHOT_TTL_MS = 20000
$Script:CONTROL_SNAPSHOT_TIME_BUDGET_MS = 600
$Script:CONTROL_SNAPSHOT_NODE_BUDGET = 512
$Script:CONTROL_SNAPSHOT_MAX_DEPTH = 32
$Script:CONTROL_SNAPSHOT_MAX_CONTROLS = 96
$Script:CONTROL_SNAPSHOT_MAX_NAME = 96
$Script:ControlSnapshot = $null
$Script:ControlSnapshotHash = [System.Security.Cryptography.SHA256]::Create()

function Get-ControlSnapshotToken($Element, $ProcId) {
    try {
        $rid = $Element.GetRuntimeId()
        if ($null -eq $rid -or $rid.Count -eq 0) { return $null }
        $owner = $ProcId
        if ($null -eq $owner) { $owner = [int]$Element.Current.ProcessId }
        $payload = ([string]$owner) + ':' + ($rid -join '.')
        $bytes = $Script:ControlSnapshotHash.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($payload))
        return [System.BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    } catch { return $null }
}

function Get-ControlSnapshotRoleName($Element, $UseCached) {
    $t = ''
    try {
        if ($UseCached) { $t = [string]$Element.Cached.ControlType.ProgrammaticName }
        else { $t = [string]$Element.Current.ControlType.ProgrammaticName }
    } catch { return $null }
    if ($t -eq 'ControlType.Button') {
        $toggle = $false
        try { $toggle = [bool]$Element.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsTogglePatternAvailableProperty) } catch { $toggle = $false }
        if ($toggle) { return 'switch' }
        return 'button'
    }
    if ($t -eq 'ControlType.Hyperlink') { return 'link' }
    if ($t -eq 'ControlType.TabItem') { return 'tab' }
    if ($t -eq 'ControlType.CheckBox') { return 'checkbox' }
    if ($t -eq 'ControlType.RadioButton') { return 'radio' }
    if ($t -eq 'ControlType.MenuItem') { return 'menuitem' }
    return $null
}

function Find-ControlSnapshotHit($X, $Y, $Hwnd) {
    try {
        $hwndPtr = [IntPtr][int64]$Hwnd
        if ($hwndPtr -eq [IntPtr]::Zero) { return $null }
        $pt = New-Object InputGuardNative+POINT
        $pt.X = [int]$X
        $pt.Y = [int]$Y
        $hitHwnd = [InputGuardNative]::WindowFromPoint($pt)
        if ($hitHwnd -eq [IntPtr]::Zero) { return $null }
        if ([InputGuardNative]::GetAncestor($hitHwnd, 2) -ne $hwndPtr) { return $null }
        $ptW = New-Object System.Windows.Point(([double]$X), ([double]$Y))
        $el = [System.Windows.Automation.AutomationElement]::FromPoint($ptW)
        if ($null -eq $el) { return $null }
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        for ($i = 0; $i -lt 4 -and $null -ne $el; $i++) {
            $t = [string]$el.Current.ControlType.ProgrammaticName
            if ($t -ne 'ControlType.Text' -and $t -ne 'ControlType.Image') { return $el }
            $el = $walker.GetParent($el)
        }
        return $null
    } catch { return $null }
}

function New-ControlSnapshotCache {
    $cache = New-Object System.Windows.Automation.CacheRequest
    $A = [System.Windows.Automation.AutomationElement]
    foreach ($p in @($A::ControlTypeProperty, $A::ProcessIdProperty, $A::IsPasswordProperty, $A::IsOffscreenProperty, $A::IsEnabledProperty, $A::BoundingRectangleProperty)) {
        [void]$cache.Add($p)
    }
    return $cache
}

function Read-ControlSnapshotControl($Element, $Role, $State) {
    try {
        $rect = $Element.Cached.BoundingRectangle
        if ($null -eq $rect -or $rect.IsEmpty -or $rect.Width -lt 1 -or $rect.Height -lt 1) { return $null }
        $bounds = Get-RectBounds $rect
        if ($bounds.width -lt 1 -or $bounds.height -lt 1) { return $null }
        $cx = [int][Math]::Floor($rect.X + $rect.Width / 2)
        $cy = [int][Math]::Floor($rect.Y + $rect.Height / 2)
        $hit = Find-ControlSnapshotHit $cx $cy $State.hwnd
        if ($null -eq $hit) { return $null }
        if (-not [System.Windows.Automation.Automation]::Compare($Element, $hit)) { return $null }
        $name = [string]$Element.Current.Name
        if ([string]::IsNullOrWhiteSpace($name) -or $name.Length -gt $Script:CONTROL_SNAPSHOT_MAX_NAME) { return $null }
        $procId = [int]$Element.Cached.ProcessId
        $token = Get-ControlSnapshotToken $Element $procId
        if (-not $token) { return $null }
        return @{ index = 0; token = $token; role = $Role; name = $name; rect = $bounds; cx = $cx; cy = $cy }
    } catch { return $null }
}

function Test-ControlSnapshotDone($State) {
    if ($State.controls.Count -ge $Script:CONTROL_SNAPSHOT_MAX_CONTROLS) { $State.limitedBy = 'controls'; return $true }
    if ($State.visited -ge $Script:CONTROL_SNAPSHOT_NODE_BUDGET) { $State.limitedBy = 'nodes'; return $true }
    if ($State.clock.ElapsedMilliseconds -ge $Script:CONTROL_SNAPSHOT_TIME_BUDGET_MS) { $State.limitedBy = 'time'; return $true }
    return $false
}

function Walk-ControlSnapshotNodes($Element, $Depth, $State) {
    if ($Depth -ge $Script:CONTROL_SNAPSHOT_MAX_DEPTH) {
        try {
            $probe = $State.walker.GetFirstChild($Element, $State.cache)
            if ($null -ne $probe) { $State.limitedBy = 'depth' }
        } catch { }
        return
    }
    if (Test-ControlSnapshotDone $State) { return }
    $node = $null
    try { $node = $State.walker.GetFirstChild($Element, $State.cache) } catch { return }
    while ($null -ne $node) {
        if (Test-ControlSnapshotDone $State) { return }
        $State.visited = $State.visited + 1
        $allowed = $false
        try {
            $info = $node.Cached
            $t = [string]$info.ControlType.ProgrammaticName
            $procId = [int]$info.ProcessId
            # Slice 2 live probe on Calculator + Notepad: modern WinUI/XAML apps
            # nest their whole content under a child ControlType.Window, and
            # Chromium does the same for the web-content surface. Skipping the
            # Window subtree (OpenSky's rule on a flat app window) returned 0-3
            # controls; recurse through Window nodes, which RoleName still
            # never records, while Edit/ComboBox/Spinner stay subtree stops.
            $allowed = ($procId -gt 0) -and ($procId -ne $PID) -and (-not $State.ownPids.ContainsKey($procId)) -and
                ([bool]$info.IsEnabled) -and (-not [bool]$info.IsPassword) -and (-not [bool]$info.IsOffscreen) -and
                ($t -ne 'ControlType.Edit') -and ($t -ne 'ControlType.ComboBox') -and ($t -ne 'ControlType.Spinner')
        } catch { $allowed = $false }
        if ($allowed) {
            $role = Get-ControlSnapshotRoleName $node $true
            if ($null -ne $role) {
                $row = Read-ControlSnapshotControl $node $role $State
                if ($null -ne $row) {
                    $row.index = $State.controls.Count + 1
                    [void]$State.controls.Add($row)
                }
            }
            Walk-ControlSnapshotNodes $node ($Depth + 1) $State
        }
        if (Test-ControlSnapshotDone $State) { return }
        try { $node = $State.walker.GetNextSibling($node, $State.cache) } catch { return }
    }
}

function Resolve-ControlSnapshotWindow($TargetPid, $Hwnd) {
    $pidInt = 0
    $hwndPtr = [IntPtr]::Zero
    if ($null -ne $TargetPid -and [string]$TargetPid -ne '') {
        if (-not [int]::TryParse([string]$TargetPid, [ref]$pidInt) -or $pidInt -le 0) {
            return @{ error = 'controls_snapshot: pid must be a positive integer.' }
        }
    }
    if ($null -ne $Hwnd -and [string]$Hwnd -ne '') {
        $h = 0L
        if (-not [int64]::TryParse([string]$Hwnd, [ref]$h) -or $h -le 0) {
            return @{ error = 'controls_snapshot: hwnd must be a positive number.' }
        }
        $hwndPtr = [IntPtr]$h
    }
    $windowEl = $null
    if ($pidInt -gt 0) {
        $found = Find-UIAWindow $pidInt $Hwnd
        if ($found.error) { return @{ error = ('controls_snapshot: ' + $found.error) } }
        $windowEl = $found.element
        if ($hwndPtr -eq [IntPtr]::Zero) {
            $native = 0
            try { $native = [int64]$windowEl.Current.NativeWindowHandle } catch { $native = 0 }
            if ($native -le 0) { return @{ error = 'controls_snapshot: that window has no native handle.' } }
            $hwndPtr = [IntPtr]$native
        }
    } else {
        if ($hwndPtr -eq [IntPtr]::Zero) {
            $hwndPtr = [NativeInput]::GetForegroundWindow()
            if ($hwndPtr -eq [IntPtr]::Zero) {
                return @{ error = 'controls_snapshot: no foreground window - open the window you want listed, or pass pid or hwnd.' }
            }
        }
        $ownerPid = 0
        [void][NativeInput]::GetWindowThreadProcessId($hwndPtr, [ref]$ownerPid)
        if ($ownerPid -le 0) { return @{ error = 'controls_snapshot: the window could not be identified (no process owns it).' } }
        $pidInt = [int]$ownerPid
        $found = Find-UIAWindow $pidInt ([string][int64]$hwndPtr)
        if ($found.error) { return @{ error = ('controls_snapshot: ' + $found.error) } }
        $windowEl = $found.element
    }
    $identity = Get-InputWindowIdentity $hwndPtr
    if ($null -eq $identity) { return @{ error = 'controls_snapshot: the window could not be identified.' } }
    $kind = Get-InputWindowKind $identity
    if ($kind.kind -eq 'own') {
        return @{ error = ('controls_snapshot: ' + $kind.why + '. MYTHOS never lists or clicks its own window; its prompts are the operator''s to answer.') }
    }
    if ($kind.kind -eq 'unknown') {
        return @{ error = ('controls_snapshot: the window could not be identified (' + $kind.why + ').') }
    }
    return @{
        element = $windowEl
        hwnd = $hwndPtr
        hwndNum = [int64]$hwndPtr
        uiaPid = $pidInt
        pid = [int]$identity.pid
        title = [string]$identity.title
        process = [string]$identity.process
    }
}

function Handle-ControlsSnapshot($TargetPid, $Hwnd) {
    $win = Resolve-ControlSnapshotWindow $TargetPid $Hwnd
    if ($win.error) { return $win.error }
    $state = @{
        walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        cache = New-ControlSnapshotCache
        hwnd = $win.hwnd
        ownPids = $Script:InputOwnPidSet
        visited = 0
        controls = (New-Object System.Collections.ArrayList)
        clock = [System.Diagnostics.Stopwatch]::StartNew()
        limitedBy = $null
    }
    Walk-ControlSnapshotNodes $win.element 0 $state
    # Chromium/Electron build their accessibility tree LAZILY on the first UIA
    # query (the same reason Read-FocusedElementText retries once). Measured on
    # Brave 2026-12-17: a cold first walk returned 19/52 nodes (time-limited or
    # chrome only) in 450 ms; the next walk returned the page's controls in
    # ~205 ms. Two cases need one extra pass (at most two passes total):
    #  - the first pass finished cleanly with time left -> re-walk the now-warmed
    #    tree inside the SAME 600 ms budget;
    #  - the first pass hit the TIME limit (a lazy provider mid-build) -> retry
    #    once with a fresh 600 ms budget, so an honest cold-Chromium snapshot is
    #    not permanently truncated. Total wall clock is bounded at two budgets.
    if ($null -eq $state.limitedBy -and $state.clock.ElapsedMilliseconds -lt ($Script:CONTROL_SNAPSHOT_TIME_BUDGET_MS - 80)) {
        $state.visited = 0
        $state.controls = (New-Object System.Collections.ArrayList)
        Walk-ControlSnapshotNodes $win.element 0 $state
    } elseif ($state.limitedBy -eq 'time') {
        $state.clock = [System.Diagnostics.Stopwatch]::StartNew()
        $state.visited = 0
        $state.controls = (New-Object System.Collections.ArrayList)
        $state.limitedBy = $null
        Walk-ControlSnapshotNodes $win.element 0 $state
    }
    $public = New-Object System.Collections.ArrayList
    foreach ($row in $state.controls) {
        [void]$public.Add(@{ index = $row.index; token = $row.token; role = $row.role; name = $row.name; rect = $row.rect })
    }
    $snapId = [guid]::NewGuid().ToString('N')
    $snap = @{
        id = $snapId
        clock = [System.Diagnostics.Stopwatch]::StartNew()
        ttlMs = $Script:CONTROL_SNAPSHOT_TTL_MS
        window = @{ pid = $win.pid; uiaPid = $win.uiaPid; hwnd = $win.hwndNum; title = $win.title; process = $win.process }
        controls = @($state.controls)
    }
    $Script:ControlSnapshot = $snap
    return @{
        snapshot = $snapId
        window = @{ pid = $win.pid; hwnd = $win.hwndNum; title = $win.title }
        controls = @($public)
        count = $public.Count
        visited = [int]$state.visited
        truncated = [bool]($null -ne $state.limitedBy)
        limitedBy = $state.limitedBy
        ttlMs = $Script:CONTROL_SNAPSHOT_TTL_MS
    }
}

function Test-ControlSnapshotWindowActive($Win) {
    try {
        if ($null -eq $Win) { return $false }
        $hwnd = [IntPtr][int64]$Win.hwnd
        if ($hwnd -eq [IntPtr]::Zero) { return $false }
        if ([NativeInput]::GetForegroundWindow() -ne $hwnd) { return $false }
        $owner = 0
        [void][NativeInput]::GetWindowThreadProcessId($hwnd, [ref]$owner)
        if ([int]$owner -ne [int]$Win.uiaPid) { return $false }
        if (-not [InputGuardNative]::IsWindowVisible($hwnd)) { return $false }
        if (-not [InputGuardNative]::IsWindowEnabled($hwnd)) { return $false }
        if ([NativeInput]::IsIconic($hwnd)) { return $false }
        return $true
    } catch { return $false }
}

function Read-ControlSnapshotFresh($Element) {
    try {
        $role = Get-ControlSnapshotRoleName $Element $false
        if ($null -eq $role) { return $null }
        $rect = $Element.Current.BoundingRectangle
        if ($null -eq $rect -or $rect.IsEmpty -or $rect.Width -lt 1 -or $rect.Height -lt 1) { return $null }
        $bounds = Get-RectBounds $rect
        if ($bounds.width -lt 1 -or $bounds.height -lt 1) { return $null }
        $name = [string]$Element.Current.Name
        if ([string]::IsNullOrWhiteSpace($name) -or $name.Length -gt $Script:CONTROL_SNAPSHOT_MAX_NAME) { return $null }
        $procId = [int]$Element.Current.ProcessId
        $token = Get-ControlSnapshotToken $Element $procId
        if (-not $token) { return $null }
        $enabled = $false
        try { $enabled = [bool]$Element.Current.IsEnabled } catch { $enabled = $false }
        return @{ token = $token; role = $role; name = $name; rect = $bounds; enabled = $enabled }
    } catch { return $null }
}

function Handle-ControlsClick($SnapshotId, $Index, $Token, $TargetPid, $Hwnd) {
    if ($null -eq $SnapshotId -or [string]$SnapshotId -eq '') {
        return 'controls_click: snapshot is required - call desktop_controls first.'
    }
    $idx = 0
    if (-not [int]::TryParse([string]$Index, [ref]$idx) -or $idx -lt 1) {
        return 'index-out-of-range: controls_click index must be a positive integer from the desktop_controls list.'
    }
    if ($null -eq $Token -or ([string]$Token) -cnotmatch '^[a-f0-9]{64}$') {
        return 'token-mismatch: controls_click needs the 64-character lowercase token for the control in this snapshot - call desktop_controls again.'
    }
    $snap = $Script:ControlSnapshot
    if ($null -eq $snap -or [string]$snap.id -cne [string]$SnapshotId) {
        return ('stale-snapshot: snapshot ' + [string]$SnapshotId + ' is no longer the current snapshot - a newer snapshot replaced it or it was already used. Call desktop_controls again.')
    }
    if ($snap.clock.ElapsedMilliseconds -ge $snap.ttlMs) {
        $Script:ControlSnapshot = $null
        return ('stale-snapshot: snapshot ' + [string]$SnapshotId + ' expired after ' + [string]$snap.ttlMs + ' ms. Call desktop_controls again.')
    }
    if ($idx -gt $snap.controls.Count) {
        return ('index-out-of-range: control ' + $idx + ' is not in this snapshot (' + $snap.controls.Count + ' controls). Call desktop_controls again.')
    }
    $ctrl = $snap.controls[$idx - 1]
    if ([string]$ctrl.token -cne [string]$Token) {
        return ('token-mismatch: the token does not match control ' + $idx + ' in this snapshot - nothing was clicked. Call desktop_controls again.')
    }
    $window = $snap.window
    if ($null -ne $TargetPid -and [string]$TargetPid -ne '' -and [int]$TargetPid -ne [int]$window.pid) {
        return 'window-changed: controls_click was sent for a different pid than the snapshot window - nothing was clicked. Call desktop_controls again.'
    }
    if ($null -ne $Hwnd -and [string]$Hwnd -ne '' -and [int64]$Hwnd -ne [int64]$window.hwnd) {
        return 'window-changed: controls_click was sent for a different window than the snapshot window - nothing was clicked. Call desktop_controls again.'
    }
    if (-not (Test-ControlSnapshotWindowActive $window)) {
        return 'window-changed: the snapshot window is no longer the active foreground window (or it was closed or minimized). Bring it to the front and call desktop_controls again.'
    }
    $hit = Find-ControlSnapshotHit $ctrl.cx $ctrl.cy $window.hwnd
    if ($null -eq $hit) {
        return ('control-changed: control ' + $idx + ' ("' + $ctrl.name + '") is no longer at its snapshot position (the layout changed or it is covered). Call desktop_controls again.')
    }
    $fresh = Read-ControlSnapshotFresh $hit
    if ($null -eq $fresh -or $fresh.token -cne $ctrl.token -or $fresh.role -cne $ctrl.role -or $fresh.name -cne $ctrl.name -or
        [int]$fresh.rect.x -ne [int]$ctrl.rect.x -or [int]$fresh.rect.y -ne [int]$ctrl.rect.y -or
        [int]$fresh.rect.width -ne [int]$ctrl.rect.width -or [int]$fresh.rect.height -ne [int]$ctrl.rect.height) {
        return ('control-changed: the control at index ' + $idx + ' is not the same control any more - nothing was clicked. Call desktop_controls again.')
    }
    if (-not $fresh.enabled) {
        return ('control-disabled: control ' + $idx + ' ("' + $ctrl.name + '") is now disabled - nothing was clicked.')
    }
    # Consume the snapshot BEFORE the invoke (OpenSky numbers.js clear(true) before
    # acting): one numbered list cannot be clicked twice, and a later click must
    # re-read the window.
    $Script:ControlSnapshot = $null
    $clicked = Handle-UiClick $window.uiaPid $null $null $null $window.hwnd $hit
    if ($clicked -is [string]) { return $clicked }
    $out = @{
        clicked = $true
        invoked = [bool]$clicked.invoked
        mechanism = $clicked.mechanism
        snapshot = [string]$SnapshotId
        index = $idx
        role = [string]$ctrl.role
        name = [string]$ctrl.name
        window = @{ pid = [int]$window.pid; hwnd = [int64]$window.hwnd; title = [string]$window.title }
    }
    if ($clicked.ContainsKey('oracle')) { $out.oracle = $clicked.oracle }
    if ($clicked.ContainsKey('mechanismsTried')) { $out.mechanismsTried = $clicked.mechanismsTried }
    if ($clicked.ContainsKey('matchedName')) { $out.matchedName = $clicked.matchedName }
    return $out
}

# Read JSON lines from stdin, process, write JSON lines to stdout
$reader = [Console]::In

while ($true) {
    $line = $reader.ReadLine()
    if ($null -eq $line) { break }  # EOF / stdin closed

    $line = $line.Trim()
    if ($line.Length -eq 0) { continue }

    $cmd = $null
    $script:CurrentCmdId = $null
    try {
        $cmd = ConvertFrom-Json -InputObject $line -ErrorAction Stop
    } catch {
        Write-Response $false ('Invalid JSON: ' + $_.Exception.Message)
        continue
    }

    # Correlation id from the Node parent (see Write-Response). Optional field.
    if ($null -ne $cmd.id) { $script:CurrentCmdId = $cmd.id }

    $command = $cmd.cmd
    if (-not $command) {
        Write-Response $false 'Missing "cmd" field.'
        continue
    }
    # B2e review: a list here would skip the gate (-contains is false) while the
    # switch below runs EVERY arm that matches, so the name must be one string.
    if ($command -isnot [string]) {
        Write-Response $false 'The "cmd" field must be one command name.'
        continue
    }

    $result = $null
    $err = $null

    # B2e input gate ("Input gate" above): decided before any handler runs. An
    # error inside the check refuses; it never lets the input through.
    if ($script:InputGuardedCmds -contains $command) {
        $inputRefusal = $null
        try { $inputRefusal = Test-InputAllowed $cmd } catch { $inputRefusal = ('Refused: the input check itself failed (' + $_.Exception.Message + '), so nothing was sent.') }
        if ($inputRefusal) { Write-Response $false $inputRefusal; continue }
        $script:InputGateCmd = $cmd
    } else {
        $script:InputGateCmd = $null
    }
    $script:InputLandingRefusal = $null
    $script:InputLandingOkHwnd = [IntPtr]::Zero

    switch ($command) {
        'ping' {
            $result = @{ pong = $true; pid = $PID; timestamp = (Get-Date -Format 'o') }
        }
        # BUG-274 W2. Read-only: reports this host's own interaction context so a
        # spawned run can be DIFFED against a standalone one. Takes no target and
        # touches no window, so it is safe to call at any time; it is a diagnostic,
        # not a capability, and is deliberately absent from the leash's action
        # vocabulary. Never returns a bare string, so the dispatcher's
        # string-is-failure guard is not needed here.
        'uia_context' {
            $result = Handle-UiaContext
        }
        # BUG-274 W2, the last untested axis. Runs the SAME Expand call on the SAME
        # control four ways, changing only whether the calling thread pumps its
        # message queue, and reads the ORIGINAL failure signature (do Save/Save As
        # appear?) as the oracle. Unlike uia_context this is a controlled experiment
        # rather than an environment diff, so a difference here IS a cause.
        # Takes an explicit pid so it can never wander onto whatever has focus.
        'uia_pump_probe' {
            $result = Handle-UiaPumpProbe $cmd.pid
            # Same string-is-failure guard every other handler has: without it a
            # 'requires a pid' string would ship as ok:true with the failure text as
            # the payload - the exact shape this bug is about.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'resolve_app' {
            # B2a: read-only. Answers what a name resolves to; never starts anything.
            $result = Resolve-LaunchTarget $cmd.name
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'open_uri' {
            $result = Handle-OpenUri $cmd.uri
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'launch_app' {
            $result = Handle-LaunchApp $cmd.name $cmd.target
            # FIX 4: this case was missing the string-result-is-failure guard
            # every other handler below already has - a genuine "Failed to
            # launch..." string (including FIX 4's new honest failure) shipped
            # as {ok:true, result:"<failure text>"} instead of ok:false.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'show_desktop' {
            $result = Handle-ShowDesktop
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'list_windows' {
            $result = Handle-ListWindows
        }
        'active_window' {
            $result = Handle-ActiveWindow
        }
        'focus_window' {
            $result = Handle-FocusWindow $cmd.pid
            # Same P0-2-class dispatcher guard: Handle-FocusWindow now (FIX 2)
            # returns an honest failure string when the foreground-lock blocks
            # it, which must reach the caller as ok:false, not silently succeed.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'close_window' {
            $result = Handle-CloseWindow $cmd.pid
        }
        'move_window' {
            $result = Handle-MoveWindow $cmd.pid $cmd.x $cmd.y $cmd.width $cmd.height
        }
        'snap_window' {
            $result = Handle-SnapWindow $cmd.pid $cmd.position
        }
        'scroll_at' {
            $result = Handle-ScrollAt $cmd.x $cmd.y $cmd.amount $cmd.direction
        }
        'right_click_at' {
            $result = Handle-RightClickAt $cmd.x $cmd.y
        }
        'drag' {
            $result = Handle-Drag $cmd.x1 $cmd.y1 $cmd.x2 $cmd.y2
        }
        'media_key' {
            $result = Handle-MediaKey $cmd.key
            # REMEDIATION P0-2: the dispatch loop's final gate below only sets
            # ok:false from $err (unknown-command) or a null $result - every
            # Handle-* function's own bare-string failure (this file's
            # established convention: string = failure, hashtable = success)
            # otherwise fell through as {ok:true, result:"<failure text>"}.
            # This silently defeated Handle-MediaKey's own honest zero-
            # SendInput failure (BUG-042). Route a string result to $err.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'get_volume' {
            $result = Handle-GetVolume
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'set_volume' {
            $result = Handle-SetVolume $cmd.level
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'set_app_volume' {
            $result = Handle-SetAppVolume $cmd.name $cmd.pid $cmd.level
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'get_app_volume' {
            $result = Handle-GetAppVolume $cmd.name $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'set_app_mute' {
            $result = Handle-SetAppMute $cmd.name $cmd.pid $cmd.mute
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'screen_look' {
            $result = Handle-ScreenLook $cmd.query
        }
        'ui_elements' {
            $result = Handle-UiElements $cmd.pid $cmd.depth $cmd.hwnd
        }
        'ui_click' {
            $result = Handle-UiClick $cmd.pid $cmd.elementPath $cmd.name $cmd.automationId $cmd.hwnd
            # Reliability audit: Handle-UiClick returns a bare 'Click failed: ...'
            # string on arg-validation/resolution failure. Without this guard it
            # shipped as ok:true (danger:true, physically acts on the desktop)
            # AND silently defeated delegateWithRetry's retry-on-failure loop.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'ui_type' {
            $result = Handle-UiType $cmd.text $cmd.pid $cmd.elementPath
            # REMEDIATION P0-2: same dispatcher defect as media_key above -
            # without this, Handle-UiType's zero-SendInput honest failure (and
            # its plain arg-validation failures) always shipped as ok:true,
            # and from-pc.js's foregroundThenRetry (which only retries on
            # !ok) never actually engaged.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'send_key' {
            # pid is optional and new (2026-08-02): it enables the caret-owner guard, so
            # a keystroke aimed at one app can no longer land in another. Omitted pid
            # keeps the old "send to whatever has focus" contract.
            $result = Handle-SendKey $cmd.key $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'diagnose_type' {
            $result = Handle-DiagnoseType $cmd.text $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'input_target' {
            # B2e: read-only - which windows would receive this input, and how each
            # is classified. The leash builds its approval prompt from this.
            $result = Handle-InputTarget $cmd.target
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'get_foreground_window' {
            $result = Handle-GetForegroundWindow
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'focus_message_box' {
            $result = Handle-FocusMessageBox $cmd.pid $cmd.role
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'new_document' {
            $result = Handle-NewDocument $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'read_compose_box' {
            $result = Handle-ReadComposeBox $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'submit_message' {
            $result = Handle-SubmitMessage $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'clear_focused_box' {
            $result = Handle-ClearFocusedBox $cmd.pid $cmd.count
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'click_at' {
            $result = Handle-ClickAt $cmd.x $cmd.y
            # Same guard as ui_click above - Handle-ClickAt's own 'Click failed: ...'
            # string must reach the caller as ok:false, not a false success.
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'controls_snapshot' {
            $result = Handle-ControlsSnapshot $cmd.pid $cmd.hwnd
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'controls_click' {
            $result = Handle-ControlsClick $cmd.snapshot $cmd.index $cmd.token $cmd.pid $cmd.hwnd
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'media_status' {
            $result = Handle-MediaStatus
        }
        'write_note' {
            $result = Handle-WriteNote $cmd.text $cmd.title
        }
        'screen_read_text' {
            # BUG-108: pid is optional - absent means the whole desktop, as before.
            $result = Handle-ScreenReadText $cmd.pid
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'get_clipboard' {
            $result = Handle-GetClipboard
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'set_clipboard' {
            $result = Handle-SetClipboard $cmd.text
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        'set_wallpaper' {
            $result = Handle-SetWallpaper $cmd.path
            if ($result -is [string]) { $err = $result; $result = $null }
        }
        default {
            $err = ('Unknown command: ' + $command)
        }
    }

    # CONVENTION GATE (hoisted 2026-08-14, BUG-223). "string = failure,
    # hashtable = success" is this file's stated convention, but it was enforced
    # per-case: ~24 of the 42 dispatcher arms carry their own copy of this line,
    # each added reactively after a bug proved that arm was missing it (see the
    # comments on launch_app FIX 4, media_key P0-2, ui_click, ui_type, click_at).
    #
    # close_window never got one. Handle-CloseWindow was made honest in BUG-103 -
    # it returns a STRING when the window is still open, and its own comment says
    # "Returning a STRING is how this file reports an honest failure" - but with
    # no guard on its arm, that honest failure shipped as
    # {ok:true, result:"<...did not close... Nothing was closed...>"}. Live on
    # 2026-08-14: the audit recorded outcome "ok" while the result text said the
    # window was still open. from-pc.js's Node backstop missed it too, because it
    # still tests for the pre-BUG-103 hashtable shape (result.closed === false).
    #
    # Enforcing it once, here, is the fix - a 25th copy would leave the next
    # unguarded arm to be found by the next incident. This also closes the same
    # latent hole in move_window, snap_window, scroll_at, right_click_at, drag,
    # screen_look, ui_elements and write_note, whose string returns are ALL
    # failure messages (audited 2026-08-14; list_windows/active_window/
    # media_status return no strings at all, so they are unaffected).
    # The per-arm copies are left in place: they run first and become no-ops, and
    # each one documents the incident that put it there.
    if ($null -eq $err -and $result -is [string]) { $err = $result; $result = $null }

    # A keystroke or click refused at SendInput (Test-InputLandingAllowed) is the
    # answer, whatever the handler made of the injected-event count.
    if ($script:InputLandingRefusal) { $err = $script:InputLandingRefusal; $result = $null }
    $script:InputGateCmd = $null
    $script:InputLandingRefusal = $null

    if ($err) {
        Write-Response $false $err
    } elseif ($null -eq $result) {
        Write-Response $false "Command '$command' returned no result (handler may have thrown)."
    } else {
        Write-Response $true $result
    }
}
