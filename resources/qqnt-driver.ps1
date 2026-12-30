# qqnt-driver.ps1 - Line-oriented JSON worker that drives the QQNT (Electron) client through
# Windows UI Automation, without ever touching the real keyboard or mouse and without bringing
# the QQ window to the foreground.
#
# Protocol: one JSON object per line on stdin -> one JSON object per line on stdout.
#   {"id":1,"cmd":"hello"}                      -> window / chat / self info
#   {"id":2,"cmd":"read","limit":40}            -> current timeline of the open chat (stable=false
#                                                  when the chat changed while the list was read)
#   {"id":3,"cmd":"send","text":"...","target":"<chat name>","chatType":"group|private",
#    "self":"<account nick>","hwnd":123,"pid":456}
#        -> verify the live window/account/target, type text as GBK bytes, verify the editor against
#           what GBK actually produces, then Enter. Returns a structured result:
#           delivery = sent|uncertain|not_sent, submitted, encodeReplaced, confirmed, code, error...
#   {"id":4,"cmd":"quit"}                       -> exits (removes its own lock file)
# The lock file is JSON: {pid, startedAt, exe, driver}; the Node side verifies process identity
# before ever terminating a driver PID.
#
# Hard-won details encoded below:
#  * WM_CHAR must be fed the GBK (CP936) BYTES of the text, one message per byte; feeding UTF-16
#    code units makes QQ insert mojibake.
#  * Recent NTQQ builds ignore a synthetic WM_LBUTTONDOWN/UP when another program is foreground.
#    Sending WM_ACTIVATE(WA_ACTIVE) directly to the QQ main window makes Chromium focus the editor
#    without changing the real OS foreground window; the click then positions the caret as before.
#    At the end of a background send WM_ACTIVATE(WA_INACTIVE) gives the temporary focus back.
#  * Enter is delivered as WM_KEYDOWN/WM_KEYUP VK_RETURN; the on-screen send button stays disabled
#    for synthetic input and must be ignored.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding($false)

Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -Namespace QqD -Name Native -MemberDefinition @'
public delegate bool EnumProc(System.IntPtr h, System.IntPtr p);
[DllImport("user32.dll")] public static extern bool EnumChildWindows(System.IntPtr parent, EnumProc cb, System.IntPtr p);
[DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, System.IntPtr p);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("user32.dll")] public static extern bool GetKeyboardState(byte[] lpKeyState);
[DllImport("user32.dll")] public static extern bool SetKeyboardState(byte[] lpKeyState);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder sb, int n);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern int GetClassName(System.IntPtr h, System.Text.StringBuilder sb, int n);
[DllImport("user32.dll")] public static extern System.IntPtr SendMessage(System.IntPtr h, uint msg, System.IntPtr w, System.IntPtr l);
[DllImport("user32.dll")] public static extern uint MapVirtualKey(uint code, uint mapType);
[DllImport("user32.dll")] public static extern bool ScreenToClient(System.IntPtr h, ref POINT p);
[DllImport("user32.dll")] public static extern System.IntPtr WindowFromPoint(POINT p);
[DllImport("user32.dll")] public static extern bool IsWindow(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsIconic(System.IntPtr h);
[DllImport("user32.dll")] public static extern bool IsWindowVisible(System.IntPtr h);
[StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
public static System.IntPtr MakeLParam(int x, int y) { return (System.IntPtr)((y << 16) | (x & 0xFFFF)); }
[DllImport("user32.dll")] public static extern bool PrintWindow(System.IntPtr h, System.IntPtr hdc, uint flags);
[DllImport("user32.dll")] public static extern bool GetWindowRect(System.IntPtr h, out RECT rect);
[DllImport("user32.dll")] public static extern bool SetWindowPos(System.IntPtr h, System.IntPtr after, int x, int y, int cx, int cy, uint flags);
[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
[DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(System.IntPtr h);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
'@
Add-Type -AssemblyName System.Drawing

# DPI awareness. UI Automation reports PHYSICAL pixels while Win32 (GetWindowRect, ScreenToClient)
# virtualises them for a DPI-unaware process. This driver mixes both, so on a 125% or 150% display
# every click and every crop was off by the scale factor. Declaring per-monitor-v2 awareness keeps
# both APIs in one coordinate space; at 100% it changes nothing.
$script:DpiAware = $false
try {
    $script:DpiAware = [QqD.Native]::SetProcessDpiAwarenessContext([System.IntPtr](-4))
} catch { $script:DpiAware = $false }
if (-not $script:DpiAware) {
    try { $script:DpiAware = [QqD.Native]::SetProcessDPIAware() } catch { $script:DpiAware = $false }
}

# Perceptual fingerprinting for stickers.
# The real collection lives in QQ's emoji folder as full-size JPGs whose file name already is the
# MD5 of the bytes; the panel only renders 58x58 thumbnails and clips the rows that straddle the
# scroll viewport. Hashing the trimmed artwork of both sides lets us line the two up: the folder is
# the library (complete, full quality), the panel is how a sticker actually gets sent.
Add-Type -TypeDefinition @'
using System;using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;

namespace QqD
{
    public static class Img
    {
        public static Bitmap Load(string path)
        {
            using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var tmp = Image.FromStream(fs))
            {
                return new Bitmap(tmp);
            }
        }

        public static int[] TrimBox(Bitmap bmp, int threshold)
        {
            int minX = bmp.Width, minY = bmp.Height, maxX = -1, maxY = -1;
            Color corner = bmp.GetPixel(0, 0);
            for (int y = 0; y < bmp.Height; y++)
            {
                for (int x = 0; x < bmp.Width; x++)
                {
                    Color p = bmp.GetPixel(x, y);
                    int diff = Math.Abs(p.R - corner.R) + Math.Abs(p.G - corner.G) + Math.Abs(p.B - corner.B);
                    if (diff <= threshold) continue;
                    if (x < minX) minX = x;
                    if (x > maxX) maxX = x;
                    if (y < minY) minY = y;
                    if (y > maxY) maxY = y;
                }
            }
            if (maxX < 0) return new int[] { 0, 0, bmp.Width, bmp.Height };
            minX = Math.Max(0, minX - 1);
            minY = Math.Max(0, minY - 1);
            maxX = Math.Min(bmp.Width - 1, maxX + 1);
            maxY = Math.Min(bmp.Height - 1, maxY + 1);
            return new int[] { minX, minY, maxX - minX + 1, maxY - minY + 1 };
        }

        public static string DHash(Bitmap bmp, int threshold)
        {
            int[] box = TrimBox(bmp, threshold);
            using (var small = new Bitmap(9, 8))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, new Rectangle(0, 0, 9, 8), new Rectangle(box[0], box[1], box[2], box[3]), GraphicsUnit.Pixel);
                }
                var chars = new char[64];
                int i = 0;
                for (int y = 0; y < 8; y++)
                {
                    for (int x = 0; x < 8; x++)
                    {
                        Color a = small.GetPixel(x, y);
                        Color b = small.GetPixel(x + 1, y);
                        double la = 0.299 * a.R + 0.587 * a.G + 0.114 * a.B;
                        double lb = 0.299 * b.R + 0.587 * b.G + 0.114 * b.B;
                        chars[i++] = la > lb ? '1' : '0';
                    }
                }
                return new string(chars);
            }
        }

        public static string DHashFile(string path, int threshold)
        {
            using (var bmp = Load(path))
            {
                return DHash(bmp, threshold);
            }
        }

        // Correlation fingerprint: the artwork trimmed to its content box, squashed to 16x16
        // grayscale and stored as base64. Unlike the 64-bit dHash this keeps full luminance
        // detail, which is what separates two poses of the same character ("小鲸鱼" family),
        // and comparing mean-removed vectors makes it insensitive to brightness.
        public static string Fingerprint(Bitmap bmp, int threshold)
        {
            int[] box = TrimBox(bmp, threshold);
            using (var small = new Bitmap(16, 16))
            {
                using (var g = Graphics.FromImage(small))
                {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.PixelOffsetMode = PixelOffsetMode.HighQuality;
                    g.DrawImage(bmp, new Rectangle(0, 0, 16, 16), new Rectangle(box[0], box[1], box[2], box[3]), GraphicsUnit.Pixel);
                }
                var raw = new byte[256];
                int i = 0;
                for (int y = 0; y < 16; y++)
                {
                    for (int x = 0; x < 16; x++)
                    {
                        Color p = small.GetPixel(x, y);
                        raw[i++] = (byte)Math.Max(0, Math.Min(255, (int)(0.299 * p.R + 0.587 * p.G + 0.114 * p.B)));
                    }
                }
                return Convert.ToBase64String(raw);
            }
        }

        public static string FingerprintFile(string path, int threshold)
        {
            using (var bmp = Load(path))
            {
                return Fingerprint(bmp, threshold);
            }
        }

        // 0 = identical, 1000 = uncorrelated. Mean-removed cosine distance, so a brighter or
        // lower-contrast render of the same sticker still scores near zero.
        public static int FpDistance(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return 1000;
            byte[] va = Convert.FromBase64String(a);
            byte[] vb = Convert.FromBase64String(b);
            int n = Math.Min(va.Length, vb.Length);
            if (n == 0) return 1000;
            double ma = 0, mb = 0;
            for (int i = 0; i < n; i++) { ma += va[i]; mb += vb[i]; }
            ma /= n; mb /= n;
            double dot = 0, na = 0, nb = 0;
            for (int i = 0; i < n; i++)
            {
                double da = va[i] - ma;
                double db = vb[i] - mb;
                dot += da * db;
                na += da * da;
                nb += db * db;
            }
            if (na <= 0 || nb <= 0) return 1000;
            double corr = dot / Math.Sqrt(na * nb);
            if (corr > 1) corr = 1;
            if (corr < -1) corr = -1;
            return (int)Math.Round((1 - corr) * 250);
        }

        public static int Distance(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return 64;
            int n = Math.Min(a.Length, b.Length);
            int d = Math.Abs(a.Length - b.Length);
            for (int i = 0; i < n; i++) if (a[i] != b[i]) d++;
            return d;
        }
    }
}
'@ -ReferencedAssemblies 'System.Drawing'

$script:Desc = [System.Windows.Automation.TreeScope]::Descendants
$script:All = [System.Windows.Automation.Condition]::TrueCondition
$script:Gbk = [System.Text.Encoding]::GetEncoding(936)
$script:selfNick = ''
$script:WM_MOUSEMOVE = 0x0200
$script:WM_LBUTTONDOWN = 0x0201
$script:WM_LBUTTONUP = 0x0202
$script:WM_RBUTTONDOWN = 0x0204
$script:WM_RBUTTONUP = 0x0205
$script:WM_CHAR = 0x0102
$script:WM_KEYDOWN = 0x0100
$script:WM_KEYUP = 0x0101

$script:Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:InStream = [Console]::OpenStandardInput()
$script:OutStream = [Console]::OpenStandardOutput()

function Reply($obj) {
    $json = $obj | ConvertTo-Json -Depth 8 -Compress
    $bytes = $script:Utf8.GetBytes($json + "`n")
    $script:OutStream.Write($bytes, 0, $bytes.Length)
    $script:OutStream.Flush()
}

# Read one line as raw bytes and decode as UTF-8: [Console]::In mangles non-ASCII input.
function Read-Line {
    $buf = New-Object System.Collections.Generic.List[byte]
    while ($true) {
        $b = $script:InStream.ReadByte()
        if ($b -lt 0) { break }
        if ($b -eq 10) { break }
        if ($b -eq 13) { continue }
        $buf.Add([byte]$b)
    }
    if ($buf.Count -eq 0) { return $null }
    return $script:Utf8.GetString($buf.ToArray())
}

function Get-TopWindows([int]$procId) {
    $script:topList = @()
    $cb = [QqD.Native+EnumProc]{
        param($h, $p)
        $owner = [uint32]0
        [void][QqD.Native]::GetWindowThreadProcessId($h, [ref]$owner)
        if ($owner -eq $script:topPid) {
            $sb = New-Object System.Text.StringBuilder 256
            [void][QqD.Native]::GetWindowText($h, $sb, 256)
            $cls = New-Object System.Text.StringBuilder 256
            [void][QqD.Native]::GetClassName($h, $cls, 256)
            $rect = New-Object QqD.Native+RECT
            $sized = [QqD.Native]::GetWindowRect($h, [ref]$rect)
            $w = 0
            $ht = 0
            if ($sized) { $w = $rect.Right - $rect.Left; $ht = $rect.Bottom - $rect.Top }
            $script:topList += [pscustomobject]@{
                Handle  = $h
                Title   = $sb.ToString()
                Class   = $cls.ToString()
                Visible = [QqD.Native]::IsWindowVisible($h)
                Width   = $w
                Height  = $ht
                X       = $rect.Left
                Y       = $rect.Top
            }
        }
        return $true
    }
    $script:topPid = $procId
    [void][QqD.Native]::EnumWindows($cb, [System.IntPtr]::Zero)
    return $script:topList
}
# The profile card is a top-level Chrome_WidgetWin_1 titled 资料卡; while it is open it can become
# the process MainWindowHandle, so every window lookup has to skip it explicitly.
function Get-QqWindow {
    # QQ renames its main window all the time ("示例群等2个会话" -> "QQ" while a panel is open) and
    # MainWindowHandle sometimes points at a hidden helper window, so pick by shape instead of by
    # title: a visible Chrome_WidgetWin_1 owned by QQ, big enough to be the chat window, and not a
    # 资料卡 popup.
    $procs = @(Get-Process -Name QQ -ErrorAction SilentlyContinue)
    $best = $null
    $bestScore = -1
    foreach ($proc in $procs) {
        foreach ($w in (Get-TopWindows ([int]$proc.Id))) {
            if ($w.Class -ne 'Chrome_WidgetWin_1') { continue }
            $title = [string]$w.Title
            if ($title -match '^资料卡') { continue }
            if (-not $w.Visible) { continue }
            if ($w.Width -lt 400 -or $w.Height -lt 600) { continue }
            $score = 0
            if ($title -match '会话') { $score += 10 }
            if ($w.Width -ge 500 -and $w.Height -ge 1300) { $score += 3 }
            if ($score -gt $bestScore) {
                $bestScore = $score
                $best = [pscustomobject]@{ Handle = $w.Handle; Title = $title; Width = $w.Width; Height = $w.Height; Process = $proc }
            }
        }
    }
    if (-not $best) { return $null }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($best.Handle)
    if (-not $root) { return $null }
    if ($root.Current.ClassName -ne 'Chrome_WidgetWin_1') { return $null }
    if ([string]$root.Current.Name -match '^资料卡') { return $null }
    return [pscustomobject]@{ Handle = $best.Handle; Root = $root; Process = $best.Process }
}

function Get-RendererHwnd([System.IntPtr]$main) {
    $script:found = [System.IntPtr]::Zero
    $cb = [QqD.Native+EnumProc]{
        param($h, $p)
        $sb = New-Object System.Text.StringBuilder 256
        [void][QqD.Native]::GetClassName($h, $sb, 256)
        if ($sb.ToString() -like '*Chrome_RenderWidgetHostHWND*') { $script:found = $h }
        return $true
    }
    [void][QqD.Native]::EnumChildWindows($main, $cb, [System.IntPtr]::Zero)
    return $script:found
}

function Get-ForegroundInfo() {
    # Which window is really in front (GetForegroundWindow, not the UIA focused element - the
    # latter reports csrss when nothing on this desktop has focus). Purely telemetry: recorded at
    # every step of a collect so a "窗口被切到前台" report can be pinned on one action.
    try {
        Add-Type -Namespace QqDFg -Name N -MemberDefinition @"
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder sb, int n);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
"@ -ErrorAction SilentlyContinue | Out-Null
        Add-Type -Namespace QqDFg2 -Name N -MemberDefinition @"
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
[DllImport("user32.dll")] public static extern uint GetCurrentThreadId();
[DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
[DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
[DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
"@ -ErrorAction SilentlyContinue | Out-Null
        $h = [QqDFg.N]::GetForegroundWindow()
        if ($h -eq [System.IntPtr]::Zero) { return 'none' }
        $procId = 0
        [void][QqDFg.N]::GetWindowThreadProcessId($h, [ref]$procId)
        $sb = New-Object System.Text.StringBuilder 256
        [void][QqDFg.N]::GetWindowText($h, $sb, 256)
        $pname = ''
        try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { $pname = '?' }
        $title = ($sb.ToString() -replace '\s+', ' ').Trim()
        if ($title.Length -gt 30) { $title = $title.Substring(0, 30) }
        return ('{0}:{1}|{2}' -f $procId, $pname, $title)
    } catch { return 'err' }
}
function Find-ByClass($root, [string]$like) {
    $nodes = $root.FindAll($script:Desc, $script:All)
    foreach ($n in $nodes) {
        if ($n.Current.ClassName -like $like) { return $n }
    }
    return $null
}

function Get-Editor($root) { return (Find-ByClass $root '*qq-msg-editor*') }

function Get-EditorText($root) {
    $ed = Get-Editor $root
    if (-not $ed) { return $null }
    $parts = @()
    foreach ($n in $ed.FindAll($script:Desc, $script:All)) {
        if ($n.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
            $parts += $n.Current.Name
        }
    }
    return ($parts -join '')
}

function Get-SelfNick($root) {
    # 1) the profile avatar button carries "<nickname>的头像" when the header is expanded
    foreach ($n in $root.FindAll($script:Desc, $script:All)) {
        $cls = $n.Current.ClassName
        if ($cls -like '*user-avatar*') {
            $name = $n.Current.Name
            if ($name) {
                $script:selfNick = ($name -replace '的头像$', '')
                return $script:selfNick
            }
        }
    }
    # 2) otherwise read it off a message that QQ rendered as "mine"
    foreach ($m in $root.FindAll($script:Desc, $script:All)) {
        if ($m.Current.ClassName -ne 'message') { continue }
        $sender = ''
        $mine = $false
        foreach ($n in $m.FindAll($script:Desc, $script:All)) {
            $cls = $n.Current.ClassName
            if ($cls -like 'avatar-span*' -and -not $sender) { $sender = $n.Current.Name }
            if ($cls -like '*container--self*') { $mine = $true }
        }
        if ($mine -and $sender) {
            $script:selfNick = $sender
            return $sender
        }
    }
    return $script:selfNick
}

function Get-ChatInfo($root) {
    $title = Find-ByClass $root '*chat-header__contact-name*'
    if (-not $title) { return $null }
    $name = [string]$title.Current.Name
    # Public API for chat type: group headers carry "<name> (<count>)" and the toolbar offers
    # 群应用/邀请加群; private chats instead show an 在线状态 badge and 发起群聊.
    $kind = ''
    if ($name -match '^(.*?)\s*\((\d+)\)$') { $name = $Matches[1]; $kind = 'group' }
    if (-not $kind) {
        $hasGroupBar = $false
        $hasPrivateBadge = $false
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            $c = $n.Current
            if ($c.ControlType -ne [System.Windows.Automation.ControlType]::Button) { continue }
            $label = [string]$c.Name
            if ($label -eq '邀请加群' -or $label -eq '群应用') { $hasGroupBar = $true }
            if ($label -like '在线状态*') { $hasPrivateBadge = $true }
        }
        if ($hasGroupBar) { $kind = 'group' }
        elseif ($hasPrivateBadge) { $kind = 'private' }
        else { $kind = 'unknown' }
    }
    return [pscustomobject]@{ Title = $name.Trim(); Kind = $kind }
}

# --------------------------------- switching chats --------------------------------
# Everything below drives QQ the same way a human would: click the session row, or use the
# search box. All input goes through window messages, so QQ never comes to the foreground.

function Get-ChatTitle($root) {
    $t = Find-ByClass $root '*chat-header__contact-name*'
    if (-not $t) { return '' }
    return [string]$t.Current.Name
}

# "<name>" or "<name> (12)" both count as the same chat: QQ appends the member count.
function Test-TitleMatch([string]$title, [string]$target) {
    if (-not $title -or -not $target) { return $false }
    if ($title -eq $target) { return $true }
    return ($title -match ('^' + [regex]::Escape($target) + '\s*\(\d+\)$'))
}

function Invoke-Click($render, $el) {
    $r = $el.Current.BoundingRectangle
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y)) { return $false }
    $pt = New-Object QqD.Native+POINT
    $pt.X = [int]($r.X + $r.Width / 2)
    $pt.Y = [int]($r.Y + $r.Height / 2)
    [void][QqD.Native]::ScreenToClient($render, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]::Zero, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONUP, [System.IntPtr]::Zero, $lp)
    Start-Sleep -Milliseconds 40
    return $true
}

function Invoke-Press($render, $el) {
    $pattern = $null
    if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
        $pattern.Invoke()
        return 'invoke'
    }
    [void](Invoke-Click $render $el)
    return 'click'
}

function Send-Vk($render, [uint32]$code, [int]$times = 1) {
    $sc = [QqD.Native]::MapVirtualKey($code, 0)
    for ($i = 0; $i -lt $times; $i++) {
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]$code, [System.IntPtr](1 -bor ($sc -shl 16)))
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]$code, [System.IntPtr]((1 -bor ($sc -shl 16)) -bor 0xC0000000))
        Start-Sleep -Milliseconds 12
    }
}

function Send-GbkText($render, [string]$text) {
    foreach ($b in $script:Gbk.GetBytes($text)) {
        [void][QqD.Native]::SendMessage($render, $script:WM_CHAR, [System.IntPtr][int]$b, [System.IntPtr]1)
        Start-Sleep -Milliseconds 20
    }
}

function ConvertTo-GbkRoundTrip([string]$text) {
    if ($null -eq $text) { return '' }
    return $script:Gbk.GetString($script:Gbk.GetBytes([string]$text))
}

function Get-EditorTrailingBreakCount($root) {
    $ed = Get-Editor $root
    if (-not $ed) { return 0 }
    $count = 0
    foreach ($n in $ed.FindAll($script:Desc, $script:All)) {
        if ($n.Current.ControlType -ne [System.Windows.Automation.ControlType]::Text) { continue }
        $tokens = @(([string]$n.Current.ClassName) -split '\s+')
        if (-not ($tokens -contains 'ProseMirror-trailingBreak')) { continue }
        if (([string]$n.Current.Name).IndexOfAny([char[]]@("`r", "`n")) -ge 0) { $count++ }
    }
    return $count
}

# Chromium reads modifier state with GetKeyState, not merely from posted key messages. A global
# synthetically pressing Ctrl would make it visible to whatever program is in front. Instead, attach only this
# worker thread to the renderer's GUI thread, set the Ctrl bit in their shared keyboard-state
# array for the key round-trip, and restore it before detaching. The user's foreground input
# queue and the hardware/global key state are never changed. The modifier+key chord is a
# parameter because a newline gesture is target-specific (NTQQ 9.9.38 uses Ctrl+Enter; other
# editors may use Shift+Enter).
function Send-ThreadKeyChord($render, [int]$modifierVk, [int]$keyVk) {
    [uint32]$targetPid = 0
    [uint32]$targetThread = [QqD.Native]::GetWindowThreadProcessId($render, [ref]$targetPid)
    [uint32]$myThread = [QqD.Native]::GetCurrentThreadId()
    if ($targetThread -eq 0) { return $false }
    $attached = $false
    $stateSet = $false
    $savedState = $null
    try {
        if ($myThread -ne $targetThread) {
            $attached = [bool][QqD.Native]::AttachThreadInput($myThread, $targetThread, $true)
            if (-not $attached) { return $false }
        }
        $savedState = New-Object byte[] 256
        if (-not [QqD.Native]::GetKeyboardState($savedState)) { return $false }
        $localState = [byte[]]$savedState.Clone()
        $localState[$modifierVk] = [byte]([int]$localState[$modifierVk] -bor 0x80)
        $sideVk = switch ($modifierVk) { 0x11 { 0xA2 } 0x10 { 0xA0 } 0x12 { 0xA4 } default { 0 } }
        if ($sideVk -ne 0) { $localState[$sideVk] = [byte]([int]$localState[$sideVk] -bor 0x80) }
        if (-not [QqD.Native]::SetKeyboardState($localState)) { return $false }
        $stateSet = $true
        $scMod = [QqD.Native]::MapVirtualKey([uint32]$modifierVk, 0)
        $scKey = [QqD.Native]::MapVirtualKey([uint32]$keyVk, 0)
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]$modifierVk, [System.IntPtr](1 -bor ($scMod -shl 16)))
        Start-Sleep -Milliseconds 40
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]$keyVk, [System.IntPtr](1 -bor ($scKey -shl 16)))
        Start-Sleep -Milliseconds 30
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]$keyVk, [System.IntPtr](1 -bor ($scKey -shl 16) -bor 0xC0000000))
        Start-Sleep -Milliseconds 30
        [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]$modifierVk, [System.IntPtr](1 -bor ($scMod -shl 16) -bor 0xC0000000))
        Start-Sleep -Milliseconds 20
        return $true
    } catch {
        return $false
    } finally {
        if ($stateSet) {
            try { [void][QqD.Native]::SetKeyboardState($savedState) } catch { }
        }
        if ($attached) {
            try { [void][QqD.Native]::AttachThreadInput($myThread, $targetThread, $false) } catch { }
        }
    }
}

function Send-EditorLineBreak($root, $render, [int]$beforeCount = 0) {
    if (-not (Send-ThreadKeyChord $render 0x11 0x0D)) { return $false }
    Start-Sleep -Milliseconds 90
    return ((Get-EditorTrailingBreakCount $root) -gt $beforeCount)
}

# The Chromium accessibility tree is built lazily: a freshly opened window sometimes reports
# only half of its nodes, so every lookup retries instead of giving up on the first pass.
function Get-RecentRow($root, [string]$target, [int]$tries = 5) {
    for ($i = 0; $i -lt $tries; $i++) {
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            if ($n.Current.ClassName -ne 'recent-contact-item') { continue }
            foreach ($t in $n.FindAll($script:Desc, $script:All)) {
                if ($t.Current.ControlType -ne [System.Windows.Automation.ControlType]::Text) { continue }
                if (Test-TitleMatch ([string]$t.Current.Name) $target) { return $n }
            }
        }
        Start-Sleep -Milliseconds 300
    }
    return $null
}

# The left icon bar is QQ's own quick switcher: pressing "消息" brings back the conversation
# list when the window is showing a single chat (efficiency layout).
function Get-NavItem($root, [string]$name, [int]$tries = 6) {
    for ($i = 0; $i -lt $tries; $i++) {
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            $c = $n.Current
            if ($c.ControlType -ne [System.Windows.Automation.ControlType]::Button) { continue }
            if ($c.ClassName -notlike '*nav-item*') { continue }
            if ($c.Name -eq $name) { return $n }
        }
        Start-Sleep -Milliseconds 250
    }
    return $null
}

function Get-SearchInput($root, [int]$tries = 24) {
    for ($i = 0; $i -lt $tries; $i++) {
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            $c = $n.Current
            if ($c.ControlType -eq [System.Windows.Automation.ControlType]::ComboBox -and $c.Name -eq '搜索') { return $n }
            if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Edit -and ($c.Name -eq '搜索' -or $c.ClassName -like '*search*')) { return $n }
        }
        Start-Sleep -Milliseconds 250
    }
    # Fall back to the search wrapper itself: clicking it focuses the inner input.
    return (Find-ByClass $root '*main-search__search-input')
}

# Efficiency ("narrow") mode hides the conversation list. Toggling it back is the only way to
# reach a session row when the search box has not rendered yet.
function Get-ModeToggler($root, [int]$tries = 6) {
    for ($i = 0; $i -lt $tries; $i++) {
        $hit = Find-ByClass $root '*narrow-toggler*'
        if ($hit) { return $hit }
        Start-Sleep -Milliseconds 300
    }
    return $null
}

# Prefer an exact session hit: "示例群 (53人)" beats "示例群 130条相关聊天记录".
function Get-SearchHit($root, [string]$target, [int]$tries = 12) {
    $best = $null
    $bestScore = -1
    $escaped = [regex]::Escape($target)
    for ($i = 0; $i -lt $tries; $i++) {
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            $c = $n.Current
            if ($c.ControlType -ne [System.Windows.Automation.ControlType]::ListItem) { continue }
            if ($c.ClassName -notlike '*search-result-item*') { continue }
            $nm = [string]$c.Name
            $score = -1
            if ($nm -eq $target) { $score = 100 }
            elseif ($nm -match ('^' + $escaped + '\s*\(\d+人\)')) { $score = 90 }
            elseif ($nm -match ('^' + $escaped + '\s+来自')) { $score = 85 }
            elseif ($nm.StartsWith($target) -and $nm -notlike '*相关聊天记录*') { $score = 50 }
            if ($score -gt $bestScore) { $bestScore = $score; $best = $n }
        }
        if ($bestScore -ge 85) { break }
        Start-Sleep -Milliseconds 350
    }
    return [pscustomobject]@{ Node = $best; Score = $bestScore }
}

# In the narrow ("efficiency") layout QQ drops every label from the session list, so the only
# information available is position. Those rows are still the left icon rail the user presses.
function Get-RecentRows($root, [int]$tries = 4) {
    for ($i = 0; $i -lt $tries; $i++) {
        $rows = @()
        foreach ($n in $root.FindAll($script:Desc, $script:All)) {
            if ($n.Current.ClassName -like 'recent-contact-item*') { $rows += $n }
        }
        if ($rows.Count -gt 0) { return $rows }
        Start-Sleep -Milliseconds 300
    }
    return @()
}

function Invoke-SwitchChat($ctx, [string]$target, [int]$waitMs = 8000) {
    $root = $ctx.Root
    $title = Get-ChatTitle $root
    if (Test-TitleMatch $title $target) {
        return [pscustomobject]@{ ok = $true; via = 'already'; title = $title; error = ''; tried = 0 }
    }
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) {
        return [pscustomobject]@{ ok = $false; via = 'none'; title = $title; error = '找不到 QQ 的渲染窗口'; tried = 0 }
    }
    # Only the session list is used: the user keeps it open, and search would type into QQ's
    # global search page, which is a much bigger surface to drive.
    $row = Get-RecentRow $root $target
    if ($row) {
        [void](Invoke-Press $render $row)
        $deadline = (Get-Date).AddMilliseconds($waitMs)
        $now = $title
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 350
            $now = Get-ChatTitle $root
            if (Test-TitleMatch $now $target) {
                return [pscustomobject]@{ ok = $true; via = 'list'; title = $now; error = ''; tried = 1 }
            }
        }
        return [pscustomobject]@{ ok = $false; via = 'list'; title = $now; error = ('切换后标题仍为「' + $now + '」'); tried = 1 }
    }
    # No labelled row: fall back to pressing the rail entries one by one and watching the header,
    # which is exactly what a human does in the narrow layout.
    $rows = Get-RecentRows $root
    if ($rows.Count -eq 0) {
        return [pscustomobject]@{
            ok = $false; via = 'none'; title = $title
            error = ('会话列表里没有「' + $target + '」（需要 QQ 停留在列表模式，且该会话在可见范围内）'); tried = 0
        }
    }
    $tried = 0
    foreach ($candidate in $rows) {
        if ($tried -ge 12) { break }
        $tried++
        [void](Invoke-Press $render $candidate)
        Start-Sleep -Milliseconds 700
        $now = Get-ChatTitle $root
        if (Test-TitleMatch $now $target) {
            return [pscustomobject]@{ ok = $true; via = 'rail'; title = $now; error = ''; tried = $tried }
        }
    }
    return [pscustomobject]@{
        ok = $false; via = 'rail'; title = (Get-ChatTitle $root)
        error = ('试过 ' + $tried + ' 个会话图标都没找到「' + $target + '」'); tried = $tried
    }
}

# A picture bubble is laid out a moment after its message appears: the first read can carry
# an empty BoundingRectangle while the image decodes. This polls the timeline until the row at
# the given Y (or simply the last picture row) reports a usable rect.
function Invoke-LocateImage($ctx, [double]$targetY = 0, [int]$waitMs = 4000, $guardReq = $null) {
    $deadline = (Get-Date).AddMilliseconds([math]::Max(400, $waitMs))
    $last = $null
    while ((Get-Date) -lt $deadline) {
        if ($guardReq) {
            $guard = Test-SendContext $ctx $guardReq $false
            if (-not $guard.ok) {
                return [pscustomobject]@{ ok = $false; rect = $null; y = 0; text = ''; code = $guard.code; error = ('会话已切换，已取消定位：' + $guard.error) }
            }
        }
        $items = @()
        try { $items = @(Get-Timeline $ctx.Root 60) } catch { $items = @() }
        $candidates = @($items | Where-Object { $_.kind -eq 'image' })
        if ($targetY -gt 0) {
            # A specific row was asked for: never fall back to some other picture, or the model
            # would end up describing an older image while the new one went unseen.
            $candidates = @($candidates | Where-Object { [math]::Abs([double]$_.y - $targetY) -le 80 })
        }
        if ($candidates.Count -gt 0) {
            $pick = $candidates[$candidates.Count - 1]
            $last = $pick
            if ($pick.rect -and $pick.rect.w -gt 16 -and $pick.rect.h -gt 16) {
                if ($guardReq) {
                    $guard = Test-SendContext $ctx $guardReq $false
                    if (-not $guard.ok) {
                        return [pscustomobject]@{ ok = $false; rect = $null; y = 0; text = ''; code = $guard.code; error = ('会话已切换，已取消定位：' + $guard.error) }
                    }
                }
                return [pscustomobject]@{ ok = $true; rect = $pick.rect; y = $pick.y; text = $pick.text; error = ''; code = '' }
            }
        }
        Start-Sleep -Milliseconds 120
    }
    $errText = '图片还没加载出来'
    $ly = 0
    $lt = ''
    if ($last) { $ly = $last.y; $lt = $last.text }
    return [pscustomobject]@{ ok = $false; rect = $null; y = $ly; text = $lt; error = $errText; code = 'not_found' }
}

function Get-Timeline($root, [int]$limit = 40) {
    $list = Find-ByClass $root '*ml-container*'
    $scope = $root
    if ($list) { $scope = $list }
    $msgs = @()
    $stamps = @()
    foreach ($n in $scope.FindAll($script:Desc, $script:All)) {
        $cls = $n.Current.ClassName
        if ($cls -eq 'message') {
            $r = $n.Current.BoundingRectangle
            $msgs += [pscustomobject]@{ Node = $n; Y = [double]$r.Y }
        } elseif ($cls -eq 'message__timestamp no-copy') {
            $r = $n.Current.BoundingRectangle
            $txt = ''
            foreach ($c in $n.FindAll($script:Desc, $script:All)) {
                if ($c.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) { $txt += $c.Current.Name }
            }
            $stamps += [pscustomobject]@{ Y = [double]$r.Y; Text = $txt.Trim() }
        }
    }
    $self = Get-SelfNick $root
    $items = @()
    foreach ($m in ($msgs | Sort-Object Y)) {
        $sender = ''
        $body = ''
        $isSelf = $false
        $kind = 'text'
        $picRect = $null
        $quote = $null
        # 引用消息是当前气泡里的一个 reply-element 子树。它里的发送者、被引用的
        # 文字/图片/表情都是“引用内容”，不能并入当前消息的正文、图片矩形或类型。
        # 记下整棵子树（含 reply 本身）的 RuntimeId，下面解析正文时跳过。
        $replyNode = $null
        $replyIds = @{}
        foreach ($rn in $m.Node.FindAll($script:Desc, $script:All)) {
            if ($rn.Current.ClassName -like 'reply-element*') {
                if (-not $replyNode) { $replyNode = $rn }
                $rid = ($rn.GetRuntimeId() -join '/')
                if ($rid) { $replyIds[$rid] = $true }
                foreach ($rd in $rn.FindAll($script:Desc, $script:All)) {
                    $rdid = ($rd.GetRuntimeId() -join '/')
                    if ($rdid) { $replyIds[$rdid] = $true }
                }
            }
        }
        if ($replyNode) {
            $qSender = ''
            $qSeenSender = $false
            $qParts = @()
            $qKind = 'text'
            $qHasFile = $false
            $qHasImage = $false
            $qRect = $null
            foreach ($q in $replyNode.FindAll($script:Desc, $script:All)) {
                $qcls = $q.Current.ClassName
                if ($qcls -like '*file-message*') { $qHasFile = $true }
                if ($q.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
                    $qt = [string]$q.Current.Name
                    $qts = $qt.Trim()
                    # reply 里的第一个 Text 是引用标题里的发送者，后面才是被引用的内容。
                    if (-not $qSeenSender) {
                        $qSender = $qts
                        $qSeenSender = $true
                    } elseif ($qts) {
                        # An image's accessibility toggle sometimes shows up as a
                        # bare true/false Text sibling. It is not quoted content.
                        if ($qHasImage -and $qts -match '^(true|false)$') { continue }
                        $qParts += $qts
                    }
                } elseif ($qcls -like '*face-element*') {
                    if (-not $qHasFile -and $qKind -ne 'sticker') { $qKind = 'sticker' }
                    $qParts += '[表情] '
                } elseif ($q.Current.ControlType -eq [System.Windows.Automation.ControlType]::Image) {
                    $rr = $q.Current.BoundingRectangle
                    if (-not ([double]::IsInfinity($rr.X) -or [double]::IsNaN($rr.X)) -and $rr.Width -ge 24 -and $rr.Height -ge 24) {
                        if (-not $qHasFile -and $qKind -ne 'sticker') { $qKind = 'image' }
                        $qHasImage = $true
                        if (-not $qRect) {
                            $qRect = [pscustomobject]@{
                                x = [math]::Round([double]$rr.X, 0)
                                y = [math]::Round([double]$rr.Y, 0)
                                w = [math]::Round([double]$rr.Width, 0)
                                h = [math]::Round([double]$rr.Height, 0)
                            }
                        }
                        $qParts += '[图片] '
                    }
                }
            }
            if ($qHasFile) { $qKind = 'file' }
            $qText = (($qParts -join ' ') -replace '\s+', ' ').Trim()
            if (-not $qText) {
                if ($qKind -eq 'image') { $qText = '[图片]' }
                elseif ($qKind -eq 'file') { $qText = '[文件]' }
                elseif ($qKind -eq 'sticker') { $qText = '[表情]' }
            }
            if ($qSender -or $qText) {
                $qRectOut = $null
                if ($qKind -eq 'image') { $qRectOut = $qRect }
                $quote = [pscustomobject]@{
                    sender = $qSender
                    text   = $qText
                    kind   = $qKind
                    rect   = $qRectOut
                    self   = [bool]($self -and $qSender -and $qSender -eq $self)
                }
            }
        }
        foreach ($n in $m.Node.FindAll($script:Desc, $script:All)) {
            if ($replyIds.Count -gt 0 -and $replyIds.ContainsKey(($n.GetRuntimeId() -join '/'))) { continue }
            $cls = $n.Current.ClassName
            if ($cls -like 'avatar-span*' -and -not $sender) { $sender = $n.Current.Name }
            if ($cls -like 'msg-content-container*') {
                if ($cls -like '*container--self*') { $isSelf = $true }
                if ($cls -like '*--pic*') { $kind = 'image' }
                $inner = @()
                foreach ($c in $n.FindAll($script:Desc, $script:All)) {
                    if ($replyIds.Count -gt 0 -and $replyIds.ContainsKey(($c.GetRuntimeId() -join '/'))) { continue }
                    if ($c.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) { $inner += $c.Current.Name }
                    elseif ($c.Current.ControlType -eq [System.Windows.Automation.ControlType]::Image) {
                        $inner += '[图片]'
                        if (-not $picRect) {
                            $rr = $c.Current.BoundingRectangle
                            if (-not ([double]::IsInfinity($rr.X) -or [double]::IsNaN($rr.X)) -and $rr.Width -gt 8 -and $rr.Height -gt 8) {
                                $picRect = [pscustomobject]@{
                                    x = [math]::Round([double]$rr.X, 0)
                                    y = [math]::Round([double]$rr.Y, 0)
                                    w = [math]::Round([double]$rr.Width, 0)
                                    h = [math]::Round([double]$rr.Height, 0)
                                }
                            }
                        }
                    }
                    elseif ($c.Current.ClassName -like '*face-element*') { $inner += '[表情]' }
                }
                $body = ($inner -join '')
            } elseif ($cls -like 'file-message*') {
                # A picture sent as a FILE renders as a file card (no msg-content-container):
                # the thumbnail lives in an Image inside file-message--content, next to the
                # file name (split into base + extension) and the size. When the preview is a
                # real thumbnail the engine can look at it exactly like an inline picture.
                $kind = 'file'
                $texts = @()
                foreach ($c in $n.FindAll($script:Desc, $script:All)) {
                    if ($c.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
                        $tt = [string]$c.Current.Name
                        if ($tt) { $texts += $tt.Trim() }
                    } elseif ($c.Current.ControlType -eq [System.Windows.Automation.ControlType]::Image) {
                        $rr = $c.Current.BoundingRectangle
                        if (-not ([double]::IsInfinity($rr.X) -or [double]::IsNaN($rr.X)) -and $rr.Width -ge 120 -and $rr.Height -ge 90) {
                            $kind = 'image'
                            if (-not $picRect) {
                                $picRect = [pscustomobject]@{
                                    x = [math]::Round([double]$rr.X, 0)
                                    y = [math]::Round([double]$rr.Y, 0)
                                    w = [math]::Round([double]$rr.Width, 0)
                                    h = [math]::Round([double]$rr.Height, 0)
                                }
                            }
                        }
                    }
                }
                # The file name arrives split in pieces (hash prefix + "8c.jpg"), the size and the
                # transfer state are separate labels: join the name pieces, keep the size alone.
                $nameParts = @()
                $sizeText = ''
                foreach ($t in $texts) {
                    if ($t -cmatch '^\s*\d+(\.\d+)?\s*(B|KB|MB|GB)(\s|$)') {
                        if (-not $sizeText) { $sizeText = $matches[0].Trim() }
                        continue
                    }
                    if ($t -match '^(已下载|下载中|发送中|撤回.*|查看原图|继续下载)$') { continue }
                    $nameParts += $t
                }
                $fileName = ($nameParts -join '')
                $body = ($fileName + ' ' + $sizeText).Trim()
                if (-not $body) { $body = '[文件]' }
            }
        }
        # 文字+图片同一条消息：气泡里量到了图片矩形就按 image 处理，
        # 否则 engine 的 collectImages() 会因为 kind 是 text 直接跳过看图。
        if ($picRect -and $kind -eq 'text') { $kind = 'image' }
        if ($self -and $sender -eq $self) { $isSelf = $true }
        $time = ''
        foreach ($s in ($stamps | Sort-Object Y)) {
            if ($s.Y -le $m.Y + 2) { $time = $s.Text }
        }
        $items += [pscustomobject]@{
            y      = [math]::Round($m.Y, 1)
            time   = $time
            sender = $sender
            self   = $isSelf
            kind   = $kind
            text   = $body
            rect   = $picRect
            quote  = $quote
        }
    }
    if ($items.Count -gt $limit) { $items = $items[($items.Count - $limit)..($items.Count - 1)] }
    return $items
}

function Invoke-Capture($ctx, [double]$x = 0, [double]$y = 0, [double]$w = 0, [double]$h = 0) {
    $handle = $ctx.Handle
    $rect = New-Object QqD.Native+RECT
    if (-not [QqD.Native]::GetWindowRect($handle, [ref]$rect)) {
        return [pscustomobject]@{ ok = $false; error = 'GetWindowRect failed' }
    }
    $winW = $rect.Right - $rect.Left
    $winH = $rect.Bottom - $rect.Top
    if ($winW -le 0 -or $winH -le 0) {
        return [pscustomobject]@{ ok = $false; error = 'QQ 窗口尺寸异常' }
    }
    $bmp = New-Object System.Drawing.Bitmap $winW, $winH
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    $printed = $false
    try { $printed = [QqD.Native]::PrintWindow($handle, $hdc, 2) } catch { $printed = $false }
    $g.ReleaseHdc($hdc)
    $g.Dispose()
    if (-not $printed) {
        $bmp.Dispose()
        return [pscustomobject]@{ ok = $false; error = 'PrintWindow failed' }
    }
    $crop = $bmp
    if ($w -gt 4 -and $h -gt 4) {
        $cx = [int]([math]::Round($x - $rect.Left))
        $cy = [int]([math]::Round($y - $rect.Top))
        if ($cx -lt 0 -or $cy -lt 0) {
            $bmp.Dispose()
            return [pscustomobject]@{ ok = $false; error = '图片不在可见区域（滚动到可见位置再读）' }
        }
        if ($cx -ge $winW -or $cy -ge $winH) {
            $bmp.Dispose()
            return [pscustomobject]@{ ok = $false; error = '图片不在可见区域（滚动到可见位置再读）' }
        }
        $cw = [int]([math]::Round($w))
        $ch = [int]([math]::Round($h))
        if ($cx + $cw -gt $winW) { $cw = $winW - $cx }
        if ($cy + $ch -gt $winH) { $ch = $winH - $cy }
        if ($cw -gt 4 -and $ch -gt 4) {
            $crop = New-Object System.Drawing.Bitmap $cw, $ch
            $cg = [System.Drawing.Graphics]::FromImage($crop)
            $cg.DrawImage($bmp, (New-Object System.Drawing.Rectangle 0, 0, $cw, $ch), (New-Object System.Drawing.Rectangle $cx, $cy, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
            $cg.Dispose()
        }
    }
    $script:ShotSeq = [int]$script:ShotSeq + 1
    $path = Join-Path $env:TEMP ("dsh-QQntFishbowl-shot-" + $PID + "-" + $script:ShotSeq + ".png")
    $crop.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
    $outW = $crop.Width
    $outH = $crop.Height
    $fp = ''
    try { $fp = [QqD.Img]::Fingerprint($crop, 40) } catch { $fp = '' }
    if (-not [object]::ReferenceEquals($crop, $bmp)) { $crop.Dispose() }
    $bmp.Dispose()
    return [pscustomobject]@{ ok = $true; path = $path; width = $outW; height = $outH; window = ("{0}x{1}" -f $winW, $winH); fp = $fp }
}

# ---------- original pictures ----------
# Chat picture bubbles are screen-sized crops; QQ keeps the downloaded original under
# <Tencent Files>\<uin>\nt_qq\nt_data\Pic\<YYYY-MM>\Ori\<md5>.<ext>. Node has no image decoder,
# so the driver computes the fingerprints and converts the chosen file to a PNG the plugin can read.
# Everything here is read-only: nothing in QQ's folders is modified or deleted.

function Get-PicInfo([string]$path) {
    $bmp = $null
    $small = $null
    try {
        $bmp = [QqD.Img]::Load($path)
        $maxSide = 320.0
        $scale = [math]::Min(1.0, $maxSide / [math]::Max($bmp.Width, $bmp.Height))
        $w = [int][math]::Max(1, [math]::Round($bmp.Width * $scale))
        $h = [int][math]::Max(1, [math]::Round($bmp.Height * $scale))
        $small = New-Object System.Drawing.Bitmap $w, $h
        $g = [System.Drawing.Graphics]::FromImage($small)
        $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $g.DrawImage($bmp, 0, 0, $w, $h)
        $g.Dispose()
        $fp = [QqD.Img]::Fingerprint($small, 40)
        return [pscustomobject]@{ width = $bmp.Width; height = $bmp.Height; fp = $fp }
    } finally {
        if ($small) { $small.Dispose() }
        if ($bmp) { $bmp.Dispose() }
    }
}

function Invoke-MatchPic([string]$fp, $paths) {
    $out = New-Object System.Collections.ArrayList
    $count = 0
    foreach ($raw in @($paths)) {
        if ($count -ge 60) { break }
        $path = [string]$raw
        if (-not $path) { continue }
        if (-not (Test-Path -LiteralPath $path)) { continue }
        $count = $count + 1
        try {
            $info = Get-PicInfo $path
            if (-not $info -or -not $info.fp) { continue }
            $dist = [QqD.Img]::FpDistance($fp, $info.fp)
            [void]$out.Add([pscustomobject]@{ path = $path; distance = [int]$dist; w = [int]$info.width; h = [int]$info.height })
        } catch {
            continue
        }
    }
    return @($out | Sort-Object distance | Select-Object -First 8)
}

function Invoke-OriginalImage([string]$path, [int]$maxBytes = 5242880) {
    if (-not $path) { return [pscustomobject]@{ ok = $false; error = '缺少文件路径' } }
    if (-not (Test-Path -LiteralPath $path)) { return [pscustomobject]@{ ok = $false; error = '原图文件已不在缓存里' } }
    $fi = Get-Item -LiteralPath $path
    if ($fi.Length -le 0) { return [pscustomobject]@{ ok = $false; error = '原图文件是空的' } }
    if ($maxBytes -gt 0 -and $fi.Length -gt $maxBytes) { return [pscustomobject]@{ ok = $false; error = '原图超过大小上限' } }
    $src = $null
    $bmp = $null
    try {
        $src = [QqD.Img]::Load($path)
        $maxSide = 2048.0
        $scale = [math]::Min(1.0, $maxSide / [math]::Max($src.Width, $src.Height))
        $bmp = $src
        if ($scale -lt 1.0) {
            $w = [int][math]::Max(1, [math]::Round($src.Width * $scale))
            $h = [int][math]::Max(1, [math]::Round($src.Height * $scale))
            $bmp = New-Object System.Drawing.Bitmap $w, $h
            $g = [System.Drawing.Graphics]::FromImage($bmp)
            $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $g.DrawImage($src, 0, 0, $w, $h)
            $g.Dispose()
        }
        $script:ShotSeq = [int]$script:ShotSeq + 1
        $outPath = Join-Path $env:TEMP ("dsh-QQntFishbowl-orig-" + $PID + "-" + $script:ShotSeq + ".png")
        $bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
        return [pscustomobject]@{ ok = $true; path = $outPath; width = $bmp.Width; height = $bmp.Height; origWidth = $src.Width; origHeight = $src.Height; source = $path }
    } catch {
        return [pscustomobject]@{ ok = $false; error = $_.Exception.Message }
    } finally {
        if ($bmp -and -not [object]::ReferenceEquals($bmp, $src)) { $bmp.Dispose() }
        if ($src) { $src.Dispose() }
    }
}

# ---------- context menu ----------
# QQNT 的右键菜单是原生 Win32 菜单（类名 #32768），不是 DOM 节点；UIA 能看到它的 MenuItem
# 名字和矩形。这里只做「在指定屏幕点右键、读菜单项、按名字点一项」：全部走窗口消息，
# 不移动真实鼠标、不抢前台。先在探针里用它确认「添加到表情」是否存在，再决定要不要做成工具。

function Get-AllTopWindows() {
    $script:allTop = @()
    $cb = [QqD.Native+EnumProc]{
        param($h, $p)
        $owner = [uint32]0
        [void][QqD.Native]::GetWindowThreadProcessId($h, [ref]$owner)
        $sb = New-Object System.Text.StringBuilder 256
        [void][QqD.Native]::GetWindowText($h, $sb, 256)
        $cls = New-Object System.Text.StringBuilder 256
        [void][QqD.Native]::GetClassName($h, $cls, 256)
        $rect = New-Object QqD.Native+RECT
        $sized = [QqD.Native]::GetWindowRect($h, [ref]$rect)
        $w = 0; $ht = 0
        if ($sized) { $w = $rect.Right - $rect.Left; $ht = $rect.Bottom - $rect.Top }
        $script:allTop += [pscustomobject]@{
            Handle = $h; Title = $sb.ToString(); Class = $cls.ToString();
            Visible = [QqD.Native]::IsWindowVisible($h); Width = $w; Height = $ht;
            X = $rect.Left; Y = $rect.Top; ProcessId = [int]$owner
        }
        return $true
    }
    [void][QqD.Native]::EnumWindows($cb, [System.IntPtr]::Zero)
    return $script:allTop
}

function Invoke-RightClickScreen($ctx, [double]$sx, [double]$sy) {

    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { throw 'renderer window not found' }
    $pt = New-Object QqD.Native+POINT
    $pt.X = [int][math]::Round($sx)
    $pt.Y = [int][math]::Round($sy)
    [void][QqD.Native]::ScreenToClient($ctx.Handle, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 60
    [void][QqD.Native]::SendMessage($render, $script:WM_RBUTTONDOWN, [System.IntPtr]2, $lp)
    Start-Sleep -Milliseconds 70
    [void][QqD.Native]::SendMessage($render, $script:WM_RBUTTONUP, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 400
}

function Invoke-ClickAtScreen($ctx, [double]$sx, [double]$sy) {
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { return $false }
    $pt = New-Object QqD.Native+POINT
    $pt.X = [int][math]::Round($sx)
    $pt.Y = [int][math]::Round($sy)
    [void][QqD.Native]::ScreenToClient($ctx.Handle, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONUP, [System.IntPtr]0, $lp)
    return $true
}

function Get-MenuItems($handle) {
    $items = @()
    try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($handle) } catch { return @() }
    if (-not $root) { return @() }
    try { $all = @($root.FindAll($script:Desc, $script:All)) } catch { return @() }
    foreach ($n in $all) {
        try {
            $r = $n.Current.BoundingRectangle
            $pats = @()
            try { foreach ($pt in $n.GetSupportedPatterns()) { $pats += $pt.ProgrammaticName } } catch { }
            $items += [pscustomobject]@{
                name = [string]$n.Current.Name
                ct = $n.Current.ControlType.ProgrammaticName
                x = [math]::Round([double]$r.X, 0); y = [math]::Round([double]$r.Y, 0)
                w = [math]::Round([double]$r.Width, 0); h = [math]::Round([double]$r.Height, 0)
                patterns = $pats
            }
        } catch { }
    }
    return $items
}

function Get-DomMenuItem($ctx, [string]$label, [int]$tries = 15) {
    # QQ 9.9 paints its menus as DOM inside the main window (not as native #32768 windows), so
    # the item has to be found in the accessibility tree of the renderer itself.
    for ($i = 0; $i -lt [math]::Max(1, $tries); $i++) {
        try {
            foreach ($n in $ctx.Root.FindAll($script:Desc, $script:All)) {
                try {
                    if ($n.Current.ControlType.ProgrammaticName -ne 'ControlType.MenuItem') { continue }
                    if ([string]$n.Current.Name -ne $label) { continue }
                    return $n
                } catch { }
            }
        } catch { }
        Start-Sleep -Milliseconds 150
    }
    return $null
}

function Get-MenuWindows($ctx, $before) {
    $out = @()
    foreach ($w in (Get-TopWindows ([int]$ctx.Process.Id))) {
        if (-not $w.Visible) { continue }
        if ($before.ContainsKey([string]$w.Handle)) { continue }
        if ($w.Class -eq 'Chrome_WidgetWin_1') { continue }
        if ($w.Width -le 0 -or $w.Height -le 0) { continue }
        $out += [pscustomobject]@{
            handle = [string]$w.Handle; cls = [string]$w.Class; title = [string]$w.Title
            w = [int]$w.Width; h = [int]$w.Height; items = @(Get-MenuItems $w.Handle)
        }
    }
    return $out
}

function Close-Menus($ctx, $menus) {
    # 只对真正的菜单窗口发 ESC。以前这里还会对 renderer 无条件再发一次 ESC，
    # 结果 QQ 把它当成"关闭当前聊天/返回列表"：收一个表情会把窗口切到别的会话，
    # 极端情况下整扇窗口被关掉（2026-12-11 实测）。DOM 菜单请用 Dismiss-DomMenu。
    foreach ($m in $menus) {
        $h = [System.IntPtr][int64]$m.handle
        [void][QqD.Native]::SendMessage($h, $script:WM_KEYDOWN, [System.IntPtr]27, [System.IntPtr]1)
        [void][QqD.Native]::SendMessage($h, $script:WM_KEYUP, [System.IntPtr]27, [System.IntPtr]0xC0000001)
    }
    Start-Sleep -Milliseconds 150
}

function Dismiss-DomMenu($ctx) {
    # 右键菜单是主窗口里的 DOM 节点，不是独立窗口，所以不能靠关窗口来收起，
    # 也不能对它发 ESC（会关聊天）。点一下消息列表左下角的空白处最稳。
    $still = $null
    try { $still = Get-DomMenuItem $ctx '添加到表情' 0 } catch { $still = $null }
    if (-not $still) { return 'none' }
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($ctx.Handle)
    if (-not $root) { return 'nowindow' }
    $list = Find-ByClass $root '*ml-container*'
    if (-not $list) { return 'nolist' }
    $r = $list.Current.BoundingRectangle
    if ($r.Width -lt 50 -or $r.Height -lt 50) { return 'norect' }
    $px = [double]$r.X + 12
    $py = [double]$r.Y + [double]$r.Height - 12
    Invoke-ClickAtScreen $ctx $px $py | Out-Null
    Start-Sleep -Milliseconds 200
    try { $still = Get-DomMenuItem $ctx '添加到表情' 0 } catch { $still = $null }
    if ($still) { return 'still' }
    return 'click'
}

function Set-NoActivate($hwnd, [bool]$on) {
    # 主窗口在 Invoke 菜单项时会被系统激活（连 SetForegroundWindow 都抢不回）。
    # 临时加 WS_EX_NOACTIVATE，鼠标消息/Invoke 都不会把窗口带到前台，结束后再恢复。
    try {
        $GWL_EXSTYLE = -20
        $WS_EX_NOACTIVATE = 0x08000000
        $ex = [QqDFg2.N]::GetWindowLong($hwnd, $GWL_EXSTYLE)
        if ($on) { $next = $ex -bor $WS_EX_NOACTIVATE } else { $next = $ex -band (-bnot $WS_EX_NOACTIVATE) }
        [void][QqDFg2.N]::SetWindowLong($hwnd, $GWL_EXSTYLE, $next)
        return $true
    } catch { return $false }
}

function Restore-Foreground($prev, $qq) {
    # 实测 InvokePattern 会让 QQ 自己前台化，并且偶尔连前台窗口都不是 QQ 主窗口
    # （可能是提示框/工具窗），所以不能用“前台必须等于 QQ”当开关，直接尝试还原。
    try {
        if ($prev -eq [System.IntPtr]::Zero) { return $false }
        $fg = [QqDFg2.N]::GetForegroundWindow()
        if ($fg -eq $prev) { return $true }
        $me = [QqDFg2.N]::GetCurrentThreadId()
        $a = [uint32]0; $b = [uint32]0
        [void][QqDFg2.N]::GetWindowThreadProcessId($fg, [ref]$a)
        [void][QqDFg2.N]::GetWindowThreadProcessId($prev, [ref]$b)
        $att1 = [QqDFg2.N]::AttachThreadInput($me, $a, $true)
        $att2 = [QqDFg2.N]::AttachThreadInput($me, $b, $true)
        $done = [QqDFg2.N]::SetForegroundWindow($prev)
        if ($att1) { [void][QqDFg2.N]::AttachThreadInput($me, $a, $false) }
        if ($att2) { [void][QqDFg2.N]::AttachThreadInput($me, $b, $false) }
        Start-Sleep -Milliseconds 60
        if ([QqDFg2.N]::GetForegroundWindow() -eq $prev) { return $true }
        return [bool]$done
    } catch { return $false }
}

function Invoke-MenuItemByName($menus, [string]$label) {
    foreach ($m in $menus) {
        $h = [System.IntPtr][int64]$m.handle
        try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($h) } catch { continue }
        if (-not $root) { continue }
        try { $all = @($root.FindAll($script:Desc, $script:All)) } catch { continue }
        foreach ($n in $all) {
            $name = ''
            try { $name = [string]$n.Current.Name } catch { continue }
            if (-not $name) { continue }
            if ($name -ne $label -and $name -notlike ('*' + $label + '*')) { continue }
            $pat = $null
            try {
                if ($n.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
                    $pat.Invoke()
                    return [pscustomobject]@{ ok = $true; via = 'invoke'; item = $name }
                }
            } catch { }
            $r = $n.Current.BoundingRectangle
            $pt = New-Object QqD.Native+POINT
            $pt.X = [int][math]::Round([double]$r.X + [double]$r.Width / 2)
            $pt.Y = [int][math]::Round([double]$r.Y + [double]$r.Height / 2)
            [void][QqD.Native]::ScreenToClient($h, [ref]$pt)
            $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
            [void][QqD.Native]::SendMessage($h, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
            Start-Sleep -Milliseconds 40
            [void][QqD.Native]::SendMessage($h, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
            Start-Sleep -Milliseconds 40
            [void][QqD.Native]::SendMessage($h, $script:WM_LBUTTONUP, [System.IntPtr]0, $lp)
            return [pscustomobject]@{ ok = $true; via = 'click'; item = $name }
        }
    }
    return [pscustomobject]@{ ok = $false; via = ''; item = ''; error = ('菜单里没找到「' + $label + '」') }
}

# ---------- sticker panel ----------
# The 收藏表情 panel is a normal DOM subtree: Window cls=sticker-panel, cells are
# Group cls=collection-sticker (58x58, 4 per row) whose UIA Name is the user-editable title.
# A background mouse click on a cell sends the sticker immediately (InvokePattern instead only
# drops it into the composer as a draft), so every path here uses window messages.

function Click-ScreenPoint($ctx, [double]$sx, [double]$sy) {
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { throw 'renderer window not found' }
    $pt = New-Object QqD.Native+POINT
    $pt.X = [int][math]::Round($sx)
    $pt.Y = [int][math]::Round($sy)
    [void][QqD.Native]::ScreenToClient($ctx.Handle, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONUP, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 180
}

function Get-PanelNode($root, [int]$tries = 8) {
    for ($i = 0; $i -lt $tries; $i++) {
        $found = $null
        try {
            foreach ($n in $root.FindAll($script:Desc, $script:All)) {
                $cls = ''
                try { $cls = $n.Current.ClassName } catch { continue }
                if (-not $cls) { continue }
                if (($cls -split ' ') -contains 'sticker-panel') { $found = $n; break }
            }
        } catch { $found = $null }
        if ($found) { return $found }
        Start-Sleep -Milliseconds 200
    }
    return $null
}

function Get-EmojiButton($root, [int]$tries = 8) {
    for ($i = 0; $i -lt $tries; $i++) {
        $found = $null
        try {
            foreach ($n in $root.FindAll($script:Desc, $script:All)) {
                try {
                    if ($n.Current.ControlType -ne [System.Windows.Automation.ControlType]::Button) { continue }
                    if ($n.Current.Name -ne '表情') { continue }
                    $found = $n
                    break
                } catch { }
            }
        } catch { $found = $null }
        if ($found) { return $found }
        Start-Sleep -Milliseconds 200
    }
    return $null
}

function Select-StickerTab($ctx, $panel) {
    # The panel remembers whichever tab was last open and QQ ships several layouts, so a name
    # match alone is not enough: prefer the tab labelled 收藏, then try every tab until collection
    # cells actually show up. Returns $true as soon as cells are visible.
    $tabs = @()
    foreach ($n in $panel.FindAll($script:Desc, $script:All)) {
        try {
            $cls = $n.Current.ClassName
            if (-not $cls) { continue }
            if (-not (($cls -split ' ') -contains 'tabs-container-item')) { continue }
            $tabs += $n
        } catch { }
    }
    if (@($tabs).Count -eq 0) { return $false }
    $ordered = @()
    foreach ($t in $tabs) {
        try { if ($t.Current.Name -like '*收藏*') { $ordered += $t } } catch { }
    }
    foreach ($t in $tabs) { if (-not ($ordered -contains $t)) { $ordered += $t } }
    foreach ($t in $ordered) {
        try {
            if ($t.Current.ClassName -like '*tabs-container-item-active*') {
                if (@(Get-StickerCells $panel).Count -gt 0) { return $true }
                continue
            }
        } catch { }
        $r = $t.Current.BoundingRectangle
        if ([double]::IsInfinity($r.X) -or $r.Width -le 0) { continue }
        Click-ScreenPoint $ctx ($r.X + $r.Width / 2) ($r.Y + $r.Height / 2)
        Start-Sleep -Milliseconds 400
        if (@(Get-StickerCells $panel).Count -gt 0) { return $true }
    }
    return $false
}

function Wait-StickerCells($panel, [int]$tries = 10) {
    for ($i = 0; $i -lt $tries; $i++) {
        $cells = @(Get-StickerCells $panel)
        if ($cells.Count -gt 0) { return $cells }
        Start-Sleep -Milliseconds 180
    }
    return @()
}

function Invoke-StickerPanel($ctx, [bool]$open) {
    $root = $ctx.Root
    $panel = Get-PanelNode $root 3
    if ($open -and $panel) {
        [void](Select-StickerTab $ctx $panel)
        if (@(Wait-StickerCells $panel 6).Count -eq 0) {
            [void](Select-StickerTab $ctx $panel)
            [void](Wait-StickerCells $panel 8)
        }
        return $panel
    }
    if (-not $open -and -not $panel) { return $null }
    $btn = Get-EmojiButton $root
    if (-not $btn) { return $null }
    $r = $btn.Current.BoundingRectangle
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y) -or $r.Width -le 0) { return $null }
    Click-ScreenPoint $ctx ($r.X + $r.Width / 2) ($r.Y + $r.Height / 2)
    if ($open) {
        $panel = Get-PanelNode $root 20
        if ($panel) {
            [void](Select-StickerTab $ctx $panel)
            if (@(Wait-StickerCells $panel 8).Count -eq 0) {
                [void](Select-StickerTab $ctx $panel)
                [void](Wait-StickerCells $panel 10)
            }
        }
        return $panel
    }
    Start-Sleep -Milliseconds 400
    return $null
}

function Get-WindowBitmap($ctx) {
    $handle = $ctx.Handle
    $rect = New-Object QqD.Native+RECT
    if (-not [QqD.Native]::GetWindowRect($handle, [ref]$rect)) { return $null }
    $winW = $rect.Right - $rect.Left
    $winH = $rect.Bottom - $rect.Top
    if ($winW -le 0 -or $winH -le 0) { return $null }
    $bmp = New-Object System.Drawing.Bitmap $winW, $winH
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $hdc = $g.GetHdc()
    $ok = $false
    try { $ok = [QqD.Native]::PrintWindow($handle, $hdc, 2) } catch { $ok = $false }
    $g.ReleaseHdc($hdc)
    $g.Dispose()
    if (-not $ok) { $bmp.Dispose(); return $null }
    return [pscustomobject]@{ Bitmap = $bmp; Left = $rect.Left; Top = $rect.Top; Width = $winW; Height = $winH }
}

function Get-StickerCells($panel) {
    $cells = @()
    $i = 0
    foreach ($n in $panel.FindAll($script:Desc, $script:All)) {
        $cls = ''
        try { $cls = $n.Current.ClassName } catch { continue }
        if (-not $cls) { continue }
        $parts = $cls -split ' '
        if (-not ($parts -contains 'collection-sticker')) { continue }
        if ($parts -contains 'collection-sticker-img') { continue }
        $r = $n.Current.BoundingRectangle
        if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y)) { continue }
        if ($r.Width -lt 24 -or $r.Height -lt 24) { continue }
        $cells += [pscustomobject]@{
            Index = $i
            Title = [string]$n.Current.Name
            El    = $n
            X     = [double]$r.X
            Y     = [double]$r.Y
            W     = [double]$r.Width
            H     = [double]$r.Height
        }
        $i += 1
    }
    return $cells
}

function Test-BlankBitmap($bmp) {
    $min = 255
    $max = 0
    $stepX = [math]::Max(1, [int]($bmp.Width / 10))
    $stepY = [math]::Max(1, [int]($bmp.Height / 10))
    for ($x = 0; $x -lt $bmp.Width; $x += $stepX) {
        for ($y = 0; $y -lt $bmp.Height; $y += $stepY) {
            $px = $bmp.GetPixel($x, $y)
            $v = [int](($px.R + $px.G + $px.B) / 3)
            if ($v -lt $min) { $min = $v }
            if ($v -gt $max) { $max = $v }
        }
    }
    return (($max - $min) -lt 10)
}

function Drag-StickerPane($ctx, $panel, [int]$dy) {
    # No ScrollPattern and injected WM_MOUSEWHEEL is ignored, so try dragging the scrollbar /
    # the grid itself with a real press-move-release sequence of pointer messages.
    $vp = Get-StickerViewport $panel
    $rect = $null
    if ($vp) { $rect = $vp.Rect } else {
        $pr = $panel.Current.BoundingRectangle
        if ([double]::IsInfinity($pr.X)) { return $false }
        $rect = [pscustomobject]@{ X = [double]$pr.X; Y = [double]$pr.Y; Width = [double]$pr.Width; Height = [double]$pr.Height }
    }
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { return $false }
    $sx = [int]($rect.X + $rect.Width - 6)
    $sy = [int]($rect.Y + 30)
    $pt = New-Object QqD.Native+POINT
    $pt.X = $sx
    $pt.Y = $sy
    [void][QqD.Native]::ScreenToClient($render, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 60
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
    Start-Sleep -Milliseconds 80
    $steps = 12
    for ($i = 1; $i -le $steps; $i++) {
        $pt.Y = $sy + [int]($dy * $i / $steps)
        [void][QqD.Native]::ScreenToClient($render, [ref]$pt)
        $lpMove = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
        [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]1, $lpMove)
        Start-Sleep -Milliseconds 30
    }
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONUP, [System.IntPtr]0, $lpMove)
    Start-Sleep -Milliseconds 300
    return $true
}
function Scroll-StickersTarget($ctx, $panel, [int]$notches, [bool]$toMain) {
    # Chromium handles WM_MOUSEWHEEL on the TOP-LEVEL window (HWNDMessageHandler), not on the
    # renderer child; if wheel-to-renderer does nothing, send it to the main window instead.
    $r = $panel.Current.BoundingRectangle
    if ([double]::IsInfinity($r.X) -or $r.Width -le 0) { return }
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { return }
    $target = $ctx.Handle
    $sx = [int]($r.X + $r.Width / 2)
    $sy = [int]($r.Y + $r.Height / 2)
    $pt = New-Object QqD.Native+POINT
    $pt.X = $sx
    $pt.Y = $sy
    [void][QqD.Native]::ScreenToClient($ctx.Handle, [ref]$pt)
    $lpMove = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    $lpWheel = [QqD.Native]::MakeLParam($sx, $sy)
    $raw = [int]($notches * 120)
    $d16 = [int]($raw -band 0xFFFF)
    $wp = [System.IntPtr]([int64]($d16 -shl 16))
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lpMove)
    Start-Sleep -Milliseconds 60
    [void][QqD.Native]::SendMessage($target, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lpMove)
    Start-Sleep -Milliseconds 60
    [void][QqD.Native]::SendMessage($target, 0x020A, $wp, $lpWheel)
    Start-Sleep -Milliseconds 400
}
function Scroll-Stickers($ctx, $panel, [int]$notches) {
    $r = $panel.Current.BoundingRectangle
    if ([double]::IsInfinity($r.X) -or $r.Width -le 0) { return }
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) { return }
    $sx = [int]($r.X + $r.Width / 2)
    $sy = [int]($r.Y + $r.Height / 2)
    # WM_MOUSEMOVE wants CLIENT coordinates while WM_MOUSEWHEEL wants SCREEN coordinates;
    # mixing them up leaves the hover outside the panel and the wheel goes nowhere.
    $pt = New-Object QqD.Native+POINT
    $pt.X = $sx
    $pt.Y = $sy
    [void][QqD.Native]::ScreenToClient($render, [ref]$pt)
    $lpMove = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    $lpWheel = [QqD.Native]::MakeLParam($sx, $sy)
    # wParam's high word carries the wheel delta as a SIGNED 16-bit value; mask before shifting,
    # otherwise the negative int64 sign-extension corrupts the delta and Chromium barely scrolls.
    $raw = [int]($notches * 120)
    $d16 = [int]($raw -band 0xFFFF)
    $wp = [System.IntPtr]([int64]($d16 -shl 16))
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lpMove)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lpMove)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, 0x020A, $wp, $lpWheel)
    Start-Sleep -Milliseconds 400
}

function Set-QqWindowTall($ctx, [int]$height) {
    # Temporarily grow the QQNT window so the sticker panel can lay out more rows: the grid
    # viewport is shorter than the panel and has no ScrollPattern, so a full sync needs a
    # taller window. Returns the previous rect so the caller can restore it.
    $rect = New-Object QqD.Native+RECT
    if (-not [QqD.Native]::GetWindowRect($ctx.Handle, [ref]$rect)) { return $null }
    $before = [pscustomobject]@{ X = $rect.Left; Y = $rect.Top; Width = ($rect.Right - $rect.Left); Height = ($rect.Bottom - $rect.Top) }
    if ($height -le $before.Height) { return $before }
    [void][QqD.Native]::SetWindowPos($ctx.Handle, [System.IntPtr]::Zero, $before.X, $before.Y, $before.Width, $height, 0x0004 -bor 0x0010)
    Start-Sleep -Milliseconds 500
    return $before
}

function Restore-QqWindowRect($ctx, $before) {
    if (-not $before) { return }
    [void][QqD.Native]::SetWindowPos($ctx.Handle, [System.IntPtr]::Zero, $before.X, $before.Y, $before.Width, $before.Height, 0x0004 -bor 0x0010)
    Start-Sleep -Milliseconds 300
}

function Get-StickerViewport($panel) {
    # The panel WINDOW rect is bigger than the scrollable grid: the last row of cells is
    # clipped by an inner scroll-view. Cropping by the window rect therefore cuts the
    # bottom row in half. Always clip by the scroll container instead.
    $best = $null
    $all = $panel.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
    foreach ($e in $all) {
        $cls = ''
        try { $cls = [string]$e.Current.ClassName } catch { }
        if (-not $cls) { continue }
        if (-not $cls.Contains('sticker-container') -and -not $cls.Contains('q-scroll-view')) { continue }
        $r = $null
        try { $r = $e.Current.BoundingRectangle } catch { continue }
        if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y) -or $r.Width -lt 40 -or $r.Height -lt 40) { continue }
        if (-not $best -or ($r.Width * $r.Height) -gt ($best.Rect.Width * $best.Rect.Height)) {
            $best = [pscustomobject]@{
                Element = $e
                Rect    = [pscustomobject]@{ X = [double]$r.X; Y = [double]$r.Y; Width = [double]$r.Width; Height = [double]$r.Height }
            }
        }
    }
    return $best
}

function Scroll-StickerPane($viewport) {
    if (-not $viewport) { return $false }
    try {
        $sp = $viewport.Element.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern)
        if (-not $sp.Current.VerticallyScrollable) { return $false }
        $sp.Scroll([System.Windows.Automation.ScrollAmount]::NoAmount, [System.Windows.Automation.ScrollAmount]::SmallIncrement)
        Start-Sleep -Milliseconds 260
        return $true
    } catch { return $false }
}

function Get-StickerHashes($shot, $cells, $clipRect) {
    $md5 = [System.Security.Cryptography.MD5]::Create()
    $out = @()
    foreach ($c in $cells) {
        $cx = [int][math]::Round($c.X - $shot.Left)
        $cy = [int][math]::Round($c.Y - $shot.Top)
        $cw = [int][math]::Round($c.W)
        $ch = [int][math]::Round($c.H)
        if ($cw -lt 8 -or $ch -lt 8) { continue }
        if ($cx -lt 0 -or $cy -lt 0) { continue }
        if ($cx + $cw -gt $shot.Width -or $cy + $ch -gt $shot.Height) { continue }
        if ($clipRect) {
            # Require the WHOLE cell inside the scroll viewport (1px tolerance): a cell that
            # straddles the edge is clipped on screen, so its crop would be a partial sticker.
            if ($c.X -lt ($clipRect.X - 1) -or $c.Y -lt ($clipRect.Y - 1)) { continue }
            if (($c.X + $c.W) -gt ($clipRect.X + $clipRect.Width + 1)) { continue }
            if (($c.Y + $c.H) -gt ($clipRect.Y + $clipRect.Height + 1)) { continue }
        }
        $crop = New-Object System.Drawing.Bitmap $cw, $ch
        $g = [System.Drawing.Graphics]::FromImage($crop)
        $g.DrawImage($shot.Bitmap, (New-Object System.Drawing.Rectangle 0, 0, $cw, $ch), (New-Object System.Drawing.Rectangle $cx, $cy, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()
        if (Test-BlankBitmap $crop) { $crop.Dispose(); continue }
        # Hash a 16x16 downscale instead of the raw crop: scrolling re-renders cells with
        # sub-pixel offsets, so raw bytes differ for the same sticker and would create twins.
        $tiny = New-Object System.Drawing.Bitmap 16, 16
        $tg = [System.Drawing.Graphics]::FromImage($tiny)
        $tg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $tg.DrawImage($crop, (New-Object System.Drawing.Rectangle 0, 0, 16, 16))
        $tg.Dispose()
        $ms = New-Object System.IO.MemoryStream
        $tiny.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
        $bytes = $ms.ToArray()
        $ms.Dispose()
        $tiny.Dispose()
        $hash = ([System.BitConverter]::ToString($md5.ComputeHash($bytes))).Replace('-', '').ToLower().Substring(0, 12)
        $dhash = ''
        $fp = ''
        try { $dhash = [QqD.Img]::DHash($crop, 40) } catch { $dhash = '' }
        try { $fp = [QqD.Img]::Fingerprint($crop, 40) } catch { $fp = '' }
        $script:StickerDir = Join-Path $env:TEMP 'dsh-QQntFishbowl-stickers'
        if (-not (Test-Path -LiteralPath $script:StickerDir)) { [void](New-Item -ItemType Directory -Path $script:StickerDir -Force) }
        $path = Join-Path $script:StickerDir ($hash + '.png')
        if (-not (Test-Path -LiteralPath $path)) { $crop.Save($path, [System.Drawing.Imaging.ImageFormat]::Png) }
        $crop.Dispose()
        $out += [pscustomobject]@{
            index = [int]$c.Index
            title = [string]$c.Title
            hash  = $hash
            dhash = $dhash
            fp    = $fp
            path  = $path
            x     = [double]$c.X
            y     = [double]$c.Y
            w     = [double]$c.W
            h     = [double]$c.H
        }
    }
    return $out
}

function Get-EmojiDir([string]$explicit) {
    # QQ keeps the real collection here as full-size artwork whose file name is the MD5 of the
    # bytes. Deletions in the client never propagate to this folder, so it is an add-only mirror
    # of everything that was ever collected - which makes it a better library source than the
    # 58x58 thumbnails the panel renders.
    if ($explicit -and (Test-Path -LiteralPath $explicit)) { return (Resolve-Path -LiteralPath $explicit).Path }
    $docs = [Environment]::GetFolderPath('MyDocuments')
    if (-not $docs) { return '' }
    $base = Join-Path $docs 'Tencent Files'
    if (-not (Test-Path -LiteralPath $base)) { return '' }
    $found = @()
    foreach ($account in (Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue)) {
        $p = Join-Path $account.FullName 'nt_qq\nt_data\Emoji\personal_emoji\Ori'
        if (Test-Path -LiteralPath $p) {
            $n = @(Get-ChildItem -LiteralPath $p -File -ErrorAction SilentlyContinue).Count
            $found += [pscustomobject]@{ Path = $p; Count = $n }
        }
    }
    if ($found.Count -eq 0) { return '' }
    return ($found | Sort-Object Count -Descending | Select-Object -First 1).Path
}

function Invoke-EmojiScan([string]$explicit) {
    $dir = Get-EmojiDir $explicit
    if (-not $dir) { return [pscustomobject]@{ ok = $false; error = '找不到 QQ 表情目录（Tencent Files\<QQ号>\nt_qq\nt_data\Emoji\personal_emoji\Ori）' } }
    $items = @()
    foreach ($f in (Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue)) {
        $ext = $f.Extension.ToLower()
        if ('.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp' -notcontains $ext) { continue }
        $id = [System.IO.Path]::GetFileNameWithoutExtension($f.Name).ToLower()
        $dhash = ''
        $fp = ''
        try { $dhash = [QqD.Img]::DHashFile($f.FullName, 40) } catch { $dhash = '' }
        try { $fp = [QqD.Img]::FingerprintFile($f.FullName, 40) } catch { $fp = '' }
        $items += [pscustomobject]@{
            id    = $id
            file  = $f.Name
            path  = $f.FullName
            bytes = [int64]$f.Length
            mtime = $f.LastWriteTimeUtc.ToString('o')
            dhash = $dhash
            fp    = $fp
        }
    }
    return [pscustomobject]@{ ok = $true; dir = $dir; count = $items.Count; items = $items }
}

function Get-StickerList($ctx) {
    # The panel cannot be scrolled programmatically (no ScrollPattern, injected wheel ignored),
    # so this reads only the cells that are FULLY inside the grid viewport. Partial cells are
    # reported instead of cropped, because a clipped crop is what produced broken stickers.
    # The panel is deliberately left OPEN: the user can scroll it in QQ and sync again, and
    # syncs merge by pixel hash so nothing is duplicated.
    $panel = Get-PanelNode $ctx.Root 3
    $weOpened = $false
    if (-not $panel) {
        $panel = Invoke-StickerPanel $ctx $true
        $weOpened = $true
    }
    if (-not $panel) { return [pscustomobject]@{ ok = $false; error = '表情面板没有打开（QQ 没有聊天窗口，或面板按钮不可用）' } }
    if ($weOpened) { [void](Select-StickerTab $ctx $panel) ; Start-Sleep -Milliseconds 120 }
    $cells = @(Wait-StickerCells $panel 10)
    if ($cells.Count -eq 0) {
        [void](Select-StickerTab $ctx $panel)
        Start-Sleep -Milliseconds 250
        $cells = @(Wait-StickerCells $panel 8)
    }
    if ($cells.Count -eq 0) { return [pscustomobject]@{ ok = $false; error = '表情面板里没有收藏表情（面板可能停在「默认表情」页）' } }
    $viewport = Get-StickerViewport $panel
    $clipRect = $null
    if ($viewport) { $clipRect = $viewport.Rect }
    # Visible cells are cheap to hash from one bitmap; the rest are revealed one by one with
    # ScrollItemPattern so the library ends up covering the whole collection, not one screenful.
    $shot = Get-WindowBitmap $ctx
    if (-not $shot) { return [pscustomobject]@{ ok = $false; error = '截取 QQ 窗口失败' } }
    $items = @(Get-StickerHashes $shot $cells $clipRect)
    $shot.Bitmap.Dispose()
    $done = @{}
    foreach ($it in $items) { $done[[int]$it.index] = $true }
    $rest = @()
    foreach ($c in $cells) { if (-not $done.ContainsKey([int]$c.Index)) { $rest += $c } }
    if ($rest.Count -gt 0) {
        foreach ($extra in (Get-AllStickerCells $ctx $panel $rest)) { $items += $extra }
    }
    # A cell can yield no item (blank/skip) or an item without fp (fingerprint failed). Either way
    # it is unreadable; count the gap against the total cells so a partial scan never becomes
    # "authoritative" and silently drops favourites from the JS-side library.
    $usable = @($items | Where-Object { $_.fp }).Count
    $partial = [Math]::Max(0, $cells.Count - $usable)
    if ($items.Count -eq 0) { return [pscustomobject]@{ ok = $false; error = '表情面板里读不到任何表情（面板可能停在「默认表情」页）' } }
    return [pscustomobject]@{
        ok       = $true
        dir      = $script:StickerDir
        seen     = $items.Count
        usable   = $usable
        items    = $items
        panel    = $cells.Count
        partial  = $partial
        viewport = $clipRect
        open     = $true
    }
}
function Get-CellCrop($ctx, $cell, [int]$settle = 160) {
    # Cells that sit outside the visible grid still exist in the tree, so ScrollItemPattern can
    # bring any of them into view (verified: cell y=1252 -> 1042) and the panel stays open.
    try {
        $p = $null
        if ($cell.El -and $cell.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
            ([System.Windows.Automation.ScrollItemPattern]$p).ScrollIntoView()
            Start-Sleep -Milliseconds $settle
        }
    } catch { }
    $r = $null
    try { $r = $cell.El.Current.BoundingRectangle } catch { return $null }
    if (-not $r) { return $null }
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y)) { return $null }
    $shot = Get-WindowBitmap $ctx
    if (-not $shot) { return $null }
    $cx = [int][math]::Round($r.X - $shot.Left)
    $cy = [int][math]::Round($r.Y - $shot.Top)
    $cw = [int][math]::Round($r.Width)
    $ch = [int][math]::Round($r.Height)
    $result = $null
    if ($cw -ge 8 -and $ch -ge 8 -and $cx -ge 0 -and $cy -ge 0 -and ($cx + $cw) -le $shot.Width -and ($cy + $ch) -le $shot.Height) {
        $crop = New-Object System.Drawing.Bitmap $cw, $ch
        $g = [System.Drawing.Graphics]::FromImage($crop)
        $g.DrawImage($shot.Bitmap, (New-Object System.Drawing.Rectangle 0, 0, $cw, $ch), (New-Object System.Drawing.Rectangle $cx, $cy, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()
        if (-not (Test-BlankBitmap $crop)) {
            $hash = ''
            try {
                $tiny = New-Object System.Drawing.Bitmap 16, 16
                $tg = [System.Drawing.Graphics]::FromImage($tiny)
                $tg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
                $tg.DrawImage($crop, (New-Object System.Drawing.Rectangle 0, 0, 16, 16))
                $tg.Dispose()
                $ms = New-Object System.IO.MemoryStream
                $tiny.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
                $md5 = [System.Security.Cryptography.MD5]::Create()
                $hash = ([System.BitConverter]::ToString($md5.ComputeHash($ms.ToArray()))).Replace('-', '').ToLower().Substring(0, 12)
                $ms.Dispose()
                $tiny.Dispose()
            } catch { $hash = '' }
            $dhash = ''
            $fp = ''
            try { $dhash = [QqD.Img]::DHash($crop, 40) } catch { $dhash = '' }
            try { $fp = [QqD.Img]::Fingerprint($crop, 40) } catch { $fp = '' }
            $result = [pscustomobject]@{
                index = [int]$cell.Index
                title = [string]$cell.Title
                hash  = $hash
                dhash = $dhash
                fp    = $fp
                x     = [double]$r.X
                y     = [double]$r.Y
                w     = [double]$r.Width
                h     = [double]$r.Height
            }
        }
        $crop.Dispose()
    }
    $shot.Bitmap.Dispose()
    return $result
}

function Get-AllStickerCells($ctx, $panel, $cells) {
    # Fingerprint every cell, scrolling the grid as needed. This is what lets the library cover
    # all ~38 collected stickers instead of only the ~14 that happen to be visible.
    $out = @()
    foreach ($c in $cells) {
        $item = Get-CellCrop $ctx $c
        if ($item) { $out += $item }
    }
    return $out
}

function Find-StickerCell($ctx, $panel, $cells, [string]$hash, [string]$dhash, [string]$fp, [string]$title, [int]$maxDist = 14, [int]$maxFp = 60) {
    $byIndex = @{}
    foreach ($c in $cells) { $byIndex[[int]$c.Index] = $c }
    # Fast path: cells that are already visible, hashed from a single window bitmap.
    $shot = Get-WindowBitmap $ctx
    if ($shot) {
        $vp = Get-StickerViewport $panel
        $clipRect = $null
        if ($vp) { $clipRect = $vp.Rect }
        $visible = @(Get-StickerHashes $shot $cells $clipRect)
        $shot.Bitmap.Dispose()
        if ($hash) {
            foreach ($it in $visible) { if ($it.hash -eq $hash) { return [pscustomobject]@{ cell = $byIndex[[int]$it.index]; matchedBy = 'hash' } } }
        }
        if ($fp) {
            $best = $null
            $bestScore = 1001
            foreach ($it in $visible) {
                if (-not $it.fp) { continue }
                $score = [QqD.Img]::FpDistance($fp, $it.fp)
                if ($score -lt $bestScore) { $bestScore = $score; $best = $it }
            }
            if ($best -and $bestScore -le $maxFp) { return [pscustomobject]@{ cell = $byIndex[[int]$best.index]; matchedBy = ('fp:' + $bestScore) } }
        }
    }
    if ($title) {
        foreach ($c in $cells) { if ($c.Title -eq $title) { return [pscustomobject]@{ cell = $c; matchedBy = 'title' } } }
    }
    if (-not $fp -and -not $dhash -and -not $hash) { return $null }
    # Deep path: scroll through every cell and compare fingerprints.
    $bestCell = $null
    $bestScore = 1001
    $secondScore = 1001
    $bestDist = 65
    foreach ($c in $cells) {
        $item = Get-CellCrop $ctx $c
        if (-not $item) { continue }
        if ($hash -and $item.hash -eq $hash) { return [pscustomobject]@{ cell = $c; matchedBy = 'hash(scan)' } }
        if ($fp -and $item.fp) {
            $score = [QqD.Img]::FpDistance($fp, $item.fp)
            if ($score -lt $bestScore) {
                $secondScore = $bestScore
                $bestScore = $score
                $bestCell = $c
            } elseif ($score -lt $secondScore) {
                $secondScore = $score
            }
        }
        if ($dhash -and $item.dhash) {
            $d = [QqD.Img]::Distance($dhash, $item.dhash)
            if ($d -lt $bestDist) { $bestDist = $d }
        }
    }
    if ($bestCell -and $bestScore -le $maxFp) {
        # Two stickers can look nearly identical (the same character in different poses), so
        # refuse to guess when the runner-up is just as close - sending the wrong sticker is
        # worse than not sending one.
        if (($secondScore - $bestScore) -lt 12) {
            return [pscustomobject]@{ cell = $null; matchedBy = ('ambiguous:' + $bestScore + '/' + $secondScore) }
        }
        return [pscustomobject]@{ cell = $bestCell; matchedBy = ('fp-scan:' + $bestScore) }
    }
    # A few stickers (animated ones, or ones QQ renders with a different crop) sit in the 60-95 band.
    # Accept them only when they are clearly ahead of the runner-up, so the ambiguity guard stays.
    if ($bestCell -and $bestScore -le 95 -and ($secondScore - $bestScore) -ge 15) {
        return [pscustomobject]@{ cell = $bestCell; matchedBy = ('fp-loose:' + $bestScore) }
    }
    return $null
}

function Get-CellImageBase64($ctx, $cell, [int]$settle = 200) {
    # A sticker that only lives in the panel (QQ has not written its artwork to disk yet) has no
    # full-size file, so the library keeps a small crop of the cell as its thumbnail instead.
    try {
        $p = $null
        if ($cell.El -and $cell.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
            ([System.Windows.Automation.ScrollItemPattern]$p).ScrollIntoView()
            Start-Sleep -Milliseconds $settle
        }
    } catch { }
    $r = $null
    try { $r = $cell.El.Current.BoundingRectangle } catch { return '' }
    if (-not $r) { return '' }
    if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y)) { return '' }
    $shot = Get-WindowBitmap $ctx
    if (-not $shot) { return '' }
    $encoded = ''
    $cx = [int][math]::Round($r.X - $shot.Left)
    $cy = [int][math]::Round($r.Y - $shot.Top)
    $cw = [int][math]::Round($r.Width)
    $ch = [int][math]::Round($r.Height)
    if ($cw -ge 8 -and $ch -ge 8 -and $cx -ge 0 -and $cy -ge 0 -and ($cx + $cw) -le $shot.Width -and ($cy + $ch) -le $shot.Height) {
        $crop = New-Object System.Drawing.Bitmap $cw, $ch
        $g = [System.Drawing.Graphics]::FromImage($crop)
        $g.DrawImage($shot.Bitmap, (New-Object System.Drawing.Rectangle 0, 0, $cw, $ch), (New-Object System.Drawing.Rectangle $cx, $cy, $cw, $ch), [System.Drawing.GraphicsUnit]::Pixel)
        $g.Dispose()
        if (-not (Test-BlankBitmap $crop)) {
            try {
                $ms = New-Object System.IO.MemoryStream
                $crop.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
                $encoded = [System.Convert]::ToBase64String($ms.ToArray())
                $ms.Dispose()
            } catch { $encoded = '' }
        }
        $crop.Dispose()
    }
    $shot.Bitmap.Dispose()
    return $encoded
}

function Invoke-CellImage($ctx, [string]$fp = '', [string]$title = '', [int]$index = -1) {
    # Returns a PNG (base64) of one panel cell so panel-only library entries can show a thumbnail.
    $panel = Invoke-StickerPanel $ctx $true
    if (-not $panel) { return [pscustomobject]@{ ok = $false; error = '表情面板没有打开' } }
    try {
        $cells = @(Wait-StickerCells $panel 10)
        if ($cells.Count -eq 0) { return [pscustomobject]@{ ok = $false; error = '表情面板里没有收藏表情（面板可能停在默认表情页）' } }
        $target = $null
        $matchedBy = ''
        if ($index -ge 0 -and $index -lt $cells.Count) {
            $target = $cells[$index]
            $matchedBy = 'index'
        }
        if (-not $target -and $fp) {
            $bestScore = 1001
            $bestCell = $null
            foreach ($c in $cells) {
                $crop = Get-CellCrop $ctx $c
                if (-not $crop -or -not $crop.fp) { continue }
                $score = [QqD.Img]::FpDistance($fp, $crop.fp)
                if ($score -lt $bestScore) { $bestScore = $score; $bestCell = $c }
            }
            if ($bestCell -and $bestScore -le 110) { $target = $bestCell; $matchedBy = ('fp:' + $bestScore) }
        }
        if (-not $target -and $title) {
            foreach ($c in $cells) {
                if ([string]$c.Title -eq $title) { $target = $c; $matchedBy = 'title'; break }
            }
        }
        if (-not $target) { return [pscustomobject]@{ ok = $false; error = '面板里找不到这张表情' } }
        $png = Get-CellImageBase64 $ctx $target 220
        if (-not $png) { return [pscustomobject]@{ ok = $false; error = '这张表情还没画出来' } }
        return [pscustomobject]@{ ok = $true; title = [string]$target.Title; png = $png; matchedBy = $matchedBy; seen = @($cells).Count }
    } finally {
        [void](Invoke-StickerPanel $ctx $false)
    }
}

function Invoke-SendSticker($ctx, [string]$hash, [string]$title, [int]$index = -1, [string]$dhash = '', [string]$fp = '', [int]$maxDist = 14, [int]$maxFp = 60, $guardReq = $null) {
    $guardAtStart = $null
    if ($guardReq) {
        $guardAtStart = Test-SendContext $ctx $guardReq $true
        if (-not $guardAtStart.ok) {
            return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = $guardAtStart.code; error = ('未发送：' + $guardAtStart.error); title = ''; hash = $hash; matchedBy = ''; index = -1; closed = $true; viaEnter = $false }
        }
    }
    $panel = Invoke-StickerPanel $ctx $true
    if (-not $panel) { return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'panel_not_open'; error = '表情面板没有打开' } }
    $cells = @(Wait-StickerCells $panel 10)
    if ($cells.Count -eq 0) { [void](Invoke-StickerPanel $ctx $false); return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'no_stickers'; error = '表情面板里没有收藏表情（面板可能停在默认表情页）' } }
    $matched = $null
    $matchedBy = ''
    if ($index -ge 0 -and $index -lt @($cells).Count) {
        $matched = @($cells)[$index]
        $matchedBy = 'index'
    }
    if (-not $matched -and ($hash -or $dhash -or $fp -or $title)) {
        $found = Find-StickerCell $ctx $panel $cells $hash $dhash $fp $title $maxDist $maxFp
        if ($found) {
            $matched = $found.cell
            $matchedBy = $found.matchedBy
        }
    }
    if (-not $matched) {
        [void](Invoke-StickerPanel $ctx $false)
        if ($matchedBy -like 'ambiguous:*') {
            return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'ambiguous_sticker'; error = ('有多张表情看起来几乎一样，无法确定是哪一张（' + $matchedBy + '），请改个标题或删掉重复的'); seen = @($cells).Count }
        }
        return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'sticker_not_found'; error = '面板里找不到这张表情（可能已被删除，请重新同步表情库）'; seen = @($cells).Count }
    }
    # The grid may have been scrolled while matching, so bring the cell back into view and read a
    # fresh rectangle before clicking it - a stale one would click the wrong sticker.
    $clickRect = $null
    try {
        $p2 = $null
        if ($matched.El -and $matched.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p2)) {
            ([System.Windows.Automation.ScrollItemPattern]$p2).ScrollIntoView()
            Start-Sleep -Milliseconds 160
        }
        $clickRect = $matched.El.Current.BoundingRectangle
    } catch { $clickRect = $null }
    if (-not $clickRect) {
        [void](Invoke-StickerPanel $ctx $false)
        return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'no_click_rect'; error = '找不到这张表情的可见位置' }
    }
    # Re-verify the chat right before clicking: the panel can take seconds to open/match, and a
    # click on a cell sends (or drafts) into whichever chat is open at that moment.
    if ($guardReq) {
        $guard = Test-SendContext $ctx $guardReq $true
        if (-not $guard.ok) {
            [void](Invoke-StickerPanel $ctx $false)
            return [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = $guard.code; error = ('未发送：' + $guard.error); title = ''; hash = $hash; matchedBy = ''; index = -1; closed = $true; viaEnter = $false }
        }
    }
    $script:StickerClicked = $false
    Click-ScreenPoint $ctx ($clickRect.X + $clickRect.Width / 2) ($clickRect.Y + $clickRect.Height / 2)
    $script:StickerClicked = $true
    Start-Sleep -Milliseconds 500
    $stillOpen = $null -ne (Get-PanelNode $ctx.Root 3)
    if ($stillOpen) { [void](Invoke-StickerPanel $ctx $false) }
    # QQ is inconsistent here: normally a click on a cell sends the sticker straight away, but
    # sometimes it only drops it into the composer as a draft (the same thing InvokePattern
    # does). In that case the editor holds an `editor-el--inline-block` node and Enter sends it.
    $sentByEnter = $false
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -ne [System.IntPtr]::Zero) {
        $draft = $null
        foreach ($n in $ctx.Root.FindAll($script:Desc, $script:All)) {
            try {
                if ($n.Current.ClassName -like '*editor-el--inline-block*') { $draft = $n; break }
            } catch { }
        }
        if ($draft) {
            # A click normally sends immediately; a draft needs Enter. Never press Enter if the
            # chat changed meanwhile: the sticker may already have been sent by the click itself.
            if ($guardReq) {
                $guard = Test-SendContext $ctx $guardReq $true
                if (-not $guard.ok) {
                    return [pscustomobject]@{ ok = $true; clicked = $true; submitted = $false; delivery = 'uncertain'; code = $guard.code; error = ('表情已点进输入框，但会话随后发生变化（' + $guard.error + '），未按回车；可能已发出，请勿重复发送'); title = $matched.Title; hash = $hash; matchedBy = $matchedBy; index = $matched.Index; closed = (-not $stillOpen); viaEnter = $false }
                }
            }
            Send-Vk $render 0x0D 1
            Start-Sleep -Milliseconds 600
            $sentByEnter = $true
        }
    }
    return [pscustomobject]@{ ok = $true; clicked = $true; submitted = $true; delivery = 'sent'; code = ''; error = ''; title = $matched.Title; hash = $hash; matchedBy = $matchedBy; index = $matched.Index; closed = (-not $stillOpen); viaEnter = $sentByEnter }
}

function Invoke-MatchSticker($ctx, [string]$hash, [string]$title, [int]$index = -1, [string]$dhash = '', [string]$fp = '', [int]$maxDist = 14, [int]$maxFp = 60) {
    # Same lookup as Invoke-SendSticker but never clicks: used by the "检测表情库" button to
    # tell whether every library entry still exists in the panel, without spamming the chat.
    $panel = Invoke-StickerPanel $ctx $true
    if (-not $panel) { return [pscustomobject]@{ ok = $false; error = '表情面板没有打开' } }
    try {
        $cells = @(Wait-StickerCells $panel 10)
        if ($cells.Count -eq 0) { return [pscustomobject]@{ ok = $false; error = '表情面板里没有收藏表情（面板可能停在默认表情页）' } }
        $matched = $null
        $matchedBy = ''
        if ($index -ge 0 -and $index -lt @($cells).Count) {
            $matched = @($cells)[$index]
            $matchedBy = 'index'
        }
        if (-not $matched -and ($hash -or $dhash -or $fp -or $title)) {
            $found = Find-StickerCell $ctx $panel $cells $hash $dhash $fp $title $maxDist $maxFp
            if ($found) { $matched = $found.cell; $matchedBy = $found.matchedBy }
        }
        if (-not $matched) {
            $message = $(if ($matchedBy -like 'ambiguous:*') { '有多张表情看起来几乎一样（' + $matchedBy + '）' } else { '面板里找不到这张表情（可能已被删除，请重新同步表情库）' })
            return [pscustomobject]@{ ok = $false; error = $message; seen = @($cells).Count }
        }
        return [pscustomobject]@{ ok = $true; title = $matched.Title; matchedBy = $matchedBy; index = $matched.Index; seen = @($cells).Count }
    } finally {
        [void](Invoke-StickerPanel $ctx $false)
    }
}

function Invoke-CheckStickers($ctx, $entries) {
    # One panel session for the whole library: opening/closing the panel per entry made it flicker
    # (which looked like a double click on the 表情 button), so everything is compared at once.
    $list = Get-StickerList $ctx
    if (-not $list.ok) { return [pscustomobject]@{ ok = $false; error = $list.error } }
    $panel = @($list.items)
    $matched = 0
    $missing = @()
    $ambiguous = @()
    $loose = @()
    foreach ($entry in $entries) {
        $hash = [string]$entry.hash
        $fp = [string]$entry.fp
        $title = [string]$entry.title
        $best = 1001
        $second = 1001
        $bestItem = $null
        foreach ($item in $panel) {
            if ($hash -and $item.hash -eq $hash) { $best = 0; $bestItem = $item; break }
            if (-not $fp -or -not $item.fp) { continue }
            $score = [QqD.Img]::FpDistance($fp, $item.fp)
            if ($score -lt $best) { $second = $best; $best = $score; $bestItem = $item }
            elseif ($score -lt $second) { $second = $score }
        }
        if ($bestItem -and $best -le 60 -and ($second -ge 1001 -or ($second - $best) -ge 12)) {
            $matched += 1
        } elseif ($bestItem -and $best -le 95 -and ($second - $best) -ge 15) {
            # Same loose band as Find-StickerCell: accept when clearly ahead of the runner-up.
            $matched += 1
            $loose += [pscustomobject]@{ hash = $hash; title = $title; best = $best }
        } elseif ($bestItem -and $best -le 60) {
            $ambiguous += [pscustomobject]@{ hash = $hash; title = $title; best = $best; second = $second }
        } else {
            $missing += [pscustomobject]@{ hash = $hash; title = $title; best = $best }
        }
    }
    [void](Invoke-StickerPanel $ctx $false)
    return [pscustomobject]@{
        ok        = $true
        total     = @($entries).Count
        matched   = $matched
        missing   = $missing
        ambiguous = $ambiguous
        loose     = $loose
        panel     = $panel.Count
    }
}

# ---------- sender identity ----------
# A message row only carries its sender's display name. The QQ number (the stable identity that
# survives renames) lives behind the avatar: a background click opens the profile card, a top-level
# window titled 资料卡, which shows "QQ <number>" plus the nickname. Everything here runs on window
# messages, so QQ stays in the background; the card is closed again immediately.

function Get-QqPids {
    return @(Get-Process -Name QQ -ErrorAction SilentlyContinue | ForEach-Object { [int]$_.Id })
}

function Find-ProfileCard([int[]]$pids) {
    foreach ($procId in $pids) {
        foreach ($w in (Get-TopWindows $procId)) {
            if ($w.Title -notmatch '^资料卡') { continue }
            $el = [System.Windows.Automation.AutomationElement]::FromHandle($w.Handle)
            if ($el) { return [pscustomobject]@{ Handle = $w.Handle; Root = $el; Title = $w.Title } }
        }
    }
    return $null
}

function Close-ProfileCard($card) {
    if (-not $card) { return }
    try { [void][QqD.Native]::SendMessage($card.Handle, 0x0010, [System.IntPtr]::Zero, [System.IntPtr]::Zero) } catch { }
}

function Read-CardIdentity($card, [string]$fallback = '') {
    # Walk every named node in document order: the QQ number is a plain text node right after the
    # `QQ ` label, but its control type is not always Text, so matching only Text nodes misses it.
    $texts = @()
    $header = ''
    foreach ($n in $card.Root.FindAll($script:Desc, $script:All)) {
        try { $c = $n.Current } catch { continue }
        if (-not $c.Name) { continue }
        if ($c.ClassName -like '*header-name*' -and -not $header) { $header = [string]$c.Name }
        $texts += [string]$c.Name
    }
    $uin = ''
    for ($i = 0; $i -lt $texts.Count; $i++) {
        if ($texts[$i] -match '^\s*QQ\s*$' -and ($i + 1) -lt $texts.Count) {
            $digits = ($texts[$i + 1] -replace '[^\d]', '')
            if ($digits) { $uin = $digits; break }
        }
    }
    if (-not $uin) {
        foreach ($t in $texts) {
            $m = [regex]::Match($t, '(?<!\d)(\d{6,12})(?!\d)')
            if ($m.Success) { $uin = $m.Groups[1].Value; break }
        }
    }
    # The header button's accessible name is sometimes a sentence ("查看X的个人主页"), so unwrap it
    # instead of storing that as the nickname.
    $nickname = [string]$header
    if ($nickname -match '^查看(.+?)(的)?(个人主页|资料卡|头像)?$') { $nickname = [string]$matches[1] }
    if ($nickname -match '个人主页|资料卡|的头像|^查看') { $nickname = '' }
    if (-not $nickname) { $nickname = [string]$fallback }
    return [pscustomobject]@{ uin = $uin; nickname = $nickname; nodes = $texts.Count }
}

function Normalize-DisplayName([string]$value) {
    if (-not $value) { return '' }
    $t = [string]$value
    $t = $t -replace '[\u200B-\u200D\uFEFF\u00A0]', ''
    try { $t = $t.Normalize([System.Text.NormalizationForm]::FormKC) } catch { }
    return $t.Trim()
}

# QQ shows a member's display name on the avatar element, but the string we read off a new message
# can differ from it by an invisible character, a full-width form, or a trailing ellipsis when the
# label is clipped. Compare loosely instead of demanding byte equality.
function Test-SameDisplayName([string]$left, [string]$right) {
    $a = Normalize-DisplayName $left
    $b = Normalize-DisplayName $right
    if (-not $a -or -not $b) { return $false }
    if ($a -ceq $b) { return $true }
    $ta = $a -replace '(\u2026|\.\.\.)\s*$', ''
    $tb = $b -replace '(\u2026|\.\.\.)\s*$', ''
    if ($tb.Length -ge 2 -and $a.StartsWith($tb)) { return $true }
    if ($ta.Length -ge 2 -and $b.StartsWith($ta)) { return $true }
    return $false
}

function Invoke-Whois($ctx, [string]$name, [int]$timeoutMs = 3000, [double]$targetY = 0, $guardReq = $null) {
    $started = Get-Date
    $elapsed = { [int]((Get-Date) - $started).TotalMilliseconds }
    if (-not $name) { return [pscustomobject]@{ ok = $false; error = '昵称不能为空'; name = ''; uin = ''; ms = 0 } }
    if ($guardReq) {
        $guard = Test-SendContext $ctx $guardReq $false
        if (-not $guard.ok) {
            return [pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消识别发送人：' + $guard.error); name = $name; uin = ''; nickname = ''; ms = (& $elapsed) }
        }
    }
    $pids = Get-QqPids
    $stale = Find-ProfileCard $pids
    if ($stale) { Close-ProfileCard $stale; Start-Sleep -Milliseconds 250 }
    $paneTop = 0.0
    $paneBottom = 0.0
    foreach ($n in $ctx.Root.FindAll($script:Desc, $script:All)) {
        try { $c = $n.Current } catch { continue }
        if ($c.ControlType -eq [System.Windows.Automation.ControlType]::Pane -and $c.Name -eq '消息列表') {
            $pr = $c.BoundingRectangle
            $paneTop = [double]$pr.Y
            $paneBottom = [double]$pr.Y + [double]$pr.Height
            break
        }
    }
    $targets = @()
    $seen = @()
    $rows = 0
    foreach ($m in $ctx.Root.FindAll($script:Desc, $script:All)) {
        try { if ($m.Current.ClassName -ne 'message') { continue } } catch { continue }
        $rows += 1
        $names = @()
        $rects = @()
        foreach ($n in $m.FindAll($script:Desc, $script:All)) {
            try { $cls = $n.Current.ClassName } catch { continue }
            if ($cls -notlike 'avatar-span*') { continue }
            $rects += $n.Current.BoundingRectangle
            $nm = [string]$n.Current.Name
            if ($nm) { $names += $nm }
        }
        if ($rects.Count -eq 0) { continue }
        $nameHit = $false
        foreach ($nm in $names) { if (Test-SameDisplayName $nm $name) { $nameHit = $true; break } }
        $rowY = 0.0
        try { $rowY = [double]$m.Current.BoundingRectangle.Y } catch { $rowY = 0.0 }
        # The row we just parsed is the freshest evidence: if QQ has not painted a name on it yet,
        # fall back to geometry so a nameless avatar row can still be opened.
        $geomHit = $false
        if (-not $nameHit -and $targetY -gt 0 -and $names.Count -eq 0 -and [Math]::Abs($rowY - $targetY) -le 48) { $geomHit = $true }
        foreach ($nm in $names) { if ($seen -notcontains $nm) { $seen += $nm } }
        if (-not ($nameHit -or $geomHit)) { continue }
        foreach ($r in $rects) {
            if ($r.Width -lt 4 -or $r.Height -lt 4) { continue }
            $visible = ($paneTop -eq 0) -or (($r.Y -ge $paneTop) -and (($r.Y + $r.Height) -le $paneBottom))
            $targets += [pscustomobject]@{ Rect = $r; Visible = $visible; Y = [double]$r.Y; ByName = $nameHit }
        }
    }
    if ($targets.Count -eq 0) {
        $sample = ''
        if ($seen.Count -gt 0) {
            $take = @($seen | Select-Object -Last 8)
            $sample = '；已加载 ' + $rows + ' 行，头像：' + ($take -join '、')
        }
        return [pscustomobject]@{ ok = $false; error = ('当前会话里没找到「' + $name + '」的消息头像' + $sample); name = $name; uin = ''; ms = (& $elapsed) }
    }
    # Bottom-most rows first: the newest message is the one guaranteed to be fully on screen and
    # not tucked under the chat header.
    $ordered = @($targets | Where-Object { $_.ByName -and $_.Visible } | Sort-Object Y -Descending)
    if ($ordered.Count -eq 0) { $ordered = @($targets | Where-Object { $_.ByName } | Sort-Object Y -Descending) }
    $byName = $ordered.Count -gt 0
    if (-not $byName) { $ordered = @($targets | Sort-Object Y -Descending) }
    $card = $null
    $tries = [Math]::Min(3, $ordered.Count)
    for ($t = 0; $t -lt $tries; $t++) {
        $pick = $ordered[$t]
        if ($guardReq) {
            $guard = Test-SendContext $ctx $guardReq $false
            if (-not $guard.ok) {
                return [pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消识别发送人：' + $guard.error); name = $name; uin = ''; nickname = ''; ms = (& $elapsed) }
            }
        }
        Click-ScreenPoint $ctx ($pick.Rect.X + $pick.Rect.Width / 2) ($pick.Rect.Y + $pick.Rect.Height / 2)
        $deadline = (Get-Date).AddMilliseconds([Math]::Max(1200, [int]($timeoutMs / [Math]::Max(1, $tries))))
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 100
            $card = Find-ProfileCard $pids
            if ($card) { break }
        }
        if ($card) { break }
    }
    if (-not $card) {
        $deadline = (Get-Date).AddMilliseconds(1500)
        while ((Get-Date) -lt $deadline) {
            Start-Sleep -Milliseconds 100
            $card = Find-ProfileCard $pids
            if ($card) { break }
        }
    }
    if (-not $card) {
        return [pscustomobject]@{ ok = $false; error = '资料卡没有弹出来'; name = $name; uin = ''; ms = (& $elapsed) }
    }
    if ($guardReq) {
        $guard = Test-SendContext $ctx $guardReq $false
        if (-not $guard.ok) {
            Close-ProfileCard $card
            return [pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消识别发送人：' + $guard.error); name = $name; uin = ''; nickname = ''; ms = (& $elapsed) }
        }
    }
    # The card paints the name first and the QQ number a little later (it comes from the server),
    # so read it a few times before giving up.
    $info = $null
    $readDeadline = (Get-Date).AddMilliseconds(1500)
    while ($true) {
        $info = Read-CardIdentity $card $name
        if ($info.uin) { break }
        if ((Get-Date) -ge $readDeadline) { break }
        Start-Sleep -Milliseconds 150
    }
    Close-ProfileCard $card
    Start-Sleep -Milliseconds 200
    $left = Find-ProfileCard $pids
    if ($left) { Close-ProfileCard $left }
    $ms = & $elapsed
    if (-not $info.uin) {
        return [pscustomobject]@{ ok = $false; error = ('资料卡里没读到 QQ 号（节点 ' + $info.nodes + ' 个）'); name = $name; nickname = $info.nickname; uin = ''; ms = $ms }
    }
    # Make sure the opened card really belongs to that name, even for named rows: a burst of new
    # messages can shift rows between the scan and the click, and binding a wrong QQ number to a
    # name would poison every later lookup (audit A20). Read-CardIdentity falls back to the requested
    # name when the card exposes no header, so this only rejects a card that names someone else.
    if ($info.nickname -and -not (Test-SameDisplayName $info.nickname $name)) {
        return [pscustomobject]@{ ok = $false; error = ('点开的资料卡是「' + $info.nickname + '」，和「' + $name + '」对不上'); name = $name; nickname = $info.nickname; uin = ''; ms = $ms }
    }
    return [pscustomobject]@{ ok = $true; code = ''; name = $name; uin = $info.uin; nickname = $info.nickname; ms = $ms; error = '' }
}

# ---------- send / delayed-operation guards ----------
# Every operation that types into QQ, sends something, or acts on a message row is planned for
# one concrete chat. The Node side's cached state can lag behind a manual switch, so the request
# carries the chat identity it was planned for (target/chatType/self/hwnd/pid) and the driver
# re-reads the live QQ window right before acting (audit A01/A20; peer review M01/M16). Anything
# that cannot be proven to be the same chat / account / window is refused instead of guessed.

function Normalize-ChatText([string]$value) {
    if ($null -eq $value) { return '' }
    return (([string]$value) -replace "`r", '' -replace "`n", '').Trim()
}

function New-SendOutcome($fields) {
    $base = [ordered]@{
        ok             = $false
        sent           = $false
        submitted      = $false
        delivery       = 'not_sent'
        code           = ''
        error          = ''
        target         = ''
        chat           = ''
        chatKind       = ''
        self           = ''
        hwnd           = [int64]0
        pid            = 0
        typed          = ''
        expected       = ''
        original       = ''
        encodeReplaced = $false
        inputVerified  = $false
        confirmed      = $null
        cleared        = $false
        draftCleared   = $false
        editorBefore   = ''
        editorAfter    = ''
        guard          = ''
        postGuard      = ''
    }
    if ($fields) {
        foreach ($k in $fields.Keys) { $base[$k] = $fields[$k] }
    }
    return [pscustomobject]$base
}

function Get-ChatIdentity($ctx) {
    $chat = $null
    try { $chat = Get-ChatInfo $ctx.Root } catch { $chat = $null }
    $self = ''
    try { $self = Get-SelfNick $ctx.Root } catch { $self = '' }
    $procId = 0
    try { $procId = [int]$ctx.Process.Id } catch { $procId = 0 }
    $exe = ''
    try { $exe = [string]$ctx.Process.Path } catch { $exe = '' }
    $procName = ''
    try { $procName = [string]$ctx.Process.ProcessName } catch { $procName = '' }
    return [pscustomobject]@{
        hasChat  = ($null -ne $chat)
        title    = $(if ($chat) { [string]$chat.Title } else { '' })
        kind     = $(if ($chat) { [string]$chat.Kind } else { 'unknown' })
        self     = [string]$self
        hwnd     = [int64]$ctx.Handle
        pid      = $procId
        exe      = $exe
        procName = $procName
    }
}

function Test-QqProcess($ctx) {
    try {
        $p = $ctx.Process
        if (-not $p) { return $false }
        $name = [string]$p.ProcessName
        if ($name -ne 'QQ' -and $name -ne 'QQNT') { return $false }
        $exe = ''
        try { $exe = [string]$p.Path } catch { $exe = '' }
        if ($exe) {
            $leaf = [System.IO.Path]::GetFileName($exe)
            if ($leaf -ne 'QQ.exe' -and $leaf -ne 'QQNT.exe') { return $false }
        }
        return $true
    } catch { return $false }
}

# Compare what the request was planned for with what the QQ window shows right now.
# requireTarget: high-side-effect operations must name their target chat; read-like operations
# (whois / imageat / shot / collectsticker / ctxmenu) may pass only the context they know.
function Test-SendContext($ctx, $req, [bool]$requireTarget = $true) {
    $ident = Get-ChatIdentity $ctx
    $problems = @()
    $code = ''
    $add = {
        param([string]$message, [string]$reason)
        $script:__guardProblems += $message
        if (-not $script:__guardCode) { $script:__guardCode = $reason }
    }
    $script:__guardProblems = @()
    $script:__guardCode = ''
    $wantTarget = ''
    if ($req -and $req.target) { $wantTarget = ([string]$req.target).Trim() }
    $wantKind = ''
    if ($req -and $req.chatType) { $wantKind = ([string]$req.chatType).Trim().ToLower() }
    if (-not (Test-QqProcess $ctx)) {
        & $add '目标窗口不属于 QQ 进程' 'not_qq_process'
    }
    if ($requireTarget -and -not $wantTarget) {
        & $add '请求没有携带目标会话名，拒绝执行' 'target_missing'
    }
    if ($wantTarget) {
        if (-not $ident.hasChat -or -not $ident.title) {
            & $add '当前没有打开的会话' 'no_chat'
        } elseif (-not ((Test-TitleMatch $ident.title $wantTarget) -or (Test-TitleMatch $wantTarget $ident.title))) {
            & $add ('当前打开的会话是「' + $ident.title + '」，与目标「' + $wantTarget + '」不一致') 'target_mismatch'
        }
    }
    if ($ident.hasChat -and $ident.kind -eq 'unknown') {
        & $add ('无法识别当前会话「' + $ident.title + '」是群聊还是私聊') 'chat_kind_unknown'
    }
    if ($wantKind -and $wantKind -ne 'group' -and $wantKind -ne 'private') {
        & $add ('目标会话类型无效：' + $wantKind) 'bad_chat_type'
    } elseif ($wantKind -and $ident.kind -ne 'unknown' -and $ident.kind -ne $wantKind) {
        & $add ('当前会话「' + $ident.title + '」的类型是 ' + $ident.kind + '，与目标类型 ' + $wantKind + ' 不一致') 'chat_kind_mismatch'
    }
    if ($req -and $req.self) {
        $wantSelf = [string]$req.self
        if (-not $ident.self) {
            & $add '读不到当前 QQ 账号昵称，无法确认登录账号' 'account_unknown'
        } elseif (-not (Test-SameDisplayName $ident.self $wantSelf)) {
            & $add ('当前账号是「' + $ident.self + '」，与预期「' + $wantSelf + '」不一致') 'account_mismatch'
        }
    }
    if ($req -and $req.hwnd -and ([int64]$req.hwnd -gt 0) -and ([int64]$ident.hwnd -ne [int64]$req.hwnd)) {
        & $add ('QQ 窗口句柄已变化（原 ' + [string]$req.hwnd + '，现 ' + [string]$ident.hwnd + '）') 'window_changed'
    }
    if ($req -and $req.pid -and ([int]$req.pid -gt 0) -and ([int]$ident.pid -ne [int]$req.pid)) {
        & $add ('QQ 进程已变化（原 ' + [string]$req.pid + '，现 ' + [string]$ident.pid + '）') 'window_changed'
    }
    $problems = @($script:__guardProblems)
    $code = [string]$script:__guardCode
    return [pscustomobject]@{
        ok       = ($problems.Count -eq 0)
        code     = $code
        error    = ($problems -join '；')
        title    = $ident.title
        kind     = $ident.kind
        self     = $ident.self
        hwnd     = $ident.hwnd
        pid      = $ident.pid
        target   = $wantTarget
        chatType = $wantKind
        ident    = $ident
    }
}

# Snapshot of the visible tail before pressing Enter: used only to tell whether a matching self
# row appeared afterwards (same text sent twice must still be recognised as a new message).
function Get-SentBaseline($root, [string]$expected) {
    $items = @()
    try { $items = @(Get-Timeline $root 40) } catch { return $null }
    $bottom = 0.0
    $matchY = -1.0
    $matchCount = 0
    foreach ($it in $items) {
        $y = [double]$it.y
        if ($y -gt $bottom) { $bottom = $y }
        if (-not $it.self) { continue }
        if ((Normalize-ChatText ([string]$it.text)) -eq $expected) {
            $matchCount += 1
            if ($y -gt $matchY) { $matchY = $y }
        }
    }
    return [pscustomobject]@{ bottom = $bottom; matchY = $matchY; matchCount = $matchCount; rows = $items.Count }
}

# After Enter: look for our own message in the chat list. $true/$false when the list could be read;
# $null when the list itself could not be read (delivery then stays "submitted, unconfirmed").
function Confirm-SentInTimeline($ctx, [string]$expected, $baseline, [int]$waitMs = 2400) {
    if ($null -eq $baseline) { return $null }
    $deadline = (Get-Date).AddMilliseconds([math]::Max(600, $waitMs))
    $readOk = $false
    while ((Get-Date) -lt $deadline) {
        $items = $null
        try { $items = @(Get-Timeline $ctx.Root 40) } catch { $items = $null }
        if ($null -ne $items) {
            $readOk = $true
            $matchY = -1.0
            $matchCount = 0
            foreach ($it in $items) {
                if (-not $it.self) { continue }
                if ((Normalize-ChatText ([string]$it.text)) -eq $expected) {
                    $matchCount += 1
                    if ([double]$it.y -gt $matchY) { $matchY = [double]$it.y }
                }
            }
            if ($matchCount -gt 0) {
                if ($matchCount -gt $baseline.matchCount) { return $true }
                if ($matchY -gt ($baseline.matchY + 2)) { return $true }
                if ($matchY -gt ($baseline.bottom + 2)) { return $true }
            }
        }
        Start-Sleep -Milliseconds 280
    }
    if ($readOk) { return $false }
    return $null
}

# Remove ONLY text we can prove we just inserted: the editor was empty before typing and its
# current content is still exactly our round-tripped text. Any user edit makes the check fail and
# we leave the editor untouched (audit A15 - never Backspace user drafts blindly).
function Remove-InsertedText($root, $render, [string]$expected) {
    try {
        if (-not $expected) { return $false }
        $raw = [string](Get-EditorText $root)
        if ((Normalize-ChatText $raw) -ne $expected) { return $false }
        $count = $raw.Length
        if ($count -le 0 -or $count -gt 4000) { return $false }
        $scB = [QqD.Native]::MapVirtualKey(0x08, 0)
        for ($i = 0; $i -lt $count; $i++) {
            [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]0x08, [System.IntPtr](1 -bor ($scB -shl 16)))
            [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]0x08, [System.IntPtr](1 -bor ($scB -shl 16) -bor 0xC0000000))
            Start-Sleep -Milliseconds 6
        }
        Start-Sleep -Milliseconds 120
        $after = [string](Get-EditorText $root)
        return ((Normalize-ChatText $after).Length -eq 0)
    } catch { return $false }
}

function Send-CtrlEnd($render) {
    # Ctrl+End moves the real editor caret to the end of the whole draft, including multi-line
    # drafts. Use the renderer thread's own key state; the global Ctrl state stays untouched.
    $ok = Send-ThreadKeyChord $render 0x11 0x23
    Start-Sleep -Milliseconds 100
    return $ok
}

function Get-AtPanelItems($root) {
    $out = New-Object System.Collections.ArrayList
    foreach ($n in $root.FindAll($script:Desc, $script:All)) {
        $tokens = @(([string]$n.Current.ClassName) -split '\s+')
        if (-not ($tokens -contains 'editor-at-panel__item')) { continue }
        $label = ''
        foreach ($t in $n.FindAll($script:Desc, $script:All)) {
            if ($t.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
                $label = ([string]$t.Current.Name).Trim()
                break
            }
        }
        if (-not $label) { continue }
        $r = $n.Current.BoundingRectangle
        if ([double]::IsInfinity($r.X) -or [double]::IsInfinity($r.Y) -or $r.Width -le 0 -or $r.Height -le 0) { continue }
        [void]$out.Add([pscustomobject]@{ name = $label; node = $n })
    }
    return @($out.ToArray())
}

function Get-EditorMentionNames($root) {
    $names = New-Object System.Collections.ArrayList
    $ed = Get-Editor $root
    if (-not $ed) { return @() }
    foreach ($n in $ed.FindAll($script:Desc, $script:All)) {
        $tokens = @(([string]$n.Current.ClassName) -split '\s+')
        if (-not ($tokens -contains 'editor-el__at')) { continue }
        $label = ''
        foreach ($t in $n.FindAll($script:Desc, $script:All)) {
            if ($t.Current.ControlType -eq [System.Windows.Automation.ControlType]::Text) {
                $label = ([string]$t.Current.Name).Trim()
                break
            }
        }
        if ($label.StartsWith('@')) { $label = $label.Substring(1) }
        [void]$names.Add($label)
    }
    return @($names.ToArray())
}

# Empty whatever is currently in the (already focused) editor. The user chose "always clear the
# old draft before sending": an @-mention chip left by a failed send must not deadlock later
# messages. Ctrl+End is sent first so the cursor is at the true end even after multi-line input.
# Backspace removes a whole mention chip at once, so raw text length is an upper bound, not an
# exact count. Bound the work so a monster draft cannot hold the whole send request open forever.
function Clear-EditorDraft($root, $render) {
    $cleared = $false
    try {
        for ($round = 0; $round -lt 3; $round++) {
            $raw = [string](Get-EditorText $root)
            if ((Normalize-ChatText $raw).Length -eq 0) { $cleared = $true; break }
            Send-CtrlEnd $render
            $raw = [string](Get-EditorText $root)
            if ((Normalize-ChatText $raw).Length -eq 0) { $cleared = $true; break }
            $count = [math]::Min($raw.Length + 2, 1200)
            if ($count -le 0) { break }
            $scB = [QqD.Native]::MapVirtualKey(0x08, 0)
            for ($i = 0; $i -lt $count; $i++) {
                [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]0x08, [System.IntPtr](1 -bor ($scB -shl 16)))
                [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]0x08, [System.IntPtr](1 -bor ($scB -shl 16) -bor 0xC0000000))
                Start-Sleep -Milliseconds 5
            }
            Start-Sleep -Milliseconds 200
        }
        if ((Normalize-ChatText ([string](Get-EditorText $root))).Length -eq 0) { $cleared = $true }
        if ($cleared) {
            # If an unfinished "@name" lookup is still floating above an empty editor, close it.
            if (@(Get-AtPanelItems $root).Count -gt 0) { Send-Vk $render 0x1B 1 }
            Start-Sleep -Milliseconds 100
        }
        return $cleared
    } catch { return $false }
}

function Select-AtMentionCandidate($ctx, $root, $render, [string]$name) {
    $deadline = (Get-Date).AddMilliseconds(2800)
    $hit = $null
    while ((Get-Date) -lt $deadline) {
        foreach ($it in @(Get-AtPanelItems $root)) {
            if ($it.name -eq $name) { $hit = $it; break }
        }
        if ($hit) { break }
        Start-Sleep -Milliseconds 120
    }
    if (-not $hit) {
        return [pscustomobject]@{ ok = $false; code = 'mention_not_found'; error = ('QQ 的 @ 候选列表里没有找到「' + $name + '」') }
    }
    # NTQQ 9.9.38 no longer accepts window-message mouse clicks on the @ candidate list while
    # another app owns the foreground (WM_ACTIVATE still works for typing). The stable path is
    # keyboard selection: the freshly opened list highlights the first row, Down moves the
    # highlight, and Enter chooses it without sending the message or activating the window.
    Start-Sleep -Milliseconds 150
    $items = @(Get-AtPanelItems $root)
    $hitIndex = -1
    for ($i = 0; $i -lt $items.Count; $i++) {
        if ($items[$i].name -eq $name) { $hitIndex = $i; break }
    }
    if ($hitIndex -lt 0) {
        return [pscustomobject]@{ ok = $false; code = 'mention_not_found'; error = ('QQ 的 @ 候选列表在确认前发生了变化，没有找到「' + $name + '」') }
    }
    for ($i = 0; $i -lt $hitIndex; $i++) {
        Send-Vk $render 0x28 1
        Start-Sleep -Milliseconds 70
    }
    # Re-read before the Enter: with the candidate panel open, Enter selects a mention; without
    # the panel, the same key would submit the raw text. Never press it if the list is not there.
    $itemsNow = @(Get-AtPanelItems $root)
    if ($itemsNow.Count -le $hitIndex -or $itemsNow[$hitIndex].name -ne $name) {
        return [pscustomobject]@{ ok = $false; code = 'mention_not_inserted'; error = ('确认「' + $name + '」的候选前列表发生了变化，输入已撤回') }
    }
    Send-Vk $render 0x0D 1
    $deadline = (Get-Date).AddMilliseconds(1800)
    while ((Get-Date) -lt $deadline) {
        $names = @(Get-EditorMentionNames $root)
        if ($names.Count -gt 0 -and $names[$names.Count - 1] -eq $name -and @(Get-AtPanelItems $root).Count -eq 0) {
            return [pscustomobject]@{ ok = $true; code = ''; error = '' }
        }
        Start-Sleep -Milliseconds 120
    }
    return [pscustomobject]@{ ok = $false; code = 'mention_not_inserted'; error = ('已确认「' + $name + '」的候选，但输入框里没有出现这个 @ 提及') }
}

function Invoke-SendText($ctx, [string]$text, $req) {
    $body = ([string]$text).Trim()
    $outcome = @{ original = $body; text = $body }
    if (-not $body) {
        return (New-SendOutcome ($outcome + @{ code = 'empty_text'; error = '未发送：消息内容为空' }))
    }
    # 1) target / account / window must match the request BEFORE the editor is touched.
    $guard = Test-SendContext $ctx $req $true
    $outcome.target = $guard.target
    $outcome.chat = $guard.title
    $outcome.chatKind = $guard.kind
    $outcome.self = $guard.self
    $outcome.hwnd = $guard.hwnd
    $outcome.pid = $guard.pid
    if (-not $guard.ok) {
        return (New-SendOutcome ($outcome + @{ code = $guard.code; guard = $guard.error; error = ('未发送：' + $guard.error) }))
    }
    $root = $ctx.Root
    $render = Get-RendererHwnd $ctx.Handle
    if ($render -eq [System.IntPtr]::Zero) {
        return (New-SendOutcome ($outcome + @{ code = 'renderer_missing'; error = '未发送：找不到 QQ 渲染窗口' }))
    }
    $ed = Get-Editor $root
    if (-not $ed) {
        return (New-SendOutcome ($outcome + @{ code = 'editor_missing'; error = '未发送：找不到聊天输入框（当前没有打开的会话）' }))
    }
    $rect = $ed.Current.BoundingRectangle
    if ([double]::IsInfinity($rect.X) -or [double]::IsInfinity($rect.Y)) {
        return (New-SendOutcome ($outcome + @{ code = 'editor_rect'; error = '未发送：输入框位置无效' }))
    }
    # 2) Check what the message text can be encoded as BEFORE touching the editor.
    # Characters GBK cannot
    # represent (emoji, ・…) are replaced by the encoder; verifying against the raw text was what
    # made a sent message look "not sent" (audit A16).
    $bytes = $script:Gbk.GetBytes($body)
    $roundTrip = ConvertTo-GbkRoundTrip $body
    $originalNorm = Normalize-ChatText $roundTrip
    $encodeReplaced = ($roundTrip -ne $body)
    $outcome.encodeReplaced = $encodeReplaced
    if (-not $originalNorm) {
        return (New-SendOutcome ($outcome + @{ code = 'empty_after_encode'; error = '未发送：消息按 GBK 编码后为空' }))
    }
    # 3) Recent NTQQ refuses window-message clicks while another program is in the foreground.
    # WM_ACTIVATE(WA_ACTIVE) is handled directly by Chromium and focuses its editor without making
    # QQ the OS foreground window. It is only needed in that case, and is undone when the send ends.
    $activatedInBackground = $false
    try {
    if ([QqD.Native]::GetForegroundWindow() -ne $ctx.Handle) {
        [void][QqD.Native]::SendMessage($ctx.Handle, 0x0006, [System.IntPtr]1, [System.IntPtr]::Zero)
        Start-Sleep -Milliseconds 80
        $activatedInBackground = $true
    }
    # 3a) Focus the editor by clicking its middle (window messages only; never switches chats).
    $cx = [int]($rect.X + $rect.Width / 2)
    $cy = [int]($rect.Y + $rect.Height / 2)
    $pt = New-Object QqD.Native+POINT
    $pt.X = $cx
    $pt.Y = $cy
    [void][QqD.Native]::ScreenToClient($ctx.Handle, [ref]$pt)
    $lp = [QqD.Native]::MakeLParam($pt.X, $pt.Y)
    [void][QqD.Native]::SendMessage($render, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_LBUTTONUP, [System.IntPtr]0, $lp)
    Start-Sleep -Milliseconds 150
    # The click takes ~230 ms: the user may have switched chats right then. Re-check before typing.
    $guard2 = Test-SendContext $ctx $req $true
    if (-not $guard2.ok) {
        return (New-SendOutcome ($outcome + @{ code = $guard2.code; guard = $guard2.error; error = ('未发送：' + $guard2.error) }))
    }
    # 4) Always clear an old unsent draft before sending. The user explicitly chose this over
    # refusing: a stale "@name" mention chip otherwise made every later qq_say fail forever.
    # Re-read the editor after focusing because the click/VK round-trip takes time.
    $draft = [string](Get-EditorText $root)
    $draftNorm = Normalize-ChatText $draft
    $outcome.editorBefore = $draftNorm
    if ($draftNorm.Length -gt 0) {
        $clearedDraft = Clear-EditorDraft $root $render
        if (-not $clearedDraft) {
            $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
            return (New-SendOutcome ($outcome + @{
                code = 'draft_clear_failed'
                error = '未发送：QQ 输入框里的旧草稿没有清空，已在输入前停止，没有按回车；请检查输入框'
            }))
        }
        $outcome.draftCleared = $true
        $guardClear = Test-SendContext $ctx $req $true
        if (-not $guardClear.ok) {
            return (New-SendOutcome ($outcome + @{ code = $guardClear.code; guard = $guardClear.error; error = ('未发送：清空旧草稿后目标环境发生变化（' + $guardClear.error + '），没有输入新内容') }))
        }
        if (@(Get-EditorMentionNames $root).Count -gt 0 -or (Normalize-ChatText ([string](Get-EditorText $root))).Length -gt 0) {
            $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
            return (New-SendOutcome ($outcome + @{ code = 'draft_clear_failed'; error = '未发送：QQ 输入框里的旧草稿没有完全清空，没有按回车；请检查输入框' }))
        }
    }
    # 5) Walk the structured plan. Plain chunks are GBK WM_CHAR input (the only input method that
    # works). For every mention, type "@name" so QQ opens its member picker, click the candidate
    # whose visible label is exactly that name, and verify the resulting editor-el__at chip.
    # qqnt.js builds the plan, so names containing spaces or punctuation need no string heuristics.
    $plan = @()
    if ($req -and $req.parts) { $plan = @($req.parts) } else { $plan = @([pscustomobject]@{ kind = 'text'; text = $roundTrip }) }
    $expectedBuilder = New-Object System.Text.StringBuilder
    $plannedMentionNames = New-Object System.Collections.ArrayList
    $afterMention = $false
    foreach ($part in $plan) {
        if ($null -eq $part) { continue }
        $kind = [string]$part.kind
        if ($kind -eq 'mention') {
            $name = ([string]$part.name).Trim()
            if (-not $name) {
                $outcome.cleared = Clear-EditorDraft $root $render
                return (New-SendOutcome ($outcome + @{ code = 'mention_invalid'; error = '未发送：@ 提及的名字为空' }))
            }
            Send-GbkText $render ('@' + $name)
            $selected = Select-AtMentionCandidate $ctx $root $render $name
            if (-not $selected.ok) {
                $outcome.cleared = Clear-EditorDraft $root $render
                $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
                return (New-SendOutcome ($outcome + @{
                    code = $selected.code
                    error = ('未发送：' + $selected.error + $(if ($outcome.cleared) { '；本次输入已撤回' } else { '；输入框里可能残留本次输入，请检查' }))
                }))
            }
            [void]$plannedMentionNames.Add($name)
            # QQ appends one real space after a selected mention.
            [void]$expectedBuilder.Append('@').Append($name).Append(' ')
            $afterMention = $true
        } elseif ($kind -eq 'text') {
            # WM_CHAR sends the CP936/GBK round-trip, not the original Unicode string. Use the
            # same canonical text for typing and for the read-back expectation; otherwise an
            # emoji or other unrepresentable character turns into "?" on screen and a correct
            # send is rejected even though typed.Length == expected.Length.
            $chunk = ConvertTo-GbkRoundTrip ([string]$part.text)
            $chunk = $chunk.Replace("`r`n", "`n").Replace("`r", "`n")
            if ($afterMention -and $chunk.Length -gt 0 -and ($chunk[0] -eq ' ' -or $chunk[0] -eq "`t")) {
                # The source separator after @name is represented by QQ's automatic trailing space.
                $chunk = $chunk.Substring(1)
            }
            if ($chunk.Length -gt 0) {
                $textLines = $chunk.Split([char[]]@("`n"))
                for ($lineIndex = 0; $lineIndex -lt $textLines.Length; $lineIndex++) {
                    if ($textLines[$lineIndex].Length -gt 0) {
                        Send-GbkText $render $textLines[$lineIndex]
                    }
                    if ($lineIndex -ge ($textLines.Length - 1)) { continue }
                    $beforeBreak = Normalize-ChatText ([string](Get-EditorText $root))
                    $breakCount = Get-EditorTrailingBreakCount $root
                    $lineBreakOk = Send-EditorLineBreak $root $render $breakCount
                    $afterBreak = Normalize-ChatText ([string](Get-EditorText $root))
                    if (-not $lineBreakOk) {
                        if ($afterBreak -ne $beforeBreak) {
                            $outcome.submitted = $true
                            $outcome.sent = $true
                            $outcome.ok = $true
                            $outcome.delivery = 'uncertain'
                            $outcome.code = 'linebreak_submitted'
                            $outcome.editorAfter = $afterBreak
                            $outcome.error = '已按下 Ctrl+Enter，但该按键把消息提前提交了；只发出了换行前的内容，请勿重复发送'
                            return (New-SendOutcome $outcome)
                        }
                        $outcome.cleared = Clear-EditorDraft $root $render
                        $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
                        return (New-SendOutcome ($outcome + @{
                            code = 'linebreak_failed'
                            error = ('未发送：输入 Ctrl+Enter 后没有确认到新行' + $(if ($outcome.cleared) { '；本次输入已撤回' } else { '；输入框里可能残留本次输入，请检查' }))
                        }))
                    }
                    if ($afterBreak -ne $beforeBreak) {
                        $outcome.cleared = Clear-EditorDraft $root $render
                        $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
                        return (New-SendOutcome ($outcome + @{
                            code = 'linebreak_changed'
                            error = ('未发送：输入 Ctrl+Enter 后内容发生变化，没有继续输入' + $(if ($outcome.cleared) { '；本次输入已撤回' } else { '；输入框里可能残留本次输入，请检查' }))
                        }))
                    }
                    Start-Sleep -Milliseconds 40
                }
                [void]$expectedBuilder.Append($chunk)
            }
            $afterMention = $false
        } else {
            $outcome.cleared = Clear-EditorDraft $root $render
            return (New-SendOutcome ($outcome + @{ code = 'send_plan_invalid'; error = '未发送：消息片段种类无效' }))
        }
    }
    $expectedNorm = Normalize-ChatText ($expectedBuilder.ToString())
    $outcome.expected = $expectedNorm
    Start-Sleep -Milliseconds 250
    # 6) Read back and verify the ROUND-TRIPPED text + every mention chip against the plan.
    $typedRaw = $null
    for ($i = 0; $i -lt 8; $i++) {
        $typedRaw = Get-EditorText $root
        if ($null -ne $typedRaw -and (Normalize-ChatText ([string]$typedRaw)) -eq $expectedNorm) { break }
        Start-Sleep -Milliseconds 120
    }
    $typedNorm = Normalize-ChatText ([string]$typedRaw)
    $outcome.typed = $typedNorm
    $actualMentions = @(Get-EditorMentionNames $root)
    $wantMentions = @($plannedMentionNames.ToArray())
    $mentionsMatch = ($actualMentions.Count -eq $wantMentions.Count)
    if ($mentionsMatch) {
        for ($i = 0; $i -lt $wantMentions.Count; $i++) {
            if ($actualMentions[$i] -ne $wantMentions[$i]) { $mentionsMatch = $false; break }
        }
    }
    $inputVerified = ($typedNorm -eq $expectedNorm) -and $mentionsMatch
    $outcome.inputVerified = $inputVerified
    if (-not $inputVerified) {
        # Never press Enter on content we could not read back. Try to remove our input, then fall
        # back to the bounded full-draft clear so a partially inserted mention cannot deadlock us.
        $cleared = Remove-InsertedText $root $render $expectedNorm
        if (-not $cleared) { $cleared = Clear-EditorDraft $root $render }
        $outcome.cleared = $cleared
        $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
        if (-not $mentionsMatch) {
            return (New-SendOutcome ($outcome + @{
                code = 'mention_unverified'
                error = ('未发送：输入框里的 @ 提及与预期不一致，没有按回车（预期 ' + $wantMentions.Count + ' 个，实际 ' + $actualMentions.Count + ' 个）' + $(if ($cleared) { '；本次输入已撤回' } else { '；输入框里可能残留本次输入，请检查' }))
            }))
        }
        return (New-SendOutcome ($outcome + @{
            code = 'input_unverified'
            error = ('未发送：输入框内容与预期不一致，没有按回车（读到 ' + $outcome.typed.Length + ' 字，预期 ' + $expectedNorm.Length + ' 字）' + $(if ($cleared) { '；本次输入已撤回' } else { '；输入框里可能残留本次输入，请检查' }))
        }))
    }
    # 7) Re-check target and editor content immediately before Enter. If anything changed, do not
    # submit; the planned message must never end up in another chat.
    $guard3 = Test-SendContext $ctx $req $true
    if (-not $guard3.ok) {
        $cleared = Remove-InsertedText $root $render $expectedNorm
        $outcome.cleared = $cleared
        $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
        return (New-SendOutcome ($outcome + @{
            code = $guard3.code
            guard = $guard3.error
            error = ('未发送：' + $guard3.error + $(if ($cleared) { '（本次输入已撤回）' } else { '（输入框里可能残留本次输入）' }))
        }))
    }
    $nowNorm = Normalize-ChatText ([string](Get-EditorText $root))
    if ($nowNorm -ne $expectedNorm) {
        # The user edited the editor while we typed: leave their content alone, do not submit.
        $outcome.editorAfter = $nowNorm
        return (New-SendOutcome ($outcome + @{
            code = 'editor_changed'
            error = '未发送：按回车前发现输入框内容被改动（可能有用户输入），为保护用户内容没有提交'
        }))
    }
    # 8) Baseline of the visible tail, then press Enter. From here on the message is COMMITTED.
    $baseline = Get-SentBaseline $root $expectedNorm
    $scR = [QqD.Native]::MapVirtualKey(0x0D, 0)
    [void][QqD.Native]::SendMessage($render, $script:WM_KEYDOWN, [System.IntPtr]0x0D, [System.IntPtr](1 -bor ($scR -shl 16)))
    Start-Sleep -Milliseconds 40
    [void][QqD.Native]::SendMessage($render, $script:WM_KEYUP, [System.IntPtr]0x0D, [System.IntPtr](1 -bor ($scR -shl 16) -bor 0xC0000000))
    $script:SendCommitted = $true
    $outcome.submitted = $true
    $outcome.sent = $true
    $outcome.ok = $true
    $outcome.delivery = 'sent'
    Start-Sleep -Milliseconds 600
    $outcome.editorAfter = Normalize-ChatText ([string](Get-EditorText $root))
    # 9) Post-submit verification: is the chat/window/account still the one we sent into, and did
    # the message actually appear in the chat list?
    $afterCtx = Get-QqWindow
    if (-not $afterCtx) {
        $outcome.delivery = 'uncertain'
        $outcome.code = 'window_lost_after_submit'
        $outcome.error = '已按下回车，但发送后 QQ 窗口消失，无法确认消息是否送达；请勿重复发送'
        return (New-SendOutcome $outcome)
    }
    $postGuard = Test-SendContext $afterCtx $req $true
    if (-not $postGuard.ok) {
        $outcome.postGuard = $postGuard.error
        $outcome.delivery = 'uncertain'
        $outcome.code = 'context_changed_after_submit'
        $outcome.error = ('已按下回车，但发送后目标环境发生变化（' + $postGuard.error + '），无法确认消息发到了哪里；请勿重复发送')
        return (New-SendOutcome $outcome)
    }
    $confirmed = Confirm-SentInTimeline $afterCtx $expectedNorm $baseline 2400
    $outcome.confirmed = $confirmed
    if ($confirmed -eq $false) {
        $outcome.code = 'not_confirmed'
        $outcome.error = '已按下回车提交，但聊天记录里暂未看到这条消息（可能渲染/同步慢，或发送失败）；请勿重复发送'
    }
    return (New-SendOutcome $outcome)
    } finally {
        if ($activatedInBackground) {
            try {
                [void][QqD.Native]::SendMessage($ctx.Handle, 0x0006, [System.IntPtr]0, [System.IntPtr]::Zero)
                Start-Sleep -Milliseconds 60
            } catch { }
        }
    }
}

function Get-State {
    $ctx = Get-QqWindow
    if (-not $ctx) {
        # No usable window: most often QQ is minimised (we only accept visible windows). Report that
        # as `minimized` so the UI says 挂起 instead of 未连接; everything resumes when it is restored.
        $iconic = $false
        try {
            foreach ($proc in @(Get-Process -Name QQ -ErrorAction SilentlyContinue)) {
                foreach ($w in (Get-TopWindows ([int]$proc.Id))) {
                    if ($w.Class -ne 'Chrome_WidgetWin_1') { continue }
                    if ([QqD.Native]::IsIconic($w.Handle)) { $iconic = $true }
                }
            }
        } catch { }
        return [pscustomobject]@{ window = $false; minimized = $iconic; chat = $null; self = ''; editor = ''; hwnd = 0; pid = 0; rect = $null; scale = 1.0; dpi = 0; dpiAware = [bool]$script:DpiAware }
    }
    $chat = $null
    try { $chat = Get-ChatInfo $ctx.Root } catch { $chat = $null }
    $self = ''
    try { $self = Get-SelfNick $ctx.Root } catch { $self = '' }
    $editor = ''
    if ($chat) { try { $editor = Get-EditorText $ctx.Root } catch { $editor = '' } }
    # Geometry + scale self-check: `scale` compares what UIA reports (physical px) with what Win32
    # reports for the same window. 1.0 means the driver is DPI aware; anything else means something
    # is being virtualised and every coordinate would drift.
    $win = $null
    $scale = 1.0
    $rect = New-Object QqD.Native+RECT
    if ([QqD.Native]::GetWindowRect($ctx.Handle, [ref]$rect)) {
        $winW = $rect.Right - $rect.Left
        $winH = $rect.Bottom - $rect.Top
        $win = [pscustomobject]@{ x = $rect.Left; y = $rect.Top; w = $winW; h = $winH }
        try {
            $uia = $ctx.Root.Current.BoundingRectangle
            if ($winW -gt 0 -and -not [double]::IsInfinity($uia.Width) -and $uia.Width -gt 0) {
                $scale = [math]::Round(($uia.Width / $winW), 3)
            }
        } catch { }
    }
    $dpi = 0
    try { $dpi = [int][QqD.Native]::GetDpiForWindow($ctx.Handle) } catch { $dpi = 0 }
    $procId = 0
    try { $procId = [int]$ctx.Process.Id } catch { $procId = 0 }
    return [pscustomobject]@{
        window    = $true
        hwnd      = [int64]$ctx.Handle
        pid       = $procId
        minimized = [QqD.Native]::IsIconic($ctx.Handle)
        chat      = $chat
        self      = $self
        editor    = $editor
        rect      = $win
        scale     = $scale
        dpi       = $dpi
        dpiAware  = [bool]$script:DpiAware
    }
}

Reply ([pscustomobject]@{ ev = 'ready'; pid = $PID })

# Single-instance guard. The lock file records PID + process start time + driver path so the Node
# side can verify the process really is THIS Fishbowl driver before terminating it; a bare PID is
# never enough (audit A05). A live foreign owner stops this instance; stale records are claimed.
$script:LockFile = Join-Path $env:TEMP 'dsh-QQntFishbowl-driver.lock'
$script:DriverPath = $PSCommandPath
if (-not $script:DriverPath) { try { $script:DriverPath = [string]$MyInvocation.MyCommand.Path } catch { $script:DriverPath = '' } }
$script:DriverStartedAt = ''
try { $script:DriverStartedAt = (Get-Process -Id $PID).StartTime.ToUniversalTime().ToString('o') } catch { $script:DriverStartedAt = '' }
$script:DriverExe = ''
try { $script:DriverExe = [string](Get-Process -Id $PID).Path } catch { $script:DriverExe = 'powershell.exe' }

function Get-LockRecord {
    try {
        if (-not (Test-Path -LiteralPath $script:LockFile)) { return $null }
        $text = ''
        try { $text = [System.IO.File]::ReadAllText($script:LockFile).Trim() } catch { return $null }
        if (-not $text) { return $null }
        if ($text.StartsWith('{')) {
            $obj = $null
            try { $obj = $text | ConvertFrom-Json } catch { $obj = $null }
            if (-not $obj) { return $null }
            $pidNum = 0
            try { $pidNum = [int]$obj.pid } catch { $pidNum = 0 }
            return [pscustomobject]@{ pid = $pidNum; startedAt = [string]$obj.startedAt; exe = [string]$obj.exe; driver = [string]$obj.driver; legacy = $false }
        }
        $num = 0
        if ([int]::TryParse($text, [ref]$num) -and $num -gt 0) {
            return [pscustomobject]@{ pid = $num; startedAt = ''; exe = ''; driver = ''; legacy = $true }
        }
        return $null
    } catch { return $null }
}

function Test-ProcessAlive([int]$procId) {
    if ($procId -le 0) { return $false }
    try { return [bool](Get-Process -Id $procId -ErrorAction Stop) } catch { return $false }
}

# A live PID alone does not prove the lock belongs to a driver: PIDs get reused. Only treat the
# record as a live foreign owner when the process really is a PowerShell running qqnt-driver.ps1
# (and, for the JSON format, with the same creation time). Otherwise the lock is stale and may be
# claimed; the old behaviour (alive PID = owner) could deadlock after PID reuse (audit A05).
function Test-ProcessIsLockOwner($rec) {
    try {
        $procId = [int]$rec.pid
        if ($procId -le 0) { return $false }
        $p = $null
        try { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction SilentlyContinue } catch { $p = $null }
        if (-not $p) {
            try { $p = Get-WmiObject Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction SilentlyContinue } catch { $p = $null }
        }
        if (-not $p) { return $false }
        $name = ([string]$p.Name).ToLower()
        if ($name -ne 'powershell.exe' -and $name -ne 'pwsh.exe') { return $false }
        $cmd = [string]$p.CommandLine
        if (-not $cmd) { return $false }
        if ($cmd -match '(?:^|\s)-Command(?:\s|$)') { return $false }
        if ($cmd -notmatch 'qqnt-driver\.ps1"?\s*$') { return $false }
        if ($rec.startedAt) {
            $created = ''
            try { $created = ([datetime]$p.CreationDate).ToUniversalTime().ToString('o') } catch { $created = '' }
            if ($created) {
                $want = [datetime]::Parse($rec.startedAt).ToUniversalTime()
                $got = [datetime]::Parse($created).ToUniversalTime()
                if ([math]::Abs(($want - $got).TotalSeconds) -gt 3) { return $false }
            }
        }
        return $true
    } catch { return $false }
}

function Test-IsOwnLockRecord($rec) {
    if (-not $rec) { return $false }
    if ([int]$rec.pid -ne [int]$PID) { return $false }
    if ($rec.startedAt -and $script:DriverStartedAt) { return ([string]$rec.startedAt -eq [string]$script:DriverStartedAt) }
    return (-not $rec.legacy)
}

function Test-LockOwner {
    try {
        $rec = Get-LockRecord
        if (-not $rec) { return $true }
        if (Test-IsOwnLockRecord $rec) { return $true }
        # Stale lock from a process that no longer exists: claim it. A live owner from another
        # Fishbowl instance makes this instance stop (the Node side also verifies before killing).
        if (-not (Test-ProcessAlive ([int]$rec.pid))) { return $true }
        # The PID is alive but may have been reused by an unrelated program: only a real driver
        # process blocks this instance.
        if (-not (Test-ProcessIsLockOwner $rec)) { return $true }
        if ($rec.legacy) { return ([int]$rec.pid -eq [int]$PID) }
        return $false
    } catch { return $true }
}

function Remove-OwnLock {
    try {
        $rec = Get-LockRecord
        if ($rec -and (Test-IsOwnLockRecord $rec)) {
            Remove-Item -LiteralPath $script:LockFile -Force -ErrorAction SilentlyContinue
        }
    } catch { }
}

try {
    $lockPayload = [ordered]@{
        pid       = [int]$PID
        startedAt = $script:DriverStartedAt
        exe       = $script:DriverExe
        driver    = $script:DriverPath
    }
    [System.IO.File]::WriteAllText($script:LockFile, ($lockPayload | ConvertTo-Json -Compress))
} catch { }
$script:NextLockCheck = (Get-Date).AddSeconds(2)
$script:QuitRequested = $false

try {
while ($true) {
    if ((Get-Date) -gt $script:NextLockCheck) {
        $script:NextLockCheck = (Get-Date).AddSeconds(2)
        if (-not (Test-LockOwner)) { break }
    }
    $line = Read-Line
    if ($null -eq $line) { break }
    $line = $line.Trim()
    if ($line -eq '') { continue }
    $req = $null
    try { $req = $line | ConvertFrom-Json } catch { $req = $null }
    if (-not $req) { Reply ([pscustomobject]@{ ok = $false; error = 'bad json' }); continue }
    $id = $req.id
    try {
        switch ($req.cmd) {
            'hello' {
                $st = Get-State
                Reply ([pscustomobject]@{ id = $id; ok = $true; state = $st })
            }
            'state' {
                Reply ([pscustomobject]@{ id = $id; ok = $true; state = (Get-State) })
            }
            'read' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $true; stable = $true; state = (Get-State); items = @(); chat = $null }); break }
                $limit = 40
                if ($req.limit) { $limit = [int]$req.limit }
                $expect = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) {
                    $expect = Test-SendContext $ctx $req $false
                    if (-not $expect.ok) {
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $expect.code; error = $expect.error; state = (Get-State) })
                        break
                    }
                }
                # The chat can change while the timeline is being read. Only return items when the
                # chat, kind and account are identical before and after the scan; otherwise the rows
                # belong to a screen state that is already gone (audit A20 / "old messages, old state").
                $stable = $false
                $chat = $null
                $items = @()
                for ($attempt = 0; $attempt -lt 2; $attempt++) {
                    $before = Get-ChatIdentity $ctx
                    if (-not $before.hasChat) { $stable = $true; $chat = $null; $items = @(); break }
                    $items = @(Get-Timeline $ctx.Root $limit)
                    $after = Get-ChatIdentity $ctx
                    if ($after.hasChat -and $after.title -eq $before.title -and $after.kind -eq $before.kind) {
                        $stable = $true
                        $chat = [pscustomobject]@{ Title = $after.title; Kind = $after.kind }
                        break
                    }
                    Start-Sleep -Milliseconds 150
                }
                $state = Get-State
                if ($expect -and -not $stable) {
                    Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'context_changed'; error = '读取期间会话发生变化，本次结果已作废'; state = $state })
                    break
                }
                if ($stable) {
                    if ($chat) { $state.chat = $chat } else { $state.chat = $null; $items = @() }
                } else {
                    $items = @()
                }
                Reply ([pscustomobject]@{ id = $id; ok = $true; stable = $stable; state = $state; chat = $chat; items = $items })
            }
            'whois' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guardReq = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) { $guardReq = $req }
                $name = [string]$req.name
                $timeout = 3000
                if ($req.timeoutMs) { $timeout = [int]$req.timeoutMs }
                $who = Invoke-Whois $ctx $name $timeout ([double]$req.y) $guardReq
                $reply = [pscustomobject]@{ id = $id; ok = $who.ok; result = $who; state = (Get-State) }
                if (-not $who.ok) {
                    $reply | Add-Member -NotePropertyName error -NotePropertyValue $who.error
                    if ($who.code) { $reply | Add-Member -NotePropertyName code -NotePropertyValue $who.code }
                }
                Reply $reply
            }
            'imageat' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guardReq = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) {
                    $guardReq = $req
                    $guard = Test-SendContext $ctx $req $false
                    if (-not $guard.ok) {
                        $found = [pscustomobject]@{ ok = $false; rect = $null; y = 0; text = ''; code = $guard.code; error = ('会话已切换，已取消定位：' + $guard.error) }
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = $found.error; result = $found; state = (Get-State) })
                        break
                    }
                }
                $targetY = 0.0
                if ($req.y) { $targetY = [double]$req.y }
                $waitMs = 4000
                if ($req.waitMs) { $waitMs = [int]$req.waitMs }
                $found = Invoke-LocateImage $ctx $targetY $waitMs $guardReq
                $reply = [pscustomobject]@{ id = $id; ok = $found.ok; result = $found; state = (Get-State) }
                if (-not $found.ok) {
                    $reply | Add-Member -NotePropertyName error -NotePropertyValue $found.error
                    if ($found.code) { $reply | Add-Member -NotePropertyName code -NotePropertyValue $found.code }
                }
                Reply $reply
            }
            'send' {
                $ctx = Get-QqWindow
                $script:SendCommitted = $false
                if (-not $ctx) {
                    $res = New-SendOutcome @{ code = 'window_missing'; error = '未发送：QQNT window not found' }
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res; state = (Get-State) })
                    break
                }
                try {
                    $res = Invoke-SendText $ctx ([string]$req.text) $req
                } catch {
                    $err = $_.Exception.Message
                    if ($script:SendCommitted) {
                        $res = New-SendOutcome @{ ok = $true; sent = $true; submitted = $true; delivery = 'uncertain'; code = 'post_send_error'; error = ('已按下回车，但发送后的核对出错（' + $err + '），无法确认结果；请勿重复发送') }
                    } else {
                        $res = New-SendOutcome @{ code = 'send_error'; error = ('未发送：发送过程出错（' + $err + '）；输入框里可能残留本次输入，请检查') }
                    }
                }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res; state = (Get-State) })
            }
            'switch' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $target = [string]$req.text
                if (-not $target) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'missing text (session name)' }); break }
                $switched = Invoke-SwitchChat $ctx $target
                $reply = [pscustomobject]@{ id = $id; ok = $switched.ok; result = $switched; state = (Get-State) }
                if (-not $switched.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $switched.error }
                Reply $reply
            }
            'matchpic' {
                $paths = @()
                if ($req.paths) { $paths = @($req.paths) }
                $res = Invoke-MatchPic ([string]$req.fp) $paths
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res })
            }
            'origimage' {
                $max = 5242880
                if ($req.maxBytes) { $max = [int]$req.maxBytes }
                $res = Invoke-OriginalImage ([string]$req.path) $max
                $reply = [pscustomobject]@{ id = $id; ok = $res.ok; result = $res }
                if (-not $res.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $res.error }
                Reply $reply
            }
            'ctxmenu' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guardReq = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) {
                    $guardReq = $req
                    $guard = Test-SendContext $ctx $req $false
                    if (-not $guard.ok) {
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('会话已切换，已取消右键菜单：' + $guard.error) })
                        break
                    }
                }
                $sx = 0.0; $sy = 0.0
                if ($req.x) { $sx = [double]$req.x }
                if ($req.y) { $sy = [double]$req.y }
                if ($sx -le 0 -or $sy -le 0) {
                    $rowY = 0.0
                    if ($req.rowY) { $rowY = [double]$req.rowY }
                    $found = Invoke-LocateImage $ctx $rowY 2500 $guardReq
                    if (-not $found.ok) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = ('没定位到图片：' + $found.error) }); break }
                    $sx = [double]$found.rect.x + [double]$found.rect.w / 2
                    $sy = [double]$found.rect.y + [double]$found.rect.h / 2
                }
                if ($guardReq) {
                    $guard = Test-SendContext $ctx $guardReq $false
                    if (-not $guard.ok) {
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('会话已切换，已取消右键菜单：' + $guard.error) })
                        break
                    }
                }
                $before = @{}
                foreach ($w in (Get-TopWindows ([int]$ctx.Process.Id))) { $before[[string]$w.Handle] = $true }
                $allBefore = @{}
                foreach ($w in (Get-AllTopWindows)) { $allBefore[[string]$w.Handle] = $true }
                Invoke-RightClickScreen $ctx $sx $sy
                Start-Sleep -Milliseconds 700
                $menus = @()
                for ($i = 0; $i -lt 12; $i++) {
                    $menus = @(Get-MenuWindows $ctx $before)
                    if ($menus.Count -gt 0) { break }
                    Start-Sleep -Milliseconds 200
                }
                $newWindows = @()
                foreach ($w in (Get-AllTopWindows)) {
                    if ($allBefore.ContainsKey([string]$w.Handle)) { continue }
                    if (-not $w.Visible) { continue }
                    if ($w.Width -le 0 -or $w.Height -le 0) { continue }
                    $items = @()
                    try { $items = @(Get-MenuItems $w.Handle) } catch { $items = @() }
                    $newWindows += [pscustomobject]@{ handle = [string]$w.Handle; cls = [string]$w.Class; title = [string]$w.Title; pid = [int]$w.ProcessId; w = [int]$w.Width; h = [int]$w.Height; items = $items }
                }
                $dom = @()
                try {
                    foreach ($n in $ctx.Root.FindAll($script:Desc, $script:All)) {
                        try {
                            $ct = $n.Current.ControlType.ProgrammaticName
                            if ($ct -notmatch 'Menu') { continue }
                            $nm = [string]$n.Current.Name
                            if (-not $nm) { continue }
                            $dom += [pscustomobject]@{ name = $nm; ct = $ct }
                            if ($dom.Count -ge 40) { break }
                        } catch { }
                    }
                } catch { }
                $invoked = $null
                $label = [string]$req.label
                if ($label -and $menus.Count -gt 0) {
                    $invoked = Invoke-MenuItemByName $menus $label
                    Start-Sleep -Milliseconds 600
                }
                if (-not $req.keep) { Close-Menus $ctx $menus }
                $result = [pscustomobject]@{ x = [math]::Round($sx, 0); y = [math]::Round($sy, 0); menus = $menus; newWindows = $newWindows; domMenu = $dom; invoked = $invoked }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = $result; state = (Get-State) })
                break
            }
            'collectsticker' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guardReq = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) {
                    $guardReq = $req
                    $guard = Test-SendContext $ctx $req $false
                    if (-not $guard.ok) {
                        Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消收藏：' + $guard.error) }); state = (Get-State) })
                        break
                    }
                }
                $rowY = 0.0
                if ($req.rowY) { $rowY = [double]$req.rowY }
                $label = '添加到表情'
                if ($req.label) { $label = [string]$req.label }
                # 真机实测：点完「添加到表情」后 QQ 要过 15~20 秒才把文件写进 personal_emoji\Ori，
                # 默认给 30 秒，别让上层以为失败了。
                $waitMs = 90000
                if ($req.waitMs) { $waitMs = [int]$req.waitMs }
                $emojiDir = ''
                if ($req.dir) { $emojiDir = [string]$req.dir }
                $found = Invoke-LocateImage $ctx $rowY 3000 $guardReq
                if (-not $found.ok) {
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; code = $found.code; error = ('没定位到图片：' + $found.error) }); state = (Get-State) })
                    break
                }
                $sx = [double]$found.rect.x + [double]$found.rect.w / 2
                $sy = [double]$found.rect.y + [double]$found.rect.h / 2
                $emoji = Get-EmojiDir $emojiDir
                if (-not $emoji) {
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; error = '找不到 QQ 表情目录（Tencent Files\<QQ号>\nt_qq\nt_data\Emoji\personal_emoji\Ori）' }); state = (Get-State) })
                    break
                }
                $before = @{}
                foreach ($f in (Get-ChildItem -LiteralPath $emoji -File -ErrorAction SilentlyContinue)) { $before[$f.Name.ToLower()] = $true }
                $t0 = (Get-Date).ToUniversalTime()
                $fg0 = Get-ForegroundInfo
                $fgHwndBefore = [QqDFg.N]::GetForegroundWindow()
                # 打开右键菜单时 QQ 会自己抢前台；给主窗口临时加 WS_EX_NOACTIVATE，
                # 阻断这条激活路径（收藏结束无论成败都会还原样式）。
                $noAct = Set-NoActivate $ctx.Handle $true
                Start-Sleep -Milliseconds 120
                if ($guardReq) {
                    $guard = Test-SendContext $ctx $guardReq $false
                    if (-not $guard.ok) {
                        if ($noAct) { [void](Set-NoActivate $ctx.Handle $false) }
                        Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消收藏：' + $guard.error) }); state = (Get-State) })
                        break
                    }
                }
                Invoke-RightClickScreen $ctx $sx $sy
                $fg1 = Get-ForegroundInfo
                $item = Get-DomMenuItem $ctx $label 15
                $fg2 = Get-ForegroundInfo
                if ($guardReq -and $item) {
                    $guard = Test-SendContext $ctx $guardReq $false
                    if (-not $guard.ok) {
                        $dismiss = Dismiss-DomMenu $ctx
                        if ($noAct) { [void](Set-NoActivate $ctx.Handle $false) }
                        Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; code = $guard.code; error = ('会话已切换，已取消收藏：' + $guard.error) }); state = (Get-State) })
                        break
                    }
                }
                if (-not $item) {
                    $dismiss = Dismiss-DomMenu $ctx
                    if ($noAct) { [void](Set-NoActivate $ctx.Handle $false) }
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; error = ('右键菜单里没有「' + $label + '」') }); state = (Get-State) })
                    break
                }
                $via = ''
                # 默认先用鼠标消息点（不抢前台）；点不动再退到 InvokePattern（会把 QQ 顶到前台）。
                # 真机结论：点鼠标（WM 消息）只会把菜单关掉，不触发菜单项；InvokePattern 才是真的
                # 调用（用「复制」验证过，剪贴板确实拿到图片）。所以默认走 Invoke，点鼠标只作兜底。
                $preferClick = $false
                if ($req.preferClick -eq $true) { $preferClick = $true }
                if ($req.forceClick) { $preferClick = $true }
                $clickVerified = $false
                if ($preferClick) {
                    $render = Get-RendererHwnd $ctx.Handle
                    if ($render -ne [System.IntPtr]::Zero -and (Invoke-Click $render $item)) {
                        Start-Sleep -Milliseconds 500
                        if (-not (Get-DomMenuItem $ctx $label 1)) { $clickVerified = $true; $via = 'click' }
                    }
                }
                $fgRestoredEarly = $false
                # 后台模式（preferClick）：点击没被验证成功就如实失败，绝不退回 InvokePattern，
                # 否则「全程后台」的实验结论会被一次暗地里的窗口前置污染。
                if (-not $via -and $preferClick) {
                    $dismiss = Dismiss-DomMenu $ctx
                    if ($noAct) { [void](Set-NoActivate $ctx.Handle $false) }
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; error = '点击菜单项没生效（后台模式，不退回 Invoke）'; via = ''; clickVerified = $false }); state = (Get-State) })
                    break
                }
                if (-not $via) {
                    try {
                        $pat = $null
                        if ($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) {
                            $noact = Set-NoActivate $ctx.Handle $true
                            $pat.Invoke(); $via = 'invoke'
                            [void](Set-NoActivate $ctx.Handle $false)
                            # Invoke 会把 QQ 顶到前台，立刻还回去；前台锁偶尔要重试几次才放行。
                            for ($k2 = 0; $k2 -lt 8 -and -not $fgRestoredEarly; $k2++) {
                                Start-Sleep -Milliseconds 250
                                $fgRestoredEarly = Restore-Foreground $fgHwndBefore $ctx.Handle
                            }
                        }
                    } catch { $via = '' }
                }
                $fg3 = Get-ForegroundInfo
                # A DOM menu item sometimes ignores InvokePattern (same behaviour as the sticker
                # panel cells), so confirm the menu actually went away; otherwise click its rect.
                if ($via -eq 'invoke') {
                    Start-Sleep -Milliseconds 450
                    $still = Get-DomMenuItem $ctx $label 2
                    if ($still) {
                        $render2 = Get-RendererHwnd $ctx.Handle
                        if ($render2 -ne [System.IntPtr]::Zero -and (Invoke-Click $render2 $still)) { $via = 'invoke+click' }
                    }
                }
                if (-not $via) {
                    $dismiss = Dismiss-DomMenu $ctx
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ ok = $false; error = '点不动菜单项' }); state = (Get-State) })
                    break
                }
                $deadline = (Get-Date).AddMilliseconds([math]::Max(1000, $waitMs))
                $added = $null
                $guard = 0
                while ((Get-Date) -lt $deadline) {
                    foreach ($f in (Get-ChildItem -LiteralPath $emoji -File -ErrorAction SilentlyContinue)) {
                        if ($before.ContainsKey($f.Name.ToLower())) { continue }
                        if ($f.LastWriteTimeUtc -lt $t0.AddSeconds(-3)) { continue }
                        $added = $f
                    }
                    if ($added) { break }
                    $guard++
                    # 等待期间如果 QQ 又回到前台（键盘焦点漂移），继续还原，别让用户看到窗口被抢。
                    if (($guard % 8) -eq 0) { [void](Restore-Foreground $fgHwndBefore $ctx.Handle) }
                    Start-Sleep -Milliseconds 250
                }
                $dismiss = Dismiss-DomMenu $ctx
                if ($noAct) { [void](Set-NoActivate $ctx.Handle $false) }
                $fg4 = Get-ForegroundInfo
                # 收藏菜单的点击会让 QQ 自己把窗口提到前台；如果前台确实被换成了 QQ 主窗口，
                # 就把它还给用户原来的窗口。只在前台等于我们驱动的这个窗口时才动，避免抢用户后来切过去的窗口。
                $fgRestored = Restore-Foreground $fgHwndBefore $ctx.Handle
                $hash = ''; $file = ''; $bytes = 0
                if ($added) {
                    $hash = [System.IO.Path]::GetFileNameWithoutExtension($added.Name).ToLower()
                    $file = [string]$added.Name
                    $bytes = [int64]$added.Length
                }
                $elapsed = [int]((Get-Date).ToUniversalTime() - $t0).TotalMilliseconds
                $err = ''
                if (-not $added) { $err = '菜单点到了，但表情目录里没有出现新文件（可能这张已经收藏过，或 QQ 还在写盘）' }
                $result = [pscustomobject]@{ ok = [bool]$added; hash = $hash; file = $file; bytes = $bytes; dir = $emoji; via = $via; clickVerified = $clickVerified; elapsedMs = $elapsed; x = [math]::Round($sx, 0); y = [math]::Round($sy, 0); error = $err; fg0 = $fg0; fg1 = $fg1; fg2 = $fg2; fg3 = $fg3; fg4 = $fg4; fgRestoredEarly = $fgRestoredEarly; fgRestored = $fgRestored }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = $result; state = (Get-State) })
                break
            }

            'invokeitem' {
                # 调试用：对 DOM 菜单项用 InvokePattern（会顶前台），先记前台，调用完立刻还原。
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $guard = Test-SendContext $ctx $req $true
                if (-not $guard.ok) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('已取消菜单点击：' + $guard.error) }); break }
                $label = '添加到表情'
                if ($req.label) { $label = [string]$req.label }
                # 先跑一次 Get-ForegroundInfo，让 QqDFg2 的 Add-Type 生效
                [void](Get-ForegroundInfo)
                $prev = [QqDFg2.N]::GetForegroundWindow()
                $item = Get-DomMenuItem $ctx $label 10
                if (-not $item) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'menu item not found' }); break }
                $via = ''
                try {
                    $pat = $null
                    if ($item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pat)) { $pat.Invoke(); $via = 'invoke' }
                } catch { $via = '' }
                $restored = Restore-Foreground $prev $ctx.Handle
                Start-Sleep -Milliseconds 400
                $still = Get-DomMenuItem $ctx $label 1
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ label = $label; via = $via; restored = [bool]$restored; menuStillOpen = [bool]$still }) })
                break
            }

            'clickitem' {
                # 调试用：按屏幕坐标点菜单项——先用 WindowFromPoint 找准真正接鼠标的子窗口，
                # 再把屏幕坐标转成那个窗口的客户坐标发 WM 消息（避免发错窗口导致“菜单关了但没点中”）。
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $guard = Test-SendContext $ctx $req $true
                if (-not $guard.ok) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('已取消菜单点击：' + $guard.error) }); break }
                $label = '添加到表情'
                if ($req.label) { $label = [string]$req.label }
                $item = Get-DomMenuItem $ctx $label 10
                if (-not $item) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'menu item not found' }); break }
                $r = $item.Current.BoundingRectangle
                $px = [int][math]::Round([double]$r.X + [double]$r.Width / 2)
                $py = [int][math]::Round([double]$r.Y + [double]$r.Height / 2)
                $pt = New-Object QqD.Native+POINT
                $pt.X = $px; $pt.Y = $py
                $child = [QqD.Native]::WindowFromPoint($pt)
                $sb = New-Object System.Text.StringBuilder 128
                [void][QqD.Native]::GetClassName($child, $sb, 128)
                $cls = $sb.ToString()
                $cp = New-Object QqD.Native+POINT
                $cp.X = $px; $cp.Y = $py
                [void][QqD.Native]::ScreenToClient($child, [ref]$cp)
                $lp = [QqD.Native]::MakeLParam($cp.X, $cp.Y)
                [void][QqD.Native]::SendMessage($child, $script:WM_MOUSEMOVE, [System.IntPtr]0, $lp)
                Start-Sleep -Milliseconds 80
                [void][QqD.Native]::SendMessage($child, $script:WM_LBUTTONDOWN, [System.IntPtr]1, $lp)
                Start-Sleep -Milliseconds 80
                [void][QqD.Native]::SendMessage($child, $script:WM_LBUTTONUP, [System.IntPtr]0, $lp)
                Start-Sleep -Milliseconds 500
                $still = Get-DomMenuItem $ctx $label 1
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ label = $label; screenX = $px; screenY = $py; child = [string]$child; childClass = $cls; clientX = $cp.X; clientY = $cp.Y; menuStillOpen = [bool]$still }) })
                break
            }

            'vk' {
                # 调试用：只向渲染窗口发按键消息（不点鼠标、不抢前台）。
                # keys 是 VK 码数组，按顺序发 down/up；返回发送的键。
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $guard = Test-SendContext $ctx $req $true
                if (-not $guard.ok) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('已取消按键：' + $guard.error) }); break }
                $render = Get-RendererHwnd $ctx.Handle
                if ($render -eq [IntPtr]::Zero) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'renderer hwnd not found' }); break }
                $keys = @()
                if ($req.keys) { foreach ($k in $req.keys) { $keys += [int]$k } }
                foreach ($k in $keys) {
                    $lDown = [System.IntPtr](([int64]$k -shl 16) -bor 1)
                    $lUp = [System.IntPtr]([int64](([int64]$k -shl 16) -bor 0xC0000001))
                    [void][QqD.Native]::SendMessage($render, 0x0100, [System.IntPtr]$k, $lDown)
                    Start-Sleep -Milliseconds 40
                    [void][QqD.Native]::SendMessage($render, 0x0101, [System.IntPtr]$k, $lUp)
                    Start-Sleep -Milliseconds 60
                }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = ([pscustomobject]@{ sent = $keys }) })
                break
            }

            'shot' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guardReq = $null
                if ($req.target -or $req.chatType -or $req.self -or $req.hwnd -or $req.pid) {
                    $guardReq = $req
                    $guard = Test-SendContext $ctx $req $false
                    if (-not $guard.ok) {
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('会话已切换，已取消截图：' + $guard.error) })
                        break
                    }
                }
                $x = 0; $y = 0; $w = 0; $h = 0
                if ($req.rect) {
                    $x = [double]$req.rect.x; $y = [double]$req.rect.y
                    $w = [double]$req.rect.w; $h = [double]$req.rect.h
                }
                # When the caller knows which row the picture was on, re-locate that row right now:
                # a rect measured before new messages/scrolling can point at another picture or at
                # empty space. Coordinates alone are never proof (audit A20).
                $rowY = 0.0
                if ($req.rowY) { $rowY = [double]$req.rowY }
                if ($rowY -gt 0) {
                    $found = Invoke-LocateImage $ctx $rowY 1200 $guardReq
                    if (-not $found.ok -or -not $found.rect) {
                        $code = 'stale_rect'
                        if ($found.code) { $code = [string]$found.code }
                        Reply ([pscustomobject]@{ id = $id; ok = $false; code = $code; error = ('图片位置已变化或已滚出视野：' + $found.error) })
                        break
                    }
                    $x = [double]$found.rect.x; $y = [double]$found.rect.y
                    $w = [double]$found.rect.w; $h = [double]$found.rect.h
                }
                $shot = Invoke-Capture $ctx $x $y $w $h
                $reply = [pscustomobject]@{ id = $id; ok = $shot.ok; result = $shot }
                if (-not $shot.ok) {
                    $reply | Add-Member -NotePropertyName error -NotePropertyValue $shot.error
                    $reply | Add-Member -NotePropertyName code -NotePropertyValue 'capture_failed'
                }
                Reply $reply
            }
            'scroll' {
            $ctx = Get-QqWindow
            $panel = Invoke-StickerPanel $ctx $true
            if (-not $panel) { Reply ([pscustomobject]@{ id = $req.id; ok = $false; error = '面板没有打开' }); continue }
            $before = @(Get-StickerCells $panel | ForEach-Object { [pscustomobject]@{ i = $_.Index; t = $_.Title; y = [int][math]::Round($_.Y) } })
            $notches = 1
            if ($null -ne $req.notches) { $notches = [int]$req.notches }
            $mode = 'wheel'
            if ($req.mode) { $mode = [string]$req.mode }
            $render = Get-RendererHwnd $ctx.Handle
            if ($mode -eq 'key') {
                $pr = $panel.Current.BoundingRectangle
                Click-ScreenPoint $ctx ($pr.X + 30) ($pr.Y + 8)
                Start-Sleep -Milliseconds 250
                Send-Vk $render 0x22 2
            } elseif ($mode -eq 'main') {
                Scroll-StickersTarget $ctx $panel $notches $true
            } elseif ($mode -eq 'drag') {
                [void](Drag-StickerPane $ctx $panel ($notches * -60))
            } else {
                Scroll-Stickers $ctx $panel $notches
            }
            Start-Sleep -Milliseconds 350
            $panel2 = Get-PanelNode $ctx.Root
            if (-not $panel2) { $panel2 = $panel }
            $after = @(Get-StickerCells $panel2 | ForEach-Object { [pscustomobject]@{ i = $_.Index; t = $_.Title; y = [int][math]::Round($_.Y) } })
            [void](Invoke-StickerPanel $ctx $false)
            Reply ([pscustomobject]@{ id = $req.id; ok = $true; result = [pscustomobject]@{ before = $before; after = $after } })
            continue
        }        'scrollpane' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $panel = Invoke-StickerPanel $ctx $true
                if (-not $panel) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'panel not open' }); break }
                $cells = @(Wait-StickerCells $panel 10)
                $vp = Get-StickerViewport $panel
                $pats = @()
                if ($vp) { try { foreach ($pt in $vp.Element.GetSupportedPatterns()) { $pats += $pt.ProgrammaticName } } catch { } }
                $beforeY = -1
                if ($cells.Count -gt 0) { $beforeY = [int][math]::Round($cells[0].Y) }
                $percent0 = -1
                if ($pats -contains 'ScrollPatternIdentifiers.Pattern') {
                    try { $sp = $vp.Element.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern); $percent0 = [double]$sp.Current.VerticalScrollPercent } catch { }
                }
                $moved = Scroll-StickerPane $vp
                Start-Sleep -Milliseconds 300
                $cells2 = @(Get-StickerCells $panel)
                $afterY = -1
                if ($cells2.Count -gt 0) { $afterY = [int][math]::Round($cells2[0].Y) }
                $percent1 = -1
                if ($pats -contains 'ScrollPatternIdentifiers.Pattern') {
                    try { $sp = $vp.Element.GetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern); $percent1 = [double]$sp.Current.VerticalScrollPercent } catch { }
                }
                [void](Invoke-StickerPanel $ctx $false)
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{
                    viewportClass = $(if ($vp) { [string]$vp.Element.Current.ClassName } else { '' })
                    viewportRect  = $(if ($vp) { "$([int]$vp.Rect.X),$([int]$vp.Rect.Y) $([int]$vp.Rect.Width)x$([int]$vp.Rect.Height)" } else { '' })
                    patterns      = ($pats -join ',')
                    cells         = $cells.Count
                    beforeY       = $beforeY
                    afterY        = $afterY
                    percent0      = $percent0
                    percent1      = $percent1
                    moved         = $moved
                } })
            }
            'panelopen' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $panel = Invoke-StickerPanel $ctx $true
                $vp = $null
                if ($panel) { $vp = Get-StickerViewport $panel }
                Reply ([pscustomobject]@{ id = $id; ok = ($null -ne $panel); result = [pscustomobject]@{ viewport = $(if ($vp) { "$([int]$vp.Rect.X),$([int]$vp.Rect.Y) $([int]$vp.Rect.Width)x$([int]$vp.Rect.Height)" } else { '' }) } })
            }
            'panelclose' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                [void](Invoke-StickerPanel $ctx $false)
                Reply ([pscustomobject]@{ id = $id; ok = $true })
            }
            'tallpanel' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $target = 2400
                if ($req.height) { $target = [int]$req.height }
                $before = Set-QqWindowTall $ctx $target
                $panel = Invoke-StickerPanel $ctx $true
                $vp = $null
                $cells = @()
                $inside = 0
                if ($panel) {
                    $cells = @(Wait-StickerCells $panel 10)
                    $vp = Get-StickerViewport $panel
                    if ($vp) {
                        foreach ($c in $cells) {
                            if ($c.X -ge ($vp.Rect.X - 1) -and $c.Y -ge ($vp.Rect.Y - 1) -and ($c.X + $c.W) -le ($vp.Rect.X + $vp.Rect.Width + 1) -and ($c.Y + $c.H) -le ($vp.Rect.Y + $vp.Rect.Height + 1)) { $inside += 1 }
                        }
                    }
                    [void](Invoke-StickerPanel $ctx $false)
                }
                $r2 = New-Object QqD.Native+RECT
                [void][QqD.Native]::GetWindowRect($ctx.Handle, [ref]$r2)
                $winNow = "$($r2.Left),$($r2.Top) $($r2.Right - $r2.Left)x$($r2.Bottom - $r2.Top)"
                Restore-QqWindowRect $ctx $before
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{
                    before      = "$($before.X),$($before.Y) $($before.Width)x$($before.Height)"
                    tall        = $winNow
                    panelOpen   = ($null -ne $panel)
                    viewport    = $(if ($vp) { "$([int]$vp.Rect.X),$([int]$vp.Rect.Y) $([int]$vp.Rect.Width)x$([int]$vp.Rect.Height)" } else { '' })
                    cells       = $cells.Count
                    fullyInside = $inside
                } })
            }
            'stickers' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $list = Get-StickerList $ctx
                $reply = [pscustomobject]@{ id = $id; ok = $list.ok; result = $list }
                if (-not $list.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $list.error }
                Reply $reply
            }
            'emojiscan' {
                $res = Invoke-EmojiScan ([string]$req.dir)
                $reply = [pscustomobject]@{ id = $id; ok = $res.ok; result = $res }
                if (-not $res.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $res.error }
                Reply $reply
            }
            'cellimage' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $title = ''
                $fp = ''
                $index = -1
                if ($req.title) { $title = [string]$req.title }
                if ($req.fp) { $fp = [string]$req.fp }
                if ($null -ne $req.index) { $index = [int]$req.index }
                $res = Invoke-CellImage $ctx $fp $title $index
                $reply = [pscustomobject]@{ id = $id; ok = $res.ok; result = $res }
                if (-not $res.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $res.error }
                Reply $reply
            }
            'checkstickers' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $entries = @()
                if ($req.entries) { $entries = @($req.entries) }
                if ($entries.Count -eq 0) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'missing entries' }); break }
                $res = Invoke-CheckStickers $ctx $entries
                $reply = [pscustomobject]@{ id = $id; ok = $res.ok; result = $res }
                if (-not $res.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $res.error }
                Reply $reply
            }
            'matchsticker' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $hash = ''
                $title = ''
                $index = -1
                $dhash = ''
                $fp = ''
                if ($req.hash) { $hash = [string]$req.hash }
                if ($req.title) { $title = [string]$req.title }
                if ($req.dhash) { $dhash = [string]$req.dhash }
                if ($req.fp) { $fp = [string]$req.fp }
                if ($null -ne $req.index) { $index = [int]$req.index }
                $res = Invoke-MatchSticker $ctx $hash $title $index $dhash $fp
                $reply = [pscustomobject]@{ id = $id; ok = $res.ok; result = $res }
                if (-not $res.ok) { $reply | Add-Member -NotePropertyName error -NotePropertyValue $res.error }
                Reply $reply
            }
            'sendsticker' {
                $ctx = Get-QqWindow
                if (-not $ctx) {
                    $res = [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'window_missing'; error = '未发送：QQNT window not found' }
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res; state = (Get-State) })
                    break
                }
                $hash = ''
                $title = ''
                $index = -1
                $dhash = ''
                $fp = ''
                if ($req.hash) { $hash = [string]$req.hash }
                if ($req.title) { $title = [string]$req.title }
                if ($req.dhash) { $dhash = [string]$req.dhash }
                if ($req.fp) { $fp = [string]$req.fp }
                if ($null -ne $req.index) { $index = [int]$req.index }
                if (-not $hash -and -not $title -and -not $dhash -and -not $fp -and $index -lt 0) {
                    $res = [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'missing_identifier'; error = '未发送：missing hash / title / dhash / index' }
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res; state = (Get-State) })
                    break
                }
                $script:StickerClicked = $false
                try {
                    $res = Invoke-SendSticker $ctx $hash $title $index $dhash $fp 14 60 $req
                } catch {
                    $err = $_.Exception.Message
                    if ($script:StickerClicked) {
                        $res = [pscustomobject]@{ ok = $true; clicked = $true; submitted = $true; delivery = 'uncertain'; code = 'post_click_error'; error = ('已点击表情，但后续操作出错（' + $err + '），无法确认是否已发出；请勿重复发送'); title = $title; hash = $hash; matchedBy = ''; index = $index; closed = $false; viaEnter = $false }
                    } else {
                        $res = [pscustomobject]@{ ok = $false; clicked = $false; submitted = $false; delivery = 'not_sent'; code = 'send_error'; error = ('未发送：' + $err); title = $title; hash = $hash; matchedBy = ''; index = $index; closed = $false; viaEnter = $false }
                    }
                }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = $res; state = (Get-State) })
            }
            'flush' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'window_missing'; error = 'QQNT window not found' }); break }
                $guard = Test-SendContext $ctx $req $true
                if (-not $guard.ok) {
                    Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('未提交：' + $guard.error) })
                    break
                }
                $render = Get-RendererHwnd $ctx.Handle
                $draft = $false
                if ($render -ne [System.IntPtr]::Zero) {
                    foreach ($n in $ctx.Root.FindAll($script:Desc, $script:All)) {
                        try {
                            if ($n.Current.ClassName -like '*editor-el--inline-block*') { $draft = $true; break }
                        } catch { }
                    }
                }
                $editorText = Normalize-ChatText ([string](Get-EditorText $ctx.Root))
                if (-not $draft -or $render -eq [System.IntPtr]::Zero) {
                    Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{ draft = $draft; flushed = $false; submitted = $false; delivery = 'not_sent'; code = 'no_draft'; error = ''; editorText = $editorText; state = (Get-State) } })
                    break
                }
                # Enter sends whatever the editor holds: if there is typed text in it too, it may
                # be the user's draft. Refuse instead of flushing someone else's words.
                if ($editorText.Length -gt 0) {
                    $short = $editorText
                    if ($short.Length -gt 24) { $short = $short.Substring(0, 24) + '…' }
                    Reply ([pscustomobject]@{ id = $id; ok = $false; code = 'editor_has_draft'; error = ('未提交：输入框里除了表情草稿还有文字「' + $short + '」，为保护草稿没有按回车') })
                    break
                }
                $guard2 = Test-SendContext $ctx $req $true
                if (-not $guard2.ok) {
                    Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard2.code; error = ('未提交：' + $guard2.error) })
                    break
                }
                Send-Vk $render 0x0D 1
                Start-Sleep -Milliseconds 650
                $afterText = Normalize-ChatText ([string](Get-EditorText $ctx.Root))
                $delivery = 'sent'
                $code = ''
                $errText = ''
                if ($afterText.Length -gt 0) {
                    $delivery = 'uncertain'
                    $code = 'not_confirmed'
                    $errText = '已按下回车提交表情草稿，但输入框里仍有内容（可能渲染慢或提交失败）；请勿重复提交'
                }
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{ draft = $true; flushed = $true; submitted = $true; delivery = $delivery; code = $code; error = $errText; editorText = $afterText; state = (Get-State) } })
            }
            'keys' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $guard = Test-SendContext $ctx $req $true
                if (-not $guard.ok) { Reply ([pscustomobject]@{ id = $id; ok = $false; code = $guard.code; error = ('已取消按键：' + $guard.error) }); break }
                $render = Get-RendererHwnd $ctx.Handle
                if ($render -eq [System.IntPtr]::Zero) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'renderer not found' }); break }
                $code = 0x22
                if ($null -ne $req.code) { $code = [int]$req.code }
                $times = 1
                if ($null -ne $req.times) { $times = [Math]::Max(1, [int]$req.times) }
                Send-Vk $render ([uint32]$code) $times
                Start-Sleep -Milliseconds 400
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{ code = $code; times = $times } })
            }
            'scrollto' {
                $ctx = Get-QqWindow
                if (-not $ctx) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = 'QQNT window not found' }); break }
                $panel = Get-PanelNode $ctx.Root 3
                if (-not $panel) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = '面板未打开' }); break }
                $cells = Wait-StickerCells $panel 6
                $idx = -1
                if ($null -ne $req.index) { $idx = [int]$req.index }
                if ($idx -lt 0 -or $idx -ge $cells.Count) { Reply ([pscustomobject]@{ id = $id; ok = $false; error = ('index out of range 0..' + ($cells.Count - 1)) }); break }
                $cell = $cells[$idx]
                $before = [pscustomobject]@{ x = [int]$cell.X; y = [int]$cell.Y }
                $via = 'none'
                try {
                    $p = $null
                    if ($cell.El.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$p)) {
                        ([System.Windows.Automation.ScrollItemPattern]$p).ScrollIntoView()
                        $via = 'scrollitem'
                    }
                } catch { $via = 'error:' + $_.Exception.Message }
                Start-Sleep -Milliseconds 500
                $after2 = Wait-StickerCells $panel 4
                $now = $null
                if ($idx -lt $after2.Count) { $now = $after2[$idx] }
                $after = if ($now) { [pscustomobject]@{ x = [int]$now.X; y = [int]$now.Y } } else { $null }
                $stillOpen = $null -ne (Get-PanelNode $ctx.Root 2)
                Reply ([pscustomobject]@{ id = $id; ok = $true; result = [pscustomobject]@{ via = $via; before = $before; after = $after; cells = $after2.Count; open = $stillOpen; title = $cell.Title } })
            }
            'quit' {
                Reply ([pscustomobject]@{ id = $id; ok = $true })
                $script:QuitRequested = $true
                break
            }
            default {
                Reply ([pscustomobject]@{ id = $id; ok = $false; error = ('unknown cmd: ' + $req.cmd) })
            }
        }
    } catch {
        Reply ([pscustomobject]@{ id = $id; ok = $false; error = $_.Exception.Message })
    }
    if ($script:QuitRequested) { break }
}
} finally {
    Remove-OwnLock
}
exit 0
