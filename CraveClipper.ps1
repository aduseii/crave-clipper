#Requires -Version 5.1
# Crave Clipper - Sitcom Crave's in-house YouTube clipper.
# The web app (docs/ folder, on GitHub Pages: https://aduseii.github.io/crave-clipper/) is the main way
# to use it, and this PC app is its worker. Both talk to the same Upstash Redis database: the PC takes
# jobs from it, cuts them here (YouTube blocks cloud servers), saves them to Google Drive
# (My Drive\Crave Clipper\Clips) and writes the result back.
# A tray app that serves a clipping page at http://localhost:8765 and cuts clips on this PC
# with yt-dlp + FFmpeg (+ Deno, which yt-dlp needs for YouTube). Clips also come in through a
# Google Drive queue folder (My Drive\Crave Clipper\Queue) so Claude can send jobs from any chat.
param([switch]$Background)

$ErrorActionPreference = 'Stop'
$App       = 'Crave Clipper'
$Version   = '1.9.2'      # bump this on every change pushed to GitHub - installed copies update themselves
$UpdateUrl = 'https://raw.githubusercontent.com/aduseii/crave-clipper/main/CraveClipper.ps1'
$Port      = 8765
$BaseUrl   = "http://localhost:$Port/"
$WebUrl    = 'https://aduseii.github.io/crave-clipper/'

$AppDir     = Split-Path -Parent $PSCommandPath
$DataDir    = Join-Path $env:APPDATA 'CraveClipper'
$BinDir     = Join-Path $env:LOCALAPPDATA 'CraveClipper\bin'
$WorkDir    = Join-Path $env:LOCALAPPDATA 'CraveClipper\work'
$SettingsPath = Join-Path $DataDir 'settings.json'
$JobsPath     = Join-Path $DataDir 'jobs.json'
$LogPath      = Join-Path $DataDir 'error.log'
$SetupStatus  = Join-Path $DataDir 'setup-status.txt'
$RunKey       = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$LauncherPath = Join-Path $AppDir 'CraveClipper.vbs'

foreach ($d in @($DataDir, $BinDir, $WorkDir)) { if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Force -Path $d | Out-Null } }

function Write-Log([string]$m) {
    try { Add-Content -LiteralPath $LogPath -Value ('{0:yyyy-MM-dd HH:mm:ss}  {1}' -f (Get-Date), $m) -Encoding UTF8 } catch {}
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.Net.Http
[System.Windows.Forms.Application]::EnableVisualStyles()

# ---------------------------------------------------------------- single instance
$mutex = New-Object System.Threading.Mutex($false, 'Local\CraveClipperApp')
$gotLock = $false
try { $gotLock = $mutex.WaitOne(4000) } catch [System.Threading.AbandonedMutexException] { $gotLock = $true }
if (-not $gotLock) {
    # already running: just open the page
    if (-not $Background) { Start-Process ($BaseUrl + '?open=1') }
    exit
}

# ---------------------------------------------------------------- settings
function Find-DriveRoot {
    $cands = New-Object System.Collections.ArrayList
    foreach ($d in [IO.DriveInfo]::GetDrives()) {
        try { if ($d.DriveType -ne 'Network' -and $d.IsReady) { [void]$cands.Add((Join-Path $d.RootDirectory.FullName 'My Drive')) } } catch {}
    }
    [void]$cands.Add((Join-Path $env:USERPROFILE 'My Drive'))
    [void]$cands.Add((Join-Path $env:USERPROFILE 'Google Drive\My Drive'))
    [void]$cands.Add((Join-Path $env:USERPROFILE 'Google Drive'))
    foreach ($p in $cands) { if (Test-Path -LiteralPath $p) { return $p } }
    return $null
}

$Defaults = [ordered]@{
    OutDir           = (Join-Path ([Environment]::GetFolderPath('MyVideos')) 'Sitcom Crave Clips')
    QueueDir         = ''
    Cookies          = ''
    Formats          = @('16x9')
    Mode             = 'fit'
    AutoStart        = $false     # start with Windows: off unless ticked in Settings (replaces StartWithWindows, which was on)
    LastToolUpdate   = ''
    Server           = ''
    WorkerKey        = ''
    UseLocal         = $true      # cut from a copy of the video already on this PC when there is one
    LocalDirs        = @((Join-Path $env:USERPROFILE 'Downloads'), [Environment]::GetFolderPath('MyVideos'), [Environment]::GetFolderPath('Desktop'))
}

function Load-Settings {
    $s = [ordered]@{}
    foreach ($k in $Defaults.Keys) { $s[$k] = $Defaults[$k] }
    if (Test-Path -LiteralPath $SettingsPath) {
        try {
            $j = [IO.File]::ReadAllText($SettingsPath) | ConvertFrom-Json
            foreach ($p in $j.PSObject.Properties) { if ($s.Contains($p.Name)) { $s[$p.Name] = $p.Value } }
        } catch { Write-Log "settings: $_" }
    }
    if (-not $s['QueueDir']) {
        $root = Find-DriveRoot
        if ($root) { $s['QueueDir'] = Join-Path $root 'Crave Clipper' }
    }
    $s['Formats'] = @($s['Formats'])
    $s['LocalDirs'] = @($s['LocalDirs'] | Where-Object { $_ })
    return $s
}
function Save-Settings {
    try { [IO.File]::WriteAllText($SettingsPath, ($script:S | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false)) } catch { Write-Log "save settings: $_" }
}
$script:S = Load-Settings

# ---------------------------------------------------------------- helpers
function To-Seconds($t) {
    if ($null -eq $t) { return $null }
    $t = ([string]$t).Trim()
    if (-not $t) { return $null }
    if ($t -notmatch '^\d+(:\d{1,2}){0,2}(\.\d+)?$') { return $null }
    $parts = $t.Split(':')
    $sec = 0.0
    foreach ($p in $parts) { $sec = $sec * 60 + [double]::Parse($p, [Globalization.CultureInfo]::InvariantCulture) }
    return $sec
}
function Format-Time([double]$s) {
    $ts = [TimeSpan]::FromSeconds([math]::Floor($s))
    if ($ts.TotalHours -ge 1) { return '{0}:{1:00}:{2:00}' -f [int][math]::Floor($ts.TotalHours), $ts.Minutes, $ts.Seconds }
    return '{0}:{1:00}' -f $ts.Minutes, $ts.Seconds
}
function Get-VideoId([string]$url) {
    $m = [regex]::Match($url, '(?:v=|youtu\.be/|shorts/|embed/|live/)([A-Za-z0-9_-]{11})')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}
function Clean-Name([string]$n) {
    if (-not $n) { return '' }
    $n = [regex]::Replace($n, '[\\/:*?"<>|%^&!\x00-\x1f]', ' ')
    $n = [regex]::Replace($n, '\s+', ' ').Trim().TrimEnd('.')
    if ($n.Length -gt 90) { $n = $n.Substring(0, 90).Trim() }
    return $n
}
function Get-FreePath([string]$dir, [string]$base, [string]$ext) {
    $p = Join-Path $dir ($base + $ext)
    $i = 2
    while ((Test-Path -LiteralPath $p) -or ($script:Reserved -contains $p)) { $p = Join-Path $dir ('{0} ({1}){2}' -f $base, $i, $ext); $i++ }
    [void]$script:Reserved.Add($p)
    return $p
}
function Q([string]$s) { return '"' + $s.Replace('%', '%%') + '"' }
function Test-Ready {
    foreach ($f in 'yt-dlp.exe', 'ffmpeg.exe', 'deno.exe') { if (-not (Test-Path -LiteralPath (Join-Path $BinDir $f))) { return $false } }
    return $true
}
$script:Reserved = New-Object System.Collections.ArrayList

$FormatInfo = @{
    '16x9' = @{ Label = '16:9'; Suffix = '' }
    '4x5'  = @{ Label = '4:5';  Suffix = ' 4x5';  W = 1080; H = 1350 }
    '9x16' = @{ Label = '9:16'; Suffix = ' 9x16'; W = 1080; H = 1920 }
}

# ---------------------------------------------------------------- jobs
$script:Jobs = New-Object System.Collections.ArrayList

function Save-Jobs {
    try {
        $keep = @($script:Jobs | Select-Object -Last 40 | ForEach-Object { Get-JobView $_ $true })
        [IO.File]::WriteAllText($JobsPath, (ConvertTo-Json -InputObject $keep -Depth 5), (New-Object Text.UTF8Encoding $false))
    } catch { Write-Log "save jobs: $_" }
}
function Get-JobView($j, [bool]$full = $false) {
    $v = [ordered]@{
        id = $j.id; url = $j.url; videoId = $j.videoId; name = $j.name
        start = $j.start; end = $j.end; startText = (Format-Time $j.start); endText = (Format-Time $j.end)
        formats = @($j.formats); mode = $j.mode; quality = $j.quality; source = $j.source
        status = $j.status; stage = $j.stage; progress = $j.progress; error = $j.error
        outputs = @($j.outputs); created = $j.created
        thumb = $j.thumb; thumbOnly = [bool]$j.thumbOnly; thumbText = ''
        file = [string]$j.file; localFile = [string]$j.localFile
        scenes = @($j.scenes | Where-Object { $_ })
    }
    if ($null -ne $j.thumb) { $v['thumbText'] = Format-Time $j.thumb }
    if ($full) { $v['driveFile'] = $j.driveFile; $v['remoteId'] = $j.remoteId }
    return $v
}
function Load-Jobs {
    if (-not (Test-Path -LiteralPath $JobsPath)) { return }
    try {
        $arr = [IO.File]::ReadAllText($JobsPath) | ConvertFrom-Json
        foreach ($o in @($arr)) {
            $j = @{}
            foreach ($p in $o.PSObject.Properties) { $j[$p.Name] = $p.Value }
            $j['formats'] = @($j['formats']); $j['outputs'] = @($j['outputs'])
            $j['scenes'] = @($j['scenes'] | Where-Object { $_ })
            if ($j.status -eq 'running') { $j.status = 'queued'; $j.stage = 'Waiting'; $j.progress = 0 }
            [void]$script:Jobs.Add($j)
        }
    } catch { Write-Log "load jobs: $_" }
}

function New-ClipJob($d, [string]$source = 'page', [string]$driveFile = '', [string]$remoteId = '') {
    $url = ([string]$d.url).Trim().Trim('"')
    $file = ''
    if ($d.file) { $file = ([string]$d.file).Trim().Trim('"') }
    elseif ($url -match '^([A-Za-z]:\\|\\\\)') { $file = $url.Trim('"'); $url = '' }   # a path pasted in the link box
    if ($file) {
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return @{ error = "That video isn't on the PC: $file" } }
    } elseif ($url -notmatch '^https?://') { return @{ error = 'Paste a full video link (https://...), or the path of a video on your PC.' } }
    $thumbOnly = $false
    if ($d.thumbOnly -eq $true -or [string]$d.thumbOnly -eq '1' -or [string]$d.thumbOnly -eq 'true') { $thumbOnly = $true }
    $thumb = $null
    if ($d.thumb -and ([string]$d.thumb).Trim()) {
        $thumb = To-Seconds $d.thumb
        if ($null -eq $thumb) { return @{ error = 'The thumbnail time must look like 17:45 or 1:02:05.' } }
    }
    $scenes = @(); $len = $null
    if ($thumbOnly) {
        if ($null -eq $thumb) { return @{ error = 'Pick a time for the thumbnail.' } }
        $start = $thumb; $end = $thumb + 2
    } elseif (@($d.scenes | Where-Object { $_ }).Count) {
        try { $scenes = @(Read-Scenes $d.scenes ([string]$d.mode)) } catch { return @{ error = [string]$_.Exception.Message } }
        $start = ($scenes | Measure-Object -Property start -Minimum).Minimum
        $end   = ($scenes | Measure-Object -Property end -Maximum).Maximum
        $len   = 0.0; foreach ($s in $scenes) { $len += $s.end - $s.start }
    } else {
        $start = To-Seconds $d.start
        $end   = To-Seconds $d.end
    }
    if ($null -eq $start -or $null -eq $end) { return @{ error = 'Times must look like 17:20 or 1:02:05.' } }
    if ($end -le $start) { return @{ error = 'The end time has to be after the start time.' } }
    if ($null -eq $len) { $len = $end - $start }
    if ($len -gt 1800) { return @{ error = 'Clips can be up to 30 minutes long.' } }

    $fmts = @()
    $raw = $d.formats
    if ($raw -is [string]) { $raw = $raw.Split(',') }
    foreach ($f in @($raw)) { $f = ([string]$f).Trim().Replace(':', 'x'); if ($FormatInfo.ContainsKey($f) -and $fmts -notcontains $f) { $fmts += $f } }
    if ($fmts.Count -eq 0) { $fmts = @('16x9') }
    $mode = [string]$d.mode
    if ($mode -ne 'fit' -and $mode -ne 'crop') { $mode = [string]$script:S['Mode'] }
    $quality = [string]$d.quality
    if (-not $QualityInfo.Contains($quality)) { $quality = '1080' }

    $vid = Get-VideoId $url
    $name = Clean-Name ([string]$d.name)
    if (-not $name) {
        $word = 'Clip'; if ($thumbOnly) { $word = 'Thumbnail' }
        $what = $vid; if ($file -and -not $vid) { $what = [IO.Path]::GetFileNameWithoutExtension($file); if ($what.Length -gt 60) { $what = $what.Substring(0, 60) } }
        $name = Clean-Name ('{0} {1} {2}' -f $word, $what, ((Format-Time $start) -replace ':', '.'))
    }

    $id = '{0}-{1}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'), ([guid]::NewGuid().ToString('N').Substring(0, 4))
    $j = @{
        id = $id; url = $url; videoId = $vid; name = $name; start = $start; end = $end
        formats = $fmts; mode = $mode; quality = $quality; source = $source; driveFile = $driveFile
        thumb = $thumb; thumbOnly = $thumbOnly; remoteId = $remoteId; file = $file; localFile = ''; scenes = $scenes
        status = 'queued'; stage = 'Waiting'; progress = 0; error = ''; outputs = @()
        created = (Get-Date).ToString('s')
    }
    [void]$script:Jobs.Add($j)
    Save-Jobs
    return $j
}

# Quality: the most resolution to fetch, and how hard to encode. Every clip is re-encoded to H.264 MP4
# for Instagram, X and TikTok, once: the download itself is an untouched copy of what YouTube sends.
$QualityInfo = [ordered]@{
    'best' = @{ Enc = '-c:v libx264 -preset medium -crf 16'; Audio = '256k' }
    '2160' = @{ Enc = '-c:v libx264 -preset medium -crf 16'; Audio = '256k' }
    '1440' = @{ Enc = '-c:v libx264 -preset medium -crf 17'; Audio = '256k' }
    '1080' = @{ Enc = '-c:v libx264 -preset faster -crf 17'; Audio = '256k' }
    '720'  = @{ Enc = '-c:v libx264 -preset faster -crf 18'; Audio = '192k' }
    '480'  = @{ Enc = '-c:v libx264 -preset veryfast -crf 21'; Audio = '128k' }
}
# Which YouTube version to fetch. -S res:N picks the closest at or below N, or the best there is if the
# video is smaller. Then: no HDR (it comes out grey and washed out as a normal MP4), the original language,
# plain https (FFmpeg can lose the picture when it starts in the middle of an HLS stream), the higher
# bitrate Premium version when YouTube offers one, and VP9 before H.264, which YouTube squeezes harder.
function Get-SourceArgs([string]$qk, $formats, [bool]$crop) {
    $res = 'res'
    if ($qk -match '^\d+$') {
        $n = [int]$qk
        # a 4:5 or 9:16 crop only keeps a slice of the picture and enlarges it, so start from a sharper one
        if ($crop -and $n -eq 1080 -and @($formats | Where-Object { $_ -ne '16x9' }).Count) { $n = 1440 }
        $res = "res:$n"
    }
    return ('-f "bv*+ba/b" -S "{0},fps,hdr:SDR,lang,proto,source,vcodec:vp9"' -f $res)
}
# Keeps a 16:9 (or upright) picture within the chosen quality. Never enlarges.
function Get-CapFilter([string]$qk) {
    if ($qk -notmatch '^\d+$') { return '' }
    $n = [int]$qk; $long = [int][math]::Ceiling($n * 8 / 9) * 2
    $k = "min(1,min($n/min(iw,ih),$long/max(iw,ih)))"
    return "scale='round(iw*$k/2)*2':'round(ih*$k/2)*2':flags=lanczos"
}
function Get-FrameArgs([string]$f, [string]$mode) {
    # ffmpeg video filter arguments for a format; '' keeps the original 16:9 frame
    if ($f -eq '16x9') { return '' }
    $W = $FormatInfo[$f].W; $H = $FormatInfo[$f].H
    if ($mode -eq 'crop') { return ('-vf "crop=trunc(ih*{0}/{1}/2)*2:ih,scale={0}:{1}:flags=lanczos,setsar=1"' -f $W, $H) }
    # fit: the whole frame stays in view over a blurred copy of itself, so nobody gets cut off
    return ('-filter_complex "[0:v]split[a][b];[a]scale={0}:{1}:force_original_aspect_ratio=increase,crop={0}:{1},boxblur=25:2,eq=brightness=-0.08[bg];[b]scale={0}:{1}:force_original_aspect_ratio=decrease:flags=lanczos[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1[v]" -map "[v]"' -f $W, $H)
}

# ---------------------------------------------------------------- scenes (timeline editor)
# A job can carry "scenes": [{start, end, mode, x}, ...] in playing order. Each scene is cut out and they
# are joined into one clip. mode is 'fit' or 'crop' for 4:5 and 9:16; x (0 to 1) is where the middle of
# the crop sits across the frame, 0.5 = centre. Without scenes a job is one piece, start to end.
$MaxScenes = 12     # keeps the ffmpeg command under the 8191 characters cmd.exe allows
function Read-Scenes($raw, [string]$mode) {
    $list = @()
    foreach ($s in @($raw)) {
        if ($null -eq $s) { continue }
        $a = To-Seconds $s.start; $b = To-Seconds $s.end
        if ($null -eq $a -or $null -eq $b) { throw 'A scene has a time that could not be read.' }
        if ($b -le $a) { throw 'Every scene has to end after it starts.' }
        $m = [string]$s.mode; if ($m -ne 'fit' -and $m -ne 'crop') { $m = $mode }
        $x = 0.5
        if ($null -ne $s.x) { $x = [math]::Max(0.0, [math]::Min(1.0, [double]$s.x)) }
        $list += [pscustomobject]@{ start = $a; end = $b; mode = $m; x = $x }
    }
    if ($list.Count -gt $MaxScenes) { throw "A clip can have up to $MaxScenes scenes." }
    return $list
}
function Fmt-Num([double]$n) { return $n.ToString('0.###', [Globalization.CultureInfo]::InvariantCulture) }
function Get-SceneChain([string]$f, [string]$mode, [double]$x, [string]$tag, [string]$cap) {
    # ffmpeg filters that frame one scene for a format, without the input and output labels
    if ($f -eq '16x9') {
        if ($cap) { return "$cap,setsar=1" }
        return 'setsar=1'
    }
    $W = $FormatInfo[$f].W; $H = $FormatInfo[$f].H
    if ($mode -eq 'crop') {
        return ("crop='min(iw,trunc(ih*{0}/{1}/2)*2)':'min(ih,trunc(iw*{1}/{0}/2)*2)':'max(0,min(iw-ow,iw*{2}-ow/2))':(ih-oh)/2,scale={0}:{1}:flags=lanczos,setsar=1" -f $W, $H, (Fmt-Num $x))
    }
    return ('split[{2}a][{2}b];[{2}a]scale={0}:{1}:force_original_aspect_ratio=increase,crop={0}:{1},boxblur=25:2,eq=brightness=-0.08[{2}c];[{2}b]scale={0}:{1}:force_original_aspect_ratio=decrease:flags=lanczos[{2}d];[{2}c][{2}d]overlay=(W-w)/2:(H-h)/2,setsar=1' -f $W, $H, $tag)
}
# YouTube changes often break an older yt-dlp, and downloads get cut off now and then. So if one fails,
# update yt-dlp and try once more before giving up. Leftovers are deleted before each try: yt-dlp would
# take a half-finished file for a finished one. $again, when given, is the command for the second try.
function Add-Download($lines, [string]$cmd, [string]$partial, [string]$again = $cmd) {
    $script:DownloadNo++
    $ok = 'got{0}' -f $script:DownloadNo
    $del = 'del /q {0} >nul 2>nul' -f (Q $partial)
    if ($partial) { [void]$lines.Add($del) }
    [void]$lines.Add($cmd)
    [void]$lines.Add("if not errorlevel 1 goto $ok")
    [void]$lines.Add('echo STAGE Updating the downloader and trying again')
    [void]$lines.Add(('{0} -U >nul 2>nul' -f (Q (Join-Path $BinDir 'yt-dlp.exe'))))
    if ($partial) { [void]$lines.Add($del) }
    [void]$lines.Add($again)
    [void]$lines.Add('if errorlevel 1 goto fail')
    [void]$lines.Add(":$ok")
}
$script:DownloadNo = 0
# Downloads one part of a video without re-encoding it, so nothing is lost. The file begins at the keyframe
# before $from, with an edit list that makes it play from $from exactly: read it with -ss BEFORE -i.
# The second try re-encodes instead (--force-keyframes-at-cuts), in case a video can't be cut as it is. Its
# settings have to be spelled out: left alone, FFmpeg squeezes the picture to crf 23 before we even start.
function Add-PartDownload($lines, [string]$url, [string]$fmtArgs, [double]$from, [double]$to, [string]$base) {
    $cookie = ''
    if ($script:S['Cookies']) { $cookie = '--cookies-from-browser ' + [string]$script:S['Cookies'] + ' ' }
    $cmd = '{0} --no-playlist --newline --no-part --no-mtime --ffmpeg-location {1} {2}{3} --download-sections {4} --merge-output-format mp4 --remux-video mp4 -o {5}' -f `
        (Q (Join-Path $BinDir 'yt-dlp.exe')), (Q $BinDir), $cookie, $fmtArgs, (Q ('*{0}-{1}' -f (Fmt-Num $from), (Fmt-Num $to))), (Q (Join-Path $WorkDir ($base + '.%(ext)s')))
    $encode = '--force-keyframes-at-cuts --downloader-args "ffmpeg_o:-c:v libx264 -preset ultrafast -crf 10 -c:a aac -b:a 320k"'
    Add-Download $lines ('{0} {1}' -f $cmd, (Q $url)) (Join-Path $WorkDir ($base + '.*')) ('{0} {1} {2}' -f $cmd, $encode, (Q $url))
    [void]$lines.Add(('if not exist {0} goto fail' -f (Q (Join-Path $WorkDir ($base + '.mp4')))))
}
function Test-HasAudio([string]$path) {
    try { $o = & (Join-Path $BinDir 'ffprobe.exe') -v error -select_streams a -show_entries stream=index -of csv=p=0 $path 2>$null; return [bool]("$o".Trim()) } catch { return $true }
}
function Start-SceneClip($j, [string]$local) {
    if ($local -and -not (Test-Path -LiteralPath $local)) { throw "The video on the PC is gone: $local" }
    $outDir = [string]$script:S['OutDir']
    if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $ff = Q (Join-Path $BinDir 'ffmpeg.exe')
    $qk = [string]$j.quality; if (-not $QualityInfo.Contains($qk)) { $qk = '1080' }
    $qi = $QualityInfo[$qk]
    $scenes = @($j.scenes)
    $ytFmt = Get-SourceArgs $qk $j.formats ([bool]@($scenes | Where-Object { $_.mode -eq 'crop' }).Count)
    $total = 0.0; foreach ($s in $scenes) { $total += [double]$s.end - [double]$s.start }
    $script:Reserved.Clear()
    $outs = @(); $temps = @()
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('@echo off')
    [void]$lines.Add('chcp 65001 >nul')
    [void]$lines.Add(('set "PATH={0};%PATH%"' -f $BinDir))

    # Where each scene comes from. From YouTube, scenes less than 45 s apart share one download.
    $groups = New-Object System.Collections.ArrayList
    $hasAudio = $true; $cap = Get-CapFilter $qk
    if ($local) {
        [void]$groups.Add(@{ from = 0.0; to = [double]::MaxValue; path = $local })
        $hasAudio = Test-HasAudio $local
    } else {
        foreach ($s in @($scenes | Sort-Object { [double]$_.start })) {
            $from = [math]::Max(0.0, [double]$s.start - 2); $to = [double]$s.end + 2
            if ($groups.Count -and $from - $groups[$groups.Count - 1].to -lt 41) {
                $g = $groups[$groups.Count - 1]; $g.to = [math]::Max($g.to, $to)
            } else {
                $n = $groups.Count
                [void]$groups.Add(@{ from = $from; to = $to; path = (Join-Path $WorkDir ('{0}.g{1}.mp4' -f $j.id, $n)) })
            }
        }
        for ($n = 0; $n -lt $groups.Count; $n++) {
            $g = $groups[$n]; $temps += $g.path
            $what = 'Downloading the clip'; if ($groups.Count -gt 1) { $what = 'Downloading part {0} of {1}' -f ($n + 1), $groups.Count }
            [void]$lines.Add("echo STAGE $what")
            Add-PartDownload $lines $j.url $ytFmt $g.from $g.to ('{0}.g{1}' -f $j.id, $n)
            # joining needs sound in every piece: give a silent video a silent track
            $mute = Join-Path $WorkDir ('{0}.g{1}.mute.mp4' -f $j.id, $n)
            [void]$lines.Add(('{0} -v error -select_streams a -show_entries stream=index -of csv=p=0 {1} | findstr "[0-9]" >nul' -f (Q (Join-Path $BinDir 'ffprobe.exe')), (Q $g.path)))
            [void]$lines.Add("if not errorlevel 1 goto sound$n")
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -i {1} -f lavfi -i anullsrc=r=48000:cl=stereo -c:v copy -c:a aac -shortest {2}' -f $ff, (Q $g.path), (Q $mute)))
            [void]$lines.Add('if errorlevel 1 goto fail')
            [void]$lines.Add(('move /y {0} {1} >nul' -f (Q $mute), (Q $g.path)))
            [void]$lines.Add(":sound$n")
        }
    }

    if ($null -ne $j.thumb) {
        $t = [double]$j.thumb; $tm = [string]$j.mode; $tx = 0.5
        foreach ($s in $scenes) { if ($t -ge [double]$s.start -and $t -lt [double]$s.end) { $tm = [string]$s.mode; $tx = [double]$s.x; break } }
        $src = ''; $ss = 0.0
        foreach ($g in $groups) { if ($t -ge $g.from -and $t -lt $g.to - 0.1) { $src = $g.path; $ss = $t - $g.from; break } }
        if (-not $src) {
            # the thumbnail moment is outside the scenes: fetch just those two seconds
            $src = Join-Path $WorkDir ($j.id + '.thumb.mp4'); $temps += $src
            [void]$lines.Add('echo STAGE Grabbing the thumbnail frame')
            Add-PartDownload $lines $j.url $ytFmt $t ($t + 2) ($j.id + '.thumb')
        }
        [void]$lines.Add('echo STAGE Saving the thumbnail')
        foreach ($f in $j.formats) {
            $out = Get-FreePath $outDir ($j.name + ' thumb' + $FormatInfo[$f].Suffix) '.jpg'
            $outs += $out
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -ss {1} -i {2} -filter_complex "[0:v]{3}[v]" -map "[v]" -frames:v 1 -q:v 2 {4}' -f $ff, (Fmt-Num $ss), (Q $src), (Get-SceneChain $f $tm $tx 't' ''), (Q $out)))
            [void]$lines.Add('if errorlevel 1 goto fail')
        }
    }

    foreach ($f in $j.formats) {
        $out = Get-FreePath $outDir ($j.name + $FormatInfo[$f].Suffix) '.mp4'
        $outs += $out
        $in = ''; $fc = ''; $join = ''
        for ($i = 0; $i -lt $scenes.Count; $i++) {
            $s = $scenes[$i]; $a = [double]$s.start; $len = [double]$s.end - $a; $g = $null
            foreach ($c in $groups) { if ($a -ge $c.from -and $a -lt $c.to) { $g = $c; break } }
            $in += '-ss {0} -t {1} -i {2} ' -f (Fmt-Num ($a - $g.from)), (Fmt-Num $len), (Q $g.path)
            $fc += '[{0}:v:0]{1}[v{0}];' -f $i, (Get-SceneChain $f ([string]$s.mode) ([double]$s.x) "s$i" $cap)
            $join += "[v$i]"
            if ($hasAudio) {
                # a 10 ms fade each side, so joins don't click
                $fc += '[{0}:a:0]aresample=48000,afade=t=in:d=0.01,afade=t=out:st={1}:d=0.01[a{0}];' -f $i, (Fmt-Num ([math]::Max(0.0, $len - 0.01)))
                $join += "[a$i]"
            }
        }
        $an = 0; $am = ''; $al = ''; if ($hasAudio) { $an = 1; $al = '[a]'; $am = '-map "[a]" ' }
        $line = '{0} -y -hide_banner -loglevel error -stats {1}-filter_complex "{2}{3}concat=n={4}:v=1:a={5}[v]{6}" -map "[v]" {7}{8} -pix_fmt yuv420p -c:a aac -b:a {9} -movflags +faststart {10}' -f `
            $ff, $in, $fc, $join, $scenes.Count, $an, $al, $am, $qi.Enc, $qi.Audio, (Q $out)
        if ($line.Length -gt 8100) { throw 'Too many scenes for one clip. Remove a few, or make two clips.' }
        [void]$lines.Add(('echo STAGE Saving {0}' -f $FormatInfo[$f].Label))
        [void]$lines.Add($line)
        [void]$lines.Add('if errorlevel 1 goto fail')
    }
    $clean = ''
    if ($temps.Count) { $clean = 'del /q {0} >nul 2>nul' -f (@($temps | ForEach-Object { Q $_ }) -join ' ') }
    Launch-Clip $j $lines $outs $total $clean
}

function Start-Clip($j) {
    $src = [string]$j.file; if (-not $src) { $src = [string]$j.localFile }
    if (@($j.scenes | Where-Object { $_ }).Count) { Start-SceneClip $j $src; return }
    if ($src) { Start-LocalClip $j $src; return }
    $outDir = [string]$script:S['OutDir']
    if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $inv  = [Globalization.CultureInfo]::InvariantCulture
    $raw  = Join-Path $WorkDir ($j.id + '.raw.mp4')
    $tsrc = Join-Path $WorkDir ($j.id + '.thumb.mp4')
    $dur  = $j.end - $j.start
    # Download a little either side, then cut exactly ourselves while encoding.
    $pad  = [Math]::Min(2.0, [double]$j.start)
    $hasThumb = ($null -ne $j.thumb)
    $needClip = -not [bool]$j.thumbOnly
    $thumbInside = $hasThumb -and $needClip -and ($j.thumb -ge $j.start) -and ($j.thumb -lt ($j.end - 0.05))

    $ff = Q (Join-Path $BinDir 'ffmpeg.exe')
    $qk = [string]$j.quality; if (-not $QualityInfo.Contains($qk)) { $qk = '1080' }
    $qi = $QualityInfo[$qk]
    $ytFmt = Get-SourceArgs $qk $j.formats ($j.mode -eq 'crop')
    $cap = Get-CapFilter $qk
    $enc = '{0} -pix_fmt yuv420p -c:a aac -b:a {1} -movflags +faststart' -f $qi.Enc, $qi.Audio

    $script:Reserved.Clear()
    $outs = @()
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('@echo off')
    [void]$lines.Add('chcp 65001 >nul')
    [void]$lines.Add(('set "PATH={0};%PATH%"' -f $BinDir))

    if ($needClip) {
        [void]$lines.Add('echo STAGE Downloading the clip')
        Add-PartDownload $lines $j.url $ytFmt ($j.start - $pad) ($j.end + 2) ($j.id + '.raw')
    }

    if ($hasThumb) {
        $src = $raw; $ss = $j.thumb - $j.start + $pad
        if (-not $thumbInside) {
            # the thumbnail moment is outside the clip: fetch just those two seconds
            $src = $tsrc; $ss = 0
            [void]$lines.Add('echo STAGE Grabbing the thumbnail frame')
            Add-PartDownload $lines $j.url $ytFmt $j.thumb ($j.thumb + 2) ($j.id + '.thumb')
        }
        [void]$lines.Add('echo STAGE Saving the thumbnail')
        foreach ($f in $j.formats) {
            $out = Get-FreePath $outDir ($j.name + ' thumb' + $FormatInfo[$f].Suffix) '.jpg'
            $outs += $out
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -ss {1} -i {2} {3} -frames:v 1 -q:v 2 {4}' -f $ff, $ss.ToString('0.###', $inv), (Q $src), (Get-FrameArgs $f $j.mode), (Q $out)))
            [void]$lines.Add('if errorlevel 1 goto fail')
        }
    }

    if ($needClip) {
        foreach ($f in $j.formats) {
            $fi = $FormatInfo[$f]
            $out = Get-FreePath $outDir ($j.name + $fi.Suffix) '.mp4'
            $outs += $out
            $fa = Get-FrameArgs $f $j.mode
            if ($fa -like '-filter_complex*') { $fa += ' -map 0:a?' }
            elseif (-not $fa -and $cap) { $fa = '-vf "{0}"' -f $cap }   # 16:9: no bigger than the chosen quality
            [void]$lines.Add(('echo STAGE Saving {0}' -f $fi.Label))
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -stats -ss {1} -i {2} -t {3} {4} {5} {6}' -f $ff, $pad.ToString('0.###', $inv), (Q $raw), $dur.ToString('0.###', $inv), $fa, $enc, (Q $out)))
            [void]$lines.Add('if errorlevel 1 goto fail')
        }
    }

    Launch-Clip $j $lines $outs $dur ('del /q {0} {1} >nul 2>nul' -f (Q $raw), (Q $tsrc))
}

function Launch-Clip($j, $lines, $outs, [double]$dur, [string]$cleanup) {
    $ff = Q (Join-Path $BinDir 'ffmpeg.exe')
    if ($j.remoteId -and $outs.Count) {
        # a small preview picture for the web app's list (not fatal if it fails)
        $pv = Join-Path $WorkDir ($j.id + '.preview.jpg')
        $pss = ''; if ($outs[0] -like '*.mp4') { $pss = '-ss 1 ' }
        [void]$lines.Add(('{0} -y -hide_banner -loglevel error {1}-i {2} -frames:v 1 -vf "scale=360:-2" -q:v 6 {3}' -f $ff, $pss, (Q $outs[0]), (Q $pv)))
    }
    if (-not $cleanup) { $cleanup = 'rem' }
    [void]$lines.Add($cleanup)
    [void]$lines.Add('echo CRAVE_OK')
    [void]$lines.Add('exit /b 0')
    [void]$lines.Add(':fail')
    [void]$lines.Add($cleanup)
    [void]$lines.Add('echo CRAVE_FAIL')
    [void]$lines.Add('exit /b 1')

    $cmdPath = Join-Path $WorkDir ($j.id + '.cmd')
    $logFile = Join-Path $WorkDir ($j.id + '.log')
    [IO.File]::WriteAllText($cmdPath, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
    if (Test-Path -LiteralPath $logFile) { Remove-Item -LiteralPath $logFile -Force }

    $j.outputs = $outs
    $j.status = 'running'; $j.stage = 'Starting'; $j.progress = 0; $j.error = ''
    $j['dur'] = $dur
    $j['log'] = $logFile
    $j['proc'] = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /s /c ""{0}" > "{1}" 2>&1"' -f $cmdPath, $logFile) -WindowStyle Hidden -PassThru
    Save-Jobs
}

# ---------------------------------------------------------------- videos already on this PC
# Before downloading, look for the same YouTube video in Settings > folders (Downloads, Videos and
# Desktop by default): by its 11-letter id in the file name (yt-dlp names files "Title [id].mp4"), or
# else by its title, which yt-dlp reads without downloading anything. A match only counts if it is long
# enough for the clip and at least as sharp as the quality asked for (and, for title matches, within 3 s
# of the YouTube length), checked with ffprobe.
# Then FFmpeg cuts straight from that file: no download at all.
$VideoExt = @('.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi')
$script:LocalIndex = $null
$script:LocalIndexAt = [datetime]::MinValue
function Get-LocalVideos {
    if ($script:LocalIndex -and ((Get-Date) - $script:LocalIndexAt).TotalSeconds -lt 60) { return $script:LocalIndex }
    $skip = @(([string]$script:S['OutDir']).TrimEnd('\') + '\', $WorkDir.TrimEnd('\') + '\')
    $seen = @{}
    $list = New-Object System.Collections.ArrayList
    foreach ($dir in @($script:S['LocalDirs'])) {
        $dir = [string]$dir
        if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        try {
            foreach ($f in @(Get-ChildItem -LiteralPath $dir -File -Recurse -Depth 3 -ErrorAction SilentlyContinue)) {
                if ($VideoExt -notcontains $f.Extension.ToLowerInvariant() -or $f.Length -lt 1MB -or $seen.ContainsKey($f.FullName)) { continue }
                $mine = $false
                foreach ($k in $skip) { if ($f.FullName.StartsWith($k, [StringComparison]::OrdinalIgnoreCase)) { $mine = $true } }
                if ($mine) { continue }
                $seen[$f.FullName] = $true
                [void]$list.Add($f)
            }
        } catch { Write-Log "scan ${dir}: $_" }
    }
    $script:LocalIndex = $list; $script:LocalIndexAt = Get-Date
    return $list
}
function Norm-Title([string]$t) { return [regex]::Replace(([string]$t).ToLowerInvariant(), '[^\p{L}\p{Nd}]', '') }
function Find-LocalById([string]$vid) {
    if (-not $vid) { return @() }
    $re = '(^|[^A-Za-z0-9_-])' + [regex]::Escape($vid) + '($|[^A-Za-z0-9_-])'
    return @(Get-LocalVideos | Where-Object { $_.BaseName -cmatch $re })
}
function Find-LocalByTitle([string]$title) {
    $nt = Norm-Title $title
    if ($nt.Length -lt 8) { return @() }
    $hits = @()
    foreach ($f in (Get-LocalVideos)) {
        $base = [regex]::Replace($f.BaseName, '\s*[\[(][A-Za-z0-9_-]{11}[\])]\s*$', '')
        $nf = Norm-Title $base
        if ($nf.Length -lt 8) { continue }
        # same title, title plus extras ("... (1080p)"), or a long title the downloader cut short
        if ($nf -eq $nt -or $nf.Contains($nt) -or ($nf.Length -ge 20 -and $nt.StartsWith($nf))) { $hits += $f }
    }
    return $hits
}
function Get-MediaDuration([string]$path) {
    $fp = Join-Path $BinDir 'ffprobe.exe'
    if (-not (Test-Path -LiteralPath $fp)) { return $null }
    try {
        $out = & $fp -v error -show_entries format=duration -of default=nw=1:nk=1 $path 2>$null | Select-Object -First 1
        return [double]::Parse(([string]$out).Trim(), [Globalization.CultureInfo]::InvariantCulture)
    } catch { return $null }
}
function Test-LocalFits($j, [string]$path, $ytDur) {
    $d = Get-MediaDuration $path
    if ($null -eq $d) { return ($null -eq $ytDur) }   # can't measure it: trust an id match only
    $need = [double]$j.end
    if ($j.thumbOnly) { $need = [double]$j.thumb + 0.1 }
    elseif ($null -ne $j.thumb -and [double]$j.thumb -gt $need) { $need = [double]$j.thumb + 0.1 }
    if ($d + 0.5 -lt $need) { return $false }
    if ($null -ne $ytDur -and [math]::Abs($d - [double]$ytDur) -gt 3) { return $false }
    return (Test-LocalSharp $path ([string]$j.quality))
}
# A copy smaller than the quality asked for ('best' asks for at least 1080p) is skipped: YouTube may have better.
function Test-LocalSharp([string]$path, [string]$qk) {
    $n = 1080; if ($qk -match '^\d+$') { $n = [int]$qk }
    try {
        $o = & (Join-Path $BinDir 'ffprobe.exe') -v error -select_streams v:0 -show_entries stream=width,height -of csv=p=0:s=x $path 2>$null | Select-Object -First 1
        if ([string]$o -notmatch '^(\d+)x(\d+)') { return $true }
        $short = [math]::Min([int]$Matches[1], [int]$Matches[2]); $long = [math]::Max([int]$Matches[1], [int]$Matches[2])
    } catch { return $true }
    # wide films are short on height, so either side reaching the size is enough
    if ($short -ge $n * 0.95 -or $long -ge $n * 16 / 9 * 0.95) { return $true }
    Write-Log ('skipped the copy on this PC, only {0}x{1}: {2}' -f $long, $short, $path)
    return $false
}
function Use-Local($j, [string]$path) {
    $j['localFile'] = $path
    Write-Log ('job {0}: using the copy on this PC: {1}' -f $j.id, $path)
}
function Begin-Job($j) {
    if ($j.file -or $j.localFile -or -not $script:S['UseLocal'] -or -not $j.url) { Start-Clip $j; return }
    foreach ($f in (Find-LocalById $j.videoId)) { if (Test-LocalFits $j $f.FullName $null) { Use-Local $j $f.FullName; Start-Clip $j; return } }
    if ($j.lookedUp -or -not (Get-LocalVideos).Count) { Start-Clip $j; return }
    # no id match: ask YouTube for the title and length (no download) and match on those
    $out = Join-Path $WorkDir ($j.id + '.title.txt')
    Remove-Item -LiteralPath $out -Force -ErrorAction SilentlyContinue
    if (($env:PATH -split ';') -notcontains $BinDir) { $env:PATH = $BinDir + ';' + $env:PATH }   # yt-dlp needs deno.exe
    $ya = '--skip-download --no-playlist --no-warnings --ignore-config '
    if ($script:S['Cookies']) { $ya += '--cookies-from-browser ' + [string]$script:S['Cookies'] + ' ' }
    $ya += '--print-to-file "%(duration)s|%(title)s" "{0}" "{1}"' -f $out, $j.url
    $j['lookupProc'] = Start-Process -FilePath (Join-Path $BinDir 'yt-dlp.exe') -ArgumentList $ya -WindowStyle Hidden -PassThru
    $j['lookupFile'] = $out
    $j['lookupAt'] = Get-Date
    $j.status = 'running'; $j.stage = 'Looking for it on your PC'; $j.progress = 0; $j.error = ''
    Send-RemoteStatus $j $true
}
function Update-Lookup($j) {
    $p = $j.lookupProc
    if ($j.cancelRequested) {
        try { if (-not $p.HasExited) { $p.Kill() } } catch {}
        $j.lookupProc = $null
        $j.status = 'error'; $j.stage = 'Cancelled'; $j.error = 'Cancelled in the web app'
        Save-Jobs; return
    }
    Send-RemoteStatus $j $false
    if (-not $p.HasExited -and ((Get-Date) - $j.lookupAt).TotalSeconds -lt 45) { return }
    try { if (-not $p.HasExited) { $p.Kill() } } catch {}
    $j.lookupProc = $null; $j['lookedUp'] = $true
    $title = ''; $ytDur = $null
    try {
        if (Test-Path -LiteralPath $j.lookupFile) {
            $line = @([IO.File]::ReadAllLines($j.lookupFile, [Text.Encoding]::UTF8) | Where-Object { $_.Trim() })[0]
            $bar = $line.IndexOf('|')
            if ($bar -gt 0) {
                $title = $line.Substring($bar + 1).Trim()
                $n = 0.0
                if ([double]::TryParse($line.Substring(0, $bar), [Globalization.NumberStyles]::Float, [Globalization.CultureInfo]::InvariantCulture, [ref]$n)) { $ytDur = $n }
            }
            Remove-Item -LiteralPath $j.lookupFile -Force -ErrorAction SilentlyContinue
        }
    } catch { Write-Log "lookup: $_" }
    try {
        if ($title) { foreach ($f in (Find-LocalByTitle $title)) { if (Test-LocalFits $j $f.FullName $ytDur) { Use-Local $j $f.FullName; break } } }
        Start-Clip $j
    } catch { $j.status = 'error'; $j.error = "Couldn't start: $_"; Write-Log "start: $_"; Finish-DriveJob $j $false; Send-RemoteStatus $j $true; Save-Jobs }
}
function Start-LocalClip($j, [string]$src) {
    if (-not (Test-Path -LiteralPath $src)) { throw "The video on the PC is gone: $src" }
    $outDir = [string]$script:S['OutDir']
    if (-not (Test-Path -LiteralPath $outDir)) { New-Item -ItemType Directory -Force -Path $outDir | Out-Null }
    $inv = [Globalization.CultureInfo]::InvariantCulture
    $ff  = Q (Join-Path $BinDir 'ffmpeg.exe')
    $dur = $j.end - $j.start
    $qk = [string]$j.quality; if (-not $QualityInfo.Contains($qk)) { $qk = '1080' }
    $qi = $QualityInfo[$qk]
    $cap = Get-CapFilter $qk
    $enc = '{0} -pix_fmt yuv420p -c:a aac -b:a {1} -movflags +faststart -sn -dn' -f $qi.Enc, $qi.Audio
    $script:Reserved.Clear()
    $outs = @()
    $lines = New-Object System.Collections.ArrayList
    [void]$lines.Add('@echo off')
    [void]$lines.Add('chcp 65001 >nul')
    if ($null -ne $j.thumb) {
        [void]$lines.Add('echo STAGE Saving the thumbnail from your PC copy')
        foreach ($f in $j.formats) {
            $out = Get-FreePath $outDir ($j.name + ' thumb' + $FormatInfo[$f].Suffix) '.jpg'
            $outs += $out
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -ss {1} -i {2} {3} -frames:v 1 -q:v 2 {4}' -f $ff, ([double]$j.thumb).ToString('0.###', $inv), (Q $src), (Get-FrameArgs $f $j.mode), (Q $out)))
            [void]$lines.Add('if errorlevel 1 goto fail')
        }
    }
    if (-not $j.thumbOnly) {
        foreach ($f in $j.formats) {
            $fi = $FormatInfo[$f]
            $out = Get-FreePath $outDir ($j.name + $fi.Suffix) '.mp4'
            $outs += $out
            $fa = Get-FrameArgs $f $j.mode
            if ($fa -like '-filter_complex*') { $fa += ' -map 0:a:0?' }
            elseif (-not $fa -and $cap) { $fa = '-vf "{0}"' -f $cap }   # 16:9: no bigger than the chosen quality
            [void]$lines.Add(('echo STAGE Saving {0} from your PC copy' -f $fi.Label))
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -stats -ss {1} -i {2} -t {3} {4} {5} {6}' -f $ff, ([double]$j.start).ToString('0.###', $inv), (Q $src), $dur.ToString('0.###', $inv), $fa, $enc, (Q $out)))
            [void]$lines.Add('if errorlevel 1 goto fail')
        }
    }
    Launch-Clip $j $lines $outs $dur ''
}

function Read-Tail([string]$path) {
    try {
        $fs = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite')
        try {
            if ($fs.Length -gt 12000) { [void]$fs.Seek(-12000, 'End') }
            $sr = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)
            return $sr.ReadToEnd()
        } finally { $fs.Dispose() }
    } catch { return '' }
}

function Update-Running($j) {
    if ($j.cancelRequested) {
        Stop-Clip $j
        $j.status = 'error'; $j.stage = 'Cancelled'; $j.error = 'Cancelled in the web app'
        Save-Jobs
        return
    }
    $txt = Read-Tail $j.log
    if ($txt) {
        $st = [regex]::Matches($txt, '(?m)^STAGE (.+?)\s*$')
        if ($st.Count) { $j.stage = $st[$st.Count - 1].Groups[1].Value }
        $tail = $txt
        $at = $txt.LastIndexOf('STAGE ')
        if ($at -ge 0) { $tail = $txt.Substring($at) }
        $pct = $null
        $tm = [regex]::Matches($tail, 'time=(\d+):(\d+):(\d+(?:\.\d+)?)')
        if ($tm.Count -and $j.dur -gt 0) {
            $g = $tm[$tm.Count - 1].Groups
            $secs = [int]$g[1].Value * 3600 + [int]$g[2].Value * 60 + [double]::Parse($g[3].Value, [Globalization.CultureInfo]::InvariantCulture)
            $pct = [math]::Min(99, [math]::Round(100 * $secs / $j.dur))
        } else {
            $dm = [regex]::Matches($tail, '\[download\]\s+([\d.]+)%')
            if ($dm.Count) { $pct = [math]::Min(99, [math]::Round([double]::Parse($dm[$dm.Count - 1].Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture))) }
        }
        if ($null -ne $pct) { $j.progress = $pct }
    }
    Send-RemoteStatus $j $false
    if ($j.proc -and $j.proc.HasExited) {
        $all = Read-Tail $j.log
        $okOutputs = @($j.outputs | Where-Object { Test-Path -LiteralPath $_ })
        if ($all -match 'CRAVE_OK' -and $okOutputs.Count -eq @($j.outputs).Count) {
            $j.status = 'done'; $j.stage = 'Done'; $j.progress = 100
            $script:tray.ShowBalloonTip(4000, $App, ('Clip ready: {0}' -f $j.name), [System.Windows.Forms.ToolTipIcon]::Info)
            $script:LastDoneFile = $j.outputs[0]
            Finish-DriveJob $j $true
            Finish-RemoteJob $j
        } else {
            $err = ''
            $em = [regex]::Matches($all, '(?m)^.*ERROR.*$')
            if ($em.Count) { $err = $em[$em.Count - 1].Value.Trim() }
            if (-not $err) {
                $ls = @($all -split "`r?`n" | Where-Object { $_.Trim() -and $_ -notmatch '^(STAGE|CRAVE_)' })
                if ($ls.Count) { $err = $ls[$ls.Count - 1].Trim() }
            }
            if ($err -match 'Sign in to confirm|not a bot') { $err += '  (Fix: Settings > Use browser sign-in > Edge, then Retry.)' }
            if (-not $err) { $err = 'Something went wrong. See the log in %APPDATA%\CraveClipper.' }
            $j.status = 'error'; $j.stage = 'Failed'; $j.error = $err
            Write-Log ('job {0} failed: {1}' -f $j.id, $err)
            $script:tray.ShowBalloonTip(4000, $App, ('Clip failed: {0}' -f $j.name), [System.Windows.Forms.ToolTipIcon]::Warning)
            Finish-DriveJob $j $false
            Send-RemoteStatus $j $true
        }
        $j.proc = $null
        Save-Jobs
    }
}

function Update-Jobs {
    $running = $null
    foreach ($j in $script:Jobs) { if ($j.status -eq 'running') { $running = $j; break } }
    if ($running) {
        if ($running.lookupProc) { Update-Lookup $running }
        elseif ($running.proc) { Update-Running $running } else { $running.status = 'queued' }
        return
    }
    if (-not $script:Ready) { return }
    foreach ($j in $script:Jobs) {
        if ($j.status -eq 'queued') {
            try { Begin-Job $j } catch { $j.status = 'error'; $j.error = "Couldn't start: $_"; Write-Log "start: $_"; Finish-DriveJob $j $false; Send-RemoteStatus $j $true; Save-Jobs }
            return
        }
    }
}

function Stop-Clip($j) {
    if ($j.proc -and -not $j.proc.HasExited) {
        try { Start-Process -FilePath 'taskkill.exe' -ArgumentList ('/PID {0} /T /F' -f $j.proc.Id) -WindowStyle Hidden -Wait } catch {}
    }
    $j.proc = $null
}

# ---------------------------------------------------------------- Google Drive queue
# Drop a .json (or .txt) job in My Drive\Crave Clipper\Queue:
#   {"url":"https://youtu.be/...","start":"17:20","end":"18:45","name":"Denise Richards plane search","formats":["16x9","4x5"],"mode":"fit"}
# Finished clips go to Crave Clipper\Clips (and the usual clips folder); the job file moves to Done or Failed.
function Get-QueueDirs {
    $root = [string]$script:S['QueueDir']
    if (-not $root) { return $null }
    $parent = Split-Path -Parent $root
    if (-not (Test-Path -LiteralPath $parent)) { return $null }
    $dirs = @{ Root = $root; Queue = (Join-Path $root 'Queue'); Clips = (Join-Path $root 'Clips'); Done = (Join-Path $root 'Done'); Failed = (Join-Path $root 'Failed'); Working = (Join-Path $root 'Working') }
    foreach ($k in 'Root', 'Queue', 'Clips', 'Done', 'Failed', 'Working') { if (-not (Test-Path -LiteralPath $dirs[$k])) { New-Item -ItemType Directory -Force -Path $dirs[$k] | Out-Null } }
    return $dirs
}
function Move-Safe([string]$src, [string]$destDir) {
    $name = [IO.Path]::GetFileNameWithoutExtension($src); $ext = [IO.Path]::GetExtension($src)
    $dest = Join-Path $destDir ($name + $ext); $i = 2
    while (Test-Path -LiteralPath $dest) { $dest = Join-Path $destDir ('{0} ({1}){2}' -f $name, $i, $ext); $i++ }
    Move-Item -LiteralPath $src -Destination $dest -Force
    return $dest
}
function Poll-Queue {
    try {
        $q = Get-QueueDirs
        if (-not $q) { return }
        $files = @(Get-ChildItem -LiteralPath $q.Queue -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -in '.json', '.txt' -and $_.LastWriteTime -lt (Get-Date).AddSeconds(-3) })
        foreach ($f in $files) {
            $data = $null; $err = ''
            try { $data = [IO.File]::ReadAllText($f.FullName).Trim([char]0xFEFF, ' ', "`r", "`n", "`t") | ConvertFrom-Json } catch { $err = "This file isn't valid JSON: $_" }
            if ($data) {
                $working = Move-Safe $f.FullName $q.Working
                $r = New-ClipJob $data 'drive' $working
                if ($r.error) { $err = $r.error; $dest = Move-Safe $working $q.Failed; [IO.File]::WriteAllText(($dest + '.error.txt'), $err) }
                else { $script:tray.ShowBalloonTip(2500, $App, ('New clip from Drive: {0}' -f $r.name), [System.Windows.Forms.ToolTipIcon]::Info) }
            } else {
                $dest = Move-Safe $f.FullName $q.Failed
                [IO.File]::WriteAllText(($dest + '.error.txt'), $err)
            }
        }
    } catch { Write-Log "queue: $_" }
}
function Finish-DriveJob($j, [bool]$ok) {
    if ($j.source -ne 'drive' -or -not $j.driveFile) { return }
    try {
        $q = Get-QueueDirs
        if (-not $q) { return }
        if ($ok) {
            foreach ($o in $j.outputs) { if (Test-Path -LiteralPath $o) { Copy-Item -LiteralPath $o -Destination (Join-Path $q.Clips ([IO.Path]::GetFileName($o))) -Force } }
            if (Test-Path -LiteralPath $j.driveFile) { [void](Move-Safe $j.driveFile $q.Done) }
        } else {
            if (Test-Path -LiteralPath $j.driveFile) {
                $dest = Move-Safe $j.driveFile $q.Failed
                [IO.File]::WriteAllText(($dest + '.error.txt'), [string]$j.error)
            }
        }
        $j.driveFile = ''
    } catch { Write-Log "drive finish: $_" }
}

# ---------------------------------------------------------------- web app worker
# Server = the Upstash Redis REST URL, WorkerKey = its token (set by "Connect this PC" in the web app).
# Every call is one Redis command. Keys are shared with docs/app.js:
#   cc:job:<id> job JSON (8 days)  cc:jobs list of ids  cc:queue ids waiting for this PC  cc:worker heartbeat
#   cc:actions  requests from the web app ("send" a file for download, "drive" = copy to Google Drive)
#               ("board" and "part" = pictures for the timeline editor, see Start-Prep)
#   cc:send:<req> progress of a request   cc:file:<req>:<n> base64 chunks of a file being sent (30 min)
$LuaNext  = "redis.call('SET','cc:worker',ARGV[1],'EX',3600) local a=redis.call('LPOP','cc:actions') or '' local id=redis.call('LPOP','cc:queue') local j='' if id then j=redis.call('GET','cc:job:'..id) or '' end return {j,a}"
$LuaPatch = "local k='cc:job:'..ARGV[1] local s=redis.call('GET',k) if not s then return 'gone' end local j=cjson.decode(s) if j.status=='cancelled' then return 'cancel' end local p=cjson.decode(ARGV[2]) for a,b in pairs(p) do j[a]=b end local t=redis.call('TIME') j.updated=tonumber(t[1])*1000 redis.call('SET',k,cjson.encode(j),'EX',691200) return 'ok'"
try { $old = Join-Path $BinDir 'upload.ts'; if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force } } catch {}

$script:Http = New-Object System.Net.Http.HttpClient
$script:Http.Timeout = [TimeSpan]::FromSeconds(30)
$script:PollTask = $null
$script:NextPoll = Get-Date
$script:LastRemoteJob = [datetime]::MinValue
$script:RemoteState = 'Not connected'

function Test-Remote { return [bool]($script:S['Server'] -and $script:S['WorkerKey'] -and ([string]$script:S['Server']) -match '\.upstash\.io$') }
function Send-Remote([string[]]$cmd) {
    $req = New-Object System.Net.Http.HttpRequestMessage([System.Net.Http.HttpMethod]::Post, ([string]$script:S['Server']).TrimEnd('/'))
    [void]$req.Headers.TryAddWithoutValidation('Authorization', 'Bearer ' + [string]$script:S['WorkerKey'])
    $json = ConvertTo-Json -InputObject @($cmd) -Compress
    $req.Content = New-Object System.Net.Http.StringContent($json, [Text.Encoding]::UTF8, 'application/json')
    return $script:Http.SendAsync($req)
}
function Poll-Remote {
    if (-not (Test-Remote)) {
        if ($script:S['Server']) { $script:RemoteState = 'Old link: reconnect from the web app Settings' } else { $script:RemoteState = 'Not connected' }
        return
    }
    if ($script:PollTask) {
        if (-not $script:PollTask.IsCompleted) { return }
        try {
            $resp = $script:PollTask.Result
            $code = [int]$resp.StatusCode
            $txt = $resp.Content.ReadAsStringAsync().Result
            if ($code -eq 200) {
                $script:RemoteState = 'Connected'
                $d = $txt | ConvertFrom-Json
                $res = @($d.result)
                if ($res.Count -gt 1 -and [string]$res[1]) { try { Start-Action (([string]$res[1]) | ConvertFrom-Json) } catch { Write-Log "action: $_" } }
                if ($res.Count -gt 0 -and [string]$res[0]) {
                    $job = ([string]$res[0]) | ConvertFrom-Json
                    $script:LastRemoteJob = Get-Date
                    $r = New-ClipJob $job 'web' '' ([string]$job.id)
                    if ($r.error) {
                        $tmp = @{ remoteId = [string]$job.id; status = 'error'; stage = 'Failed'; progress = 0; error = $r.error }
                        Send-RemoteStatus $tmp $true
                    } else {
                        $script:tray.ShowBalloonTip(2500, $App, ('New clip from the web app: {0}' -f $r.name), [System.Windows.Forms.ToolTipIcon]::Info)
                        Send-RemoteStatus $r $true
                    }
                }
            } elseif ($code -eq 401) { $script:RemoteState = 'Token refused: reconnect from the web app Settings' }
            else { $script:RemoteState = "Database error ($code)"; Write-Log "poll ${code}: $txt" }
        } catch {
            $script:RemoteState = 'Offline'
        }
        $script:PollTask = $null
        $gap = 15
        if (((Get-Date) - $script:LastRemoteJob).TotalMinutes -lt 10) { $gap = 5 }
        if (((Get-Date) - $script:LastPrep).TotalMinutes -lt 3) { $gap = 2 }   # someone is using the timeline
        $script:NextPoll = (Get-Date).AddSeconds($gap)
        return
    }
    if ((Get-Date) -lt $script:NextPoll) { return }
    $busy = $false
    foreach ($j in $script:Jobs) { if ($j.status -eq 'running') { $busy = $true } }
    $now = [long]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
    $info = ConvertTo-Json -InputObject ([ordered]@{ lastSeen = $now; version = $Version; ready = [bool]$script:Ready; busy = $busy }) -Compress
    try { $script:PollTask = Send-Remote @('EVAL', $LuaNext, '0', $info) } catch { Write-Log "poll: $_"; $script:NextPoll = (Get-Date).AddSeconds(30) }
}
function Send-Patch([string]$id, $patch) {
    $json = ConvertTo-Json -InputObject $patch -Depth 5 -Compress
    return Send-Remote @('EVAL', $LuaPatch, '0', $id, $json)
}
function Send-RemoteStatus($j, [bool]$force) {
    if (-not $j.remoteId -or -not (Test-Remote)) { return }
    if ($j.statusTask -and $j.statusTask.IsCompleted) {
        try { $t = $j.statusTask.Result.Content.ReadAsStringAsync().Result; if ($t -match '"result"\s*:\s*"(cancel|gone)"') { $j['cancelRequested'] = $true } } catch {}
        $j['statusTask'] = $null
    }
    if (-not $force) {
        if ($j.statusTask) { return }
        if ($j.lastSent -and ((Get-Date) - $j.lastSent).TotalSeconds -lt 3) { return }
    }
    $st = [string]$j.status
    if ($st -eq 'done') { return }   # Finish-RemoteJob reports success, with the file list
    $j['lastSent'] = Get-Date
    try { $j['statusTask'] = Send-Patch $j.remoteId ([ordered]@{ status = $st; stage = [string]$j.stage; progress = [int]$j.progress; error = [string]$j.error }) } catch { Write-Log "status: $_" }
}
function Finish-RemoteJob($j) {
    if (-not $j.remoteId -or -not (Test-Remote)) { return }
    # Nothing goes to Drive on its own: the web app asks Download or Save to Drive (see Start-Action)
    $drive = $false; $folder = [string]$script:S['OutDir']
    $canDrive = $false; try { $canDrive = [bool](Get-QueueDirs) } catch {}
    $outs = @()
    foreach ($o in $j.outputs) { if (Test-Path -LiteralPath $o) { $outs += [ordered]@{ name = [IO.Path]::GetFileName($o); size = [long](Get-Item -LiteralPath $o).Length } } }
    $preview = ''
    $pv = Join-Path $WorkDir ($j.id + '.preview.jpg')
    try {
        if (Test-Path -LiteralPath $pv) {
            $bytes = [IO.File]::ReadAllBytes($pv)
            if ($bytes.Length -lt 200000) { $preview = 'data:image/jpeg;base64,' + [Convert]::ToBase64String($bytes) }
            Remove-Item -LiteralPath $pv -Force
        }
    } catch {}
    try { [void](Send-Patch $j.remoteId ([ordered]@{ status = 'done'; stage = 'Done'; progress = 100; error = ''; outputs = @($outs); preview = $preview; fromPc = [IO.Path]::GetFileName([string]$(if ($j.file) { $j.file } else { $j.localFile })); drive = $drive; folder = $folder; canDrive = $canDrive })) } catch { Write-Log "done: $_" }
}

# ---------------------------------------------------------------- Download / Save to Drive (asked by the web app)
$script:Sends = New-Object System.Collections.ArrayList
$ChunkBytes = 1MB   # small requests so slow upload lines stay under the 30 s timeout
function Find-JobFiles([string]$remoteId) {
    foreach ($j in $script:Jobs) { if ([string]$j.remoteId -eq $remoteId) { return @($j.outputs | Where-Object { $_ -and (Test-Path -LiteralPath $_) }) } }
    return @()
}
function Set-SendState([string]$req, $obj) {
    $json = ConvertTo-Json -InputObject $obj -Depth 6 -Compress
    try { return Send-Remote @('SET', ('cc:send:' + $req), $json, 'EX', '1800') } catch { Write-Log "send state: $_" }
}
function Start-Action($a) {
    $req = [string]$a.req; $id = [string]$a.id
    if (-not $req -or -not $id) { return }
    if (@('board', 'part', 'find', 'marks') -contains [string]$a.action) { Start-Prep $a; return }
    $files = Find-JobFiles $id
    if (-not $files.Count) {
        # the PC may have restarted: fall back to the clip folder, by file name
        $names = @($a.names)
        $files = @($names | ForEach-Object { Join-Path ([string]$script:S['OutDir']) ([IO.Path]::GetFileName([string]$_)) } | Where-Object { Test-Path -LiteralPath $_ })
    }
    if (-not $files.Count) { [void](Set-SendState $req ([ordered]@{ status = 'error'; error = "This clip isn't on the PC any more." })); return }
    if ([string]$a.action -eq 'drive') {
        try {
            $q = Get-QueueDirs
            if (-not $q) { throw "Google Drive for desktop wasn't found on the PC." }
            foreach ($f in $files) { Copy-Item -LiteralPath $f -Destination (Join-Path $q.Clips ([IO.Path]::GetFileName($f))) -Force }
            [void](Send-Patch $id ([ordered]@{ drive = $true }))
            [void](Set-SendState $req ([ordered]@{ status = 'done' }))
            $script:tray.ShowBalloonTip(2500, $App, 'Saved to Google Drive > Crave Clipper > Clips.', [System.Windows.Forms.ToolTipIcon]::Info)
        } catch { [void](Set-SendState $req ([ordered]@{ status = 'error'; error = [string]$_.Exception.Message })) }
        return
    }
    if ([string]$a.action -eq 'send') {
        $want = [string]$a.file
        $f = $files | Where-Object { [IO.Path]::GetFileName($_) -eq $want } | Select-Object -First 1
        if (-not $f) { [void](Set-SendState $req ([ordered]@{ status = 'error'; error = "That file isn't on the PC any more." })); return }
        $len = (Get-Item -LiteralPath $f).Length
        if ($len -gt 100MB) { [void](Set-SendState $req ([ordered]@{ status = 'error'; error = 'Too big to send (over 100 MB). Use Save to Drive.' })); return }
        Add-Send $req $f $null
    }
}
function Add-Send([string]$req, [string]$path, $meta) {
    # $meta: a timeline part (its times, frame rate and shot changes); that file is deleted once sent
    $len = [long](Get-Item -LiteralPath $path).Length; $name = [IO.Path]::GetFileName($path)
    if ($len -gt 100MB) { if ($meta) { Remove-Item -LiteralPath $path -Force }; throw 'That part is too big to send. Try a shorter one.' }
    $n = [int][Math]::Ceiling($len / [double]$ChunkBytes); if ($n -lt 1) { $n = 1 }
    [void]$script:Sends.Add(@{ req = $req; path = $path; name = $name; size = $len; chunks = $n; next = 0; task = $null; stream = $null; meta = $meta })
    [void](Set-SendState $req ([ordered]@{ status = 'sending'; done = 0; chunks = $n; size = $len; name = $name }))
}
function Close-Send($s) {
    if ($s.stream) { try { $s.stream.Dispose() } catch {} }
    if ($s.meta) { Remove-Item -LiteralPath $s.path -Force -ErrorAction SilentlyContinue }
}
function Pump-Sends {
    # one chunk at a time, from the timer, so the tray stays responsive
    if (-not $script:Sends.Count) { return }
    $s = $script:Sends[0]
    try {
        if ($s.task) {
            if (-not $s.task.IsCompleted) { return }
            $ok = $false; try { $ok = [int]$s.task.Result.StatusCode -eq 200 } catch {}
            $s.task = $null
            if (-not $ok) { throw 'The upload to the database failed.' }
            $s.next++
            if ($s.next -ge $s.chunks) {
                $st = [ordered]@{ status = 'ready'; done = $s.chunks; chunks = $s.chunks; size = $s.size; name = $s.name }
                if ($s.meta) { foreach ($k in $s.meta.Keys) { $st[$k] = $s.meta[$k] } }
                [void](Set-SendState $s.req $st)
                Close-Send $s
                $script:Sends.RemoveAt(0); return
            }
            if ($s.next % 3 -eq 0) { [void](Set-SendState $s.req ([ordered]@{ status = 'sending'; done = $s.next; chunks = $s.chunks; size = $s.size; name = $s.name })) }
        }
        if (-not $s.stream) { $s.stream = [IO.File]::Open($s.path, 'Open', 'Read', 'ReadWrite') }
        $buf = New-Object byte[] ([Math]::Min([long]$ChunkBytes, $s.size - [long]$s.next * $ChunkBytes))
        $read = 0; while ($read -lt $buf.Length) { $r = $s.stream.Read($buf, $read, $buf.Length - $read); if ($r -le 0) { break }; $read += $r }
        $s.task = Send-Remote @('SET', ('cc:file:{0}:{1}' -f $s.req, $s.next), [Convert]::ToBase64String($buf, 0, $read), 'EX', '1800')
    } catch {
        Write-Log "send: $_"
        Close-Send $s
        [void](Set-SendState $s.req ([ordered]@{ status = 'error'; error = [string]$_ }))
        $script:Sends.RemoveAt(0)
    }
}

# ---------------------------------------------------------------- timeline previews (asked by the web app)
# The editor needs pictures it can't get from the YouTube player, so it asks this PC for them:
#   {req, action:'board', url|file}             a strip of small frames for the whole video, plus its length
#   {req, action:'part', url|file, start, end}  a small 360p copy of one part, to scrub frame by frame
# Answers go to cc:send:<req>. A board is just JSON. A part is sent in pieces like a download, together
# with its frame rate and the times where the picture cuts to a new shot.
# For a video picked with "Choose a video on this PC" the page plays the file itself, and only asks for:
#   {req, action:'find', name, size}           where that file is (browsers don't say), and its frame rate
#   {req, action:'marks', file, start, end}     the shot changes in one part, plus its sound as a small m4a
$script:Preps = New-Object System.Collections.ArrayList
$script:LastPrep = [datetime]::MinValue
$MaxPart = 600
function Find-Exact([string[]]$paths, [long]$size) {
    foreach ($f in $paths) {
        try { $i = Get-Item -LiteralPath $f -Force -ErrorAction Stop; if (-not $i.PSIsContainer -and $i.Length -eq $size) { return $i.FullName } } catch {}
    }
    return ''
}
function Send-Found($p, [string]$path) {
    [void](Set-SendState $p.req ([ordered]@{ status = 'done'; path = $path; fps = (Get-Fps $path) }))
}
# The folders to look through when the picked file isn't in the usual ones: your user folder, then other drives.
function Get-SearchRoots {
    $roots = @($env:USERPROFILE) + @($script:S['LocalDirs']) + @([string]$script:S['OutDir'])
    foreach ($d in [IO.DriveInfo]::GetDrives()) {
        try { if ($d.IsReady -and ($d.DriveType -eq 'Fixed' -or $d.DriveType -eq 'Removable') -and -not $env:USERPROFILE.StartsWith($d.Name, [StringComparison]::OrdinalIgnoreCase)) { $roots += $d.Name } } catch {}
    }
    return @($roots | Where-Object { $_ } | ForEach-Object { ([string]$_).TrimEnd('\') } | Select-Object -Unique)
}
function Start-Prep($a) {
    $script:LastPrep = Get-Date
    $p = @{ req = [string]$a.req; kind = [string]$a.action; id = 'tl-' + [guid]::NewGuid().ToString('N').Substring(0, 10); url = ''; start = 0.0; end = 0.0; dur = 0.0; proc = $null; at = (Get-Date); lastState = [datetime]::MinValue; name = '' }
    try {
        if (-not $script:Ready) { throw 'Your PC is still getting its clipping tools. Try again in a few minutes.' }
        if ($p.kind -eq 'find') {
            # the name goes into a .cmd file, so only a plain file name is accepted
            $want = [string]$a.name; $p['size'] = [long]$a.size
            if (-not $want -or $want -match '[\\/:*?"<>|\x00-\x1f]') { throw "That file name can't be used." }
            $near = @(Get-LocalVideos | Where-Object { $_.Name -eq $want } | ForEach-Object { $_.FullName })
            foreach ($dir in @(@($script:S['LocalDirs']) + @([string]$script:S['OutDir']))) { if ($dir) { $near += Join-Path ([string]$dir) $want } }
            $hit = Find-Exact $near $p.size
            if ($hit) { Send-Found $p $hit; return }
            $p['found'] = Join-Path $WorkDir ($p.id + '.found.txt')
        }
        $file = ([string]$a.file).Trim(); $p.url = ([string]$a.url).Trim()
        if ($file) {
            if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "That video isn't on the PC: $file" }
        } elseif ($p.kind -eq 'marks') { throw 'Pick a video first.'
        } elseif ($p.kind -ne 'find' -and $p.url -notmatch '^https?://[^\s"]+$') { throw 'Paste a full video link first.' }
        $ff = Q (Join-Path $BinDir 'ffmpeg.exe')
        $lines = New-Object System.Collections.ArrayList
        [void]$lines.Add('@echo off')
        [void]$lines.Add('chcp 65001 >nul')
        [void]$lines.Add(('set "PATH={0};%PATH%"' -f $BinDir))
        $stage = 'Reading the video'
        if ($p.kind -eq 'find') {
            $stage = 'Looking for the file'
            foreach ($root in (Get-SearchRoots)) { [void]$lines.Add(('dir /s /b /a-d {0} >> {1} 2>nul' -f (Q ($root + '\' + $want)), (Q $p.found))) }
        } elseif ($p.kind -eq 'board' -and $file) {
            $d = Get-MediaDuration $file
            if (-not $d) { throw "Couldn't read that video file." }
            $p.dur = $d; $p.name = [IO.Path]::GetFileNameWithoutExtension($file)
            for ($i = 0; $i -lt 40; $i++) {
                [void]$lines.Add(('{0} -y -hide_banner -loglevel error -ss {1} -i {2} -frames:v 1 -vf "scale=160:90:force_original_aspect_ratio=decrease,pad=160:90:-1:-1,setsar=1" -q:v 5 {3}' -f $ff, (Fmt-Num ($d * $i / 40)), (Q $file), (Q (Join-Path $WorkDir ('{0}.f{1:00}.jpg' -f $p.id, $i)))))
            }
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -i {1} -frames:v 1 -vf tile=8x5 -q:v 6 {2}' -f $ff, (Q (Join-Path $WorkDir ($p.id + '.f%02d.jpg'))), (Q (Join-Path $WorkDir ($p.id + '.board.jpg')))))
            [void]$lines.Add('if errorlevel 1 goto fail')
        } elseif ($p.kind -eq 'board') {
            # YouTube already has small frames of every video (the ones it shows over its own seek bar)
            $cookie = ''; if ($script:S['Cookies']) { $cookie = '--cookies-from-browser ' + [string]$script:S['Cookies'] + ' ' }
            Add-Download $lines ('{0} --ignore-config --no-playlist --no-warnings --skip-download --encoding utf-8 {1}-f "sb0/bv*/b" --print {2} {3} > {4}' -f (Q (Join-Path $BinDir 'yt-dlp.exe')), $cookie, `
                (Q '%(.{duration,title,fps,rows,columns,width,height,fragments})j'), (Q $p.url), (Q (Join-Path $WorkDir ($p.id + '.json')))) ''
        } else {
            $s = To-Seconds $a.start; $e = To-Seconds $a.end
            if ($null -eq $s -or $null -eq $e -or $e -le $s) { throw 'Pick a part of the video first.' }
            if ($e - $s -gt $MaxPart + 1) { throw 'A part can be up to 10 minutes long.' }
            $p.start = $s; $p.end = $e; $p.dur = $e - $s
            if (-not $file -and $script:S['UseLocal']) {
                foreach ($c in (Find-LocalById (Get-VideoId $p.url))) { $cd = Get-MediaDuration $c.FullName; if ($cd -and $cd + 0.5 -ge $e) { $file = $c.FullName; break } }
            }
            $src = $file; $ss = $s
            if ($p.kind -eq 'marks') {
                [void]$lines.Add(('{0} -hide_banner -loglevel error -ss {1} -t {3} -i {2} -map 0:v:0 -vf "scale=-2:180,select=''gt(scene,0.3)'',metadata=print:file=-" -f null - > {4}' -f $ff, (Fmt-Num $s), (Q $file), (Fmt-Num $p.dur), (Q (Join-Path $WorkDir ($p.id + '.cuts.txt')))))
                # no sound in the video: no file, and the page just shows no sound wave
                [void]$lines.Add(('{0} -y -hide_banner -loglevel error -ss {1} -t {3} -i {2} -map 0:a:0 -ac 1 -ar 16000 -c:a aac -b:a 32k {4}' -f $ff, (Fmt-Num $s), (Q $file), (Fmt-Num $p.dur), (Q (Join-Path $WorkDir ($p.id + '.part.m4a')))))
            } else {
            if (-not $file) {
                $from = [math]::Max(0.0, $s - 2)
                $src = Join-Path $WorkDir ($p.id + '.raw.mp4'); $ss = $s - $from
                [void]$lines.Add('echo STAGE Getting this part')
                Add-PartDownload $lines $p.url '-f "b[height<=360]/bv*[height<=480]+ba/b"' $from ($e + 1) ($p.id + '.raw')
            }
            $out = Q (Join-Path $WorkDir ($p.id + '.part.mp4'))
            [void]$lines.Add('echo STAGE Making the preview')
            [void]$lines.Add(('{0} -y -hide_banner -loglevel error -stats -ss {1} -i {2} -t {3} -map 0:v:0 -map 0:a:0? -sn -dn -vf "scale=-2:''min(ih,360)'',setsar=1" -c:v libx264 -preset veryfast -crf 27 -g 12 -pix_fmt yuv420p -c:a aac -b:a 64k -ac 1 -movflags +faststart {4}' -f $ff, (Fmt-Num $ss), (Q $src), (Fmt-Num $p.dur), $out))
            [void]$lines.Add('if errorlevel 1 goto fail')
            [void]$lines.Add('echo STAGE Finding the shots')
            [void]$lines.Add(('{0} -hide_banner -loglevel error -i {1} -an -vf "select=''gt(scene,0.3)'',metadata=print:file=-" -f null - > {2}' -f $ff, $out, (Q (Join-Path $WorkDir ($p.id + '.cuts.txt')))))
            }
            $stage = 'Getting this part'
        }
        [void]$lines.Add('echo CRAVE_OK')
        [void]$lines.Add('exit /b 0')
        [void]$lines.Add(':fail')
        [void]$lines.Add('echo CRAVE_FAIL')
        [void]$lines.Add('exit /b 1')
        $cmdPath = Join-Path $WorkDir ($p.id + '.cmd'); $p['log'] = Join-Path $WorkDir ($p.id + '.log')
        [IO.File]::WriteAllText($cmdPath, (($lines -join "`r`n") + "`r`n"), (New-Object Text.UTF8Encoding $false))
        $p.proc = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /s /c ""{0}" > "{1}" 2>&1"' -f $cmdPath, $p.log) -WindowStyle Hidden -PassThru
        [void]$script:Preps.Add($p)
        [void](Set-SendState $p.req ([ordered]@{ status = 'sending'; stage = $stage }))
    } catch {
        Write-Log "timeline: $_"
        [void](Set-SendState $p.req ([ordered]@{ status = 'error'; error = [string]$_.Exception.Message }))
        Clear-Prep $p
    }
}
function Clear-Prep($p, [string]$keep = '') {
    foreach ($f in @(Get-ChildItem -LiteralPath $WorkDir -File -Filter ($p.id + '.*') -ErrorAction SilentlyContinue)) {
        if ($f.FullName -ne $keep) { Remove-Item -LiteralPath $f.FullName -Force -ErrorAction SilentlyContinue }
    }
}
function Get-Board($p) {
    $sheet = Join-Path $WorkDir ($p.id + '.board.jpg')
    if (Test-Path -LiteralPath $sheet) {
        return [ordered]@{ duration = $p.dur; title = $p.name; cols = 8; rows = 5; step = $p.dur / 40; w = 160; h = 90; sheets = @('data:image/jpeg;base64,' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($sheet))) }
    }
    $d = @([IO.File]::ReadAllLines((Join-Path $WorkDir ($p.id + '.json')), [Text.Encoding]::UTF8) | Where-Object { $_.Trim() })[0] | ConvertFrom-Json
    if (-not $d.duration) { throw "This video has no fixed length (a live stream?), so it can't be put on a timeline." }
    $b = [ordered]@{ duration = [double]$d.duration; title = [string]$d.title; cols = 0; rows = 0; step = 0; w = 0; h = 0; sheets = @() }
    if ($d.columns -and $d.rows -and $d.fps) {
        $b.cols = [int]$d.columns; $b.rows = [int]$d.rows; $b.step = 1 / [double]$d.fps; $b.w = [int]$d.width; $b.h = [int]$d.height
        $b.sheets = @($d.fragments | ForEach-Object { [string]$_.url })
    }
    return $b
}
function Get-Fps([string]$path) {
    try {
        $r = ([string](& (Join-Path $BinDir 'ffprobe.exe') -v error -select_streams v:0 -show_entries stream=avg_frame_rate -of csv=p=0 $path 2>$null)).Trim().Trim(',').Split('/')
        $n = [double]$r[0]; if ($r.Count -gt 1 -and [double]$r[1] -gt 0) { $n = $n / [double]$r[1] }
        if ($n -gt 5 -and $n -lt 130) { return [math]::Round($n, 4) }
    } catch {}
    return 30.0
}
function Update-Preps {
    foreach ($p in @($script:Preps)) {
        try {
            $old = ((Get-Date) - $p.at).TotalMinutes -gt 12
            if ($p.kind -eq 'find') {
                # stop at the first match, without waiting for the rest of the search
                if (((Get-Date) - $p.lastState).TotalSeconds -lt 1 -and -not $p.proc.HasExited) { continue }
                $done = $p.proc.HasExited -or ((Get-Date) - $p.at).TotalMinutes -gt 3
                $names = @()
                try { if (Test-Path -LiteralPath $p.found) { $fs = [IO.File]::Open($p.found, 'Open', 'Read', 'ReadWrite'); try { $names = @((New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8)).ReadToEnd() -split "`r?`n" | Where-Object { $_ }) } finally { $fs.Dispose() } } } catch {}
                $hit = Find-Exact $names $p.size
                if (-not $hit -and -not $done) {
                    $p.lastState = Get-Date
                    [void](Set-SendState $p.req ([ordered]@{ status = 'sending'; stage = 'Looking for the file' }))
                    continue
                }
                [void]$script:Preps.Remove($p)
                $script:LastPrep = Get-Date
                Stop-Clip $p
                if (-not $hit) { throw "Crave Clipper couldn't find this file on your PC. If it's on a phone or a network drive, copy it to Downloads and choose it there." }
                Send-Found $p $hit
                Clear-Prep $p
                continue
            }
            if (-not $p.proc.HasExited -and -not $old) {
                if (((Get-Date) - $p.lastState).TotalSeconds -ge 3) {
                    $p.lastState = Get-Date
                    $st = [ordered]@{ status = 'sending'; stage = 'Reading the video' }
                    if ($p.kind -eq 'part') {
                        $txt = Read-Tail $p.log; $st.stage = 'Getting this part'
                        $m = [regex]::Matches($txt, '(?m)^STAGE (.+?)\s*$'); if ($m.Count) { $st.stage = $m[$m.Count - 1].Groups[1].Value }
                        $at = $txt.LastIndexOf('STAGE '); if ($at -ge 0) { $txt = $txt.Substring($at) }
                        $m = [regex]::Matches($txt, 'time=(\d+):(\d+):(\d+)')
                        if ($m.Count) { $g = $m[$m.Count - 1].Groups; $st['pct'] = [int][math]::Min(99, 100 * ([int]$g[1].Value * 3600 + [int]$g[2].Value * 60 + [int]$g[3].Value) / [math]::Max(1, $p.dur)) }
                    }
                    [void](Set-SendState $p.req $st)
                }
                continue
            }
            [void]$script:Preps.Remove($p)
            $script:LastPrep = Get-Date
            if ($old) { Stop-Clip $p; throw 'That took too long. Try a shorter part.' }
            $log = Read-Tail $p.log
            if ($log -notmatch 'CRAVE_OK') {
                $em = [regex]::Matches($log, '(?m)^.*ERROR.*$')
                $err = "Couldn't read that video."; if ($em.Count) { $err = $em[$em.Count - 1].Value.Trim() }
                if ($err -match 'Sign in to confirm|not a bot') { $err += '  (Fix: on the PC page, Settings > Use browser sign-in > Edge, then try again.)' }
                throw $err
            }
            if ($p.kind -eq 'board') {
                [void](Set-SendState $p.req ([ordered]@{ status = 'done'; board = (Get-Board $p) }))
                Clear-Prep $p
                continue
            }
            $out = Join-Path $WorkDir ($p.id + '.part.mp4')
            $cuts = @(); $ct = Join-Path $WorkDir ($p.id + '.cuts.txt')
            if (Test-Path -LiteralPath $ct) {
                foreach ($m in [regex]::Matches([IO.File]::ReadAllText($ct), 'pts_time:([\d.]+)')) { $cuts += [math]::Round($p.start + [double]::Parse($m.Groups[1].Value, [Globalization.CultureInfo]::InvariantCulture), 3) }
            }
            if ($p.kind -eq 'marks') {
                $out = Join-Path $WorkDir ($p.id + '.part.m4a')
                if (-not (Test-Path -LiteralPath $out) -or -not (Get-Item -LiteralPath $out).Length) {
                    [void](Set-SendState $p.req ([ordered]@{ status = 'done'; cuts = @($cuts) }))
                    Clear-Prep $p
                    continue
                }
            }
            $meta = [ordered]@{ start = $p.start; end = $p.end; fps = $(if ($p.kind -eq 'marks') { 0 } else { Get-Fps $out }); cuts = @($cuts) }
            Clear-Prep $p $out
            Add-Send $p.req $out $meta
        } catch {
            Write-Log "timeline: $_"
            [void]$script:Preps.Remove($p)
            [void](Set-SendState $p.req ([ordered]@{ status = 'error'; error = [string]$_.Exception.Message }))
            Clear-Prep $p
        }
    }
}
# previews left behind if the app was closed in the middle of one
try { Get-ChildItem -LiteralPath $WorkDir -File -Filter 'tl-*' | Remove-Item -Force -ErrorAction SilentlyContinue } catch {}

# ---------------------------------------------------------------- tools: yt-dlp, FFmpeg, Deno
$SetupScript = @'
param([string]$Bin, [string]$Status)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Say([string]$m) { [IO.File]::WriteAllText($Status, $m) }
function Get-File([string[]]$Urls, [string]$Out) {
    # curl.exe (built into Windows 10/11) resumes and retries; big downloads used to time out
    $curl = Join-Path $env:WINDIR 'System32\curl.exe'
    $last = ''
    foreach ($u in $Urls) {
        for ($try = 1; $try -le 3; $try++) {
            if (Test-Path -LiteralPath $curl) {
                & $curl -L -f -s -S --retry 5 --retry-delay 3 --retry-all-errors --connect-timeout 30 --speed-limit 1024 --speed-time 120 -C - -o $Out $u 2>&1 | Out-Null
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $Out) -and (Get-Item -LiteralPath $Out).Length -gt 0) { return }
                $last = "curl exit $LASTEXITCODE"
                if ($LASTEXITCODE -eq 33) { Remove-Item -LiteralPath $Out -Force -ErrorAction SilentlyContinue }
            } else {
                try { Invoke-WebRequest -UseBasicParsing -TimeoutSec 1800 -Uri $u -OutFile $Out; return } catch { $last = $_.Exception.Message }
            }
            Start-Sleep -Seconds (5 * $try)
        }
        Remove-Item -LiteralPath $Out -Force -ErrorAction SilentlyContinue
    }
    throw "Download failed ($last)"
}
try {
    if (-not (Test-Path -LiteralPath $Bin)) { New-Item -ItemType Directory -Force -Path $Bin | Out-Null }
    $tmp = Join-Path $env:TEMP 'CraveClipperSetup'
    New-Item -ItemType Directory -Force -Path $tmp | Out-Null
    if (-not (Test-Path -LiteralPath (Join-Path $Bin 'yt-dlp.exe'))) {
        Say 'Downloading yt-dlp...'
        Get-File @('https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe') (Join-Path $Bin 'yt-dlp.exe')
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Bin 'deno.exe'))) {
        Say 'Downloading Deno (yt-dlp needs it for YouTube)...'
        Get-File @('https://github.com/denoland/deno/releases/latest/download/deno-x86_64-pc-windows-msvc.zip') (Join-Path $tmp 'deno.zip')
        Remove-Item -LiteralPath (Join-Path $tmp 'deno') -Recurse -Force -ErrorAction SilentlyContinue
        [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp 'deno.zip'), (Join-Path $tmp 'deno'))
        Copy-Item -LiteralPath (Join-Path $tmp 'deno\deno.exe') -Destination (Join-Path $Bin 'deno.exe') -Force
    }
    if (-not (Test-Path -LiteralPath (Join-Path $Bin 'ffmpeg.exe'))) {
        Say 'Downloading FFmpeg (about 120 MB, a few minutes on a slow line)...'
        Get-File @('https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip', 'https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-gpl.zip') (Join-Path $tmp 'ffmpeg.zip')
        Say 'Unpacking FFmpeg...'
        Remove-Item -LiteralPath (Join-Path $tmp 'ffmpeg') -Recurse -Force -ErrorAction SilentlyContinue
        [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $tmp 'ffmpeg.zip'), (Join-Path $tmp 'ffmpeg'))
        Get-ChildItem -LiteralPath (Join-Path $tmp 'ffmpeg') -Recurse -File | Where-Object { $_.Name -in 'ffmpeg.exe', 'ffprobe.exe' } | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $Bin $_.Name) -Force }
    }
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
    Say 'READY'
} catch {
    Say ('SETUP FAILED: ' + $_.Exception.Message)
}
'@
$script:Ready = Test-Ready
$script:SetupProc = $null
$script:SetupFailedAt = [datetime]::MinValue
function Start-Setup {
    if ($script:SetupProc -and -not $script:SetupProc.HasExited) { return }
    $path = Join-Path $DataDir 'setup.ps1'
    [IO.File]::WriteAllText($path, $SetupScript, (New-Object Text.UTF8Encoding $true))
    [IO.File]::WriteAllText($SetupStatus, 'Getting the clipping tools ready...')
    $script:SetupProc = Start-Process -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Bin "{1}" -Status "{2}"' -f $path, $BinDir, $SetupStatus) -WindowStyle Hidden -PassThru
}
function Get-SetupText {
    if ($script:Ready) { return 'READY' }
    try { return [IO.File]::ReadAllText($SetupStatus).Trim() } catch { return 'Getting the clipping tools ready...' }
}
function Check-Setup {
    if ($script:Ready) { return }
    if (Test-Ready) {
        $script:Ready = $true
        $script:tray.ShowBalloonTip(3000, $App, 'Crave Clipper is ready to clip.', [System.Windows.Forms.ToolTipIcon]::Info)
    } elseif (-not $script:SetupProc -or $script:SetupProc.HasExited) {
        $t = Get-SetupText
        if ($t -notlike 'SETUP FAILED*') { Start-Setup }
        elseif (((Get-Date) - $script:SetupFailedAt).TotalMinutes -ge 5) { $script:SetupFailedAt = Get-Date; Start-Setup }
    }
}
function Update-Tools([bool]$force = $false) {
    # yt-dlp has to stay current: YouTube changes often break older versions
    if (-not $script:Ready) { return }
    foreach ($j in $script:Jobs) { if ($j.status -eq 'running') { return } }
    $last = [datetime]::MinValue
    try { if ($script:S['LastToolUpdate']) { $last = [datetime]::Parse([string]$script:S['LastToolUpdate']) } } catch {}
    if (-not $force -and ((Get-Date) - $last).TotalHours -lt 20) { return }
    try {
        Start-Process -FilePath (Join-Path $BinDir 'yt-dlp.exe') -ArgumentList '-U' -WindowStyle Hidden | Out-Null
        $script:S['LastToolUpdate'] = (Get-Date).ToString('s'); Save-Settings
    } catch { Write-Log "yt-dlp -U: $_" }
}

# ---------------------------------------------------------------- the page
$Html = @'
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Crave Clipper</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700;800&display=swap">
<style>
:root{--bg:#0d0b12;--panel:#17141f;--panel2:#1f1b2a;--line:#2c2738;--text:#f3f0f8;--muted:#a39cb3;--a1:#ff4d6d;--a2:#7c3aed;--ok:#22c55e;--warn:#f59e0b;--bad:#ef4444}
*{box-sizing:border-box}
body{margin:0;background:radial-gradient(1200px 600px at 10% -10%,#2a1640 0,transparent 60%),var(--bg);color:var(--text);font:15px/1.5 'Plus Jakarta Sans',system-ui,'Segoe UI',sans-serif;min-height:100vh}
.wrap{max-width:1120px;margin:0 auto;padding:28px 20px 60px}
header{display:flex;align-items:center;gap:14px;margin-bottom:22px}
.mark{width:42px;height:42px;flex:none}
.name svg{height:26px;display:block;margin-bottom:4px}
h1{font-size:22px;margin:0;font-weight:800;letter-spacing:-.02em}
.sub{color:var(--muted);font-size:13px}
.spacer{flex:1}
.btn{border:1px solid var(--line);background:var(--panel2);color:var(--text);border-radius:10px;padding:9px 14px;font:600 14px inherit;font-family:inherit;cursor:pointer}
.btn:hover{border-color:#4a4260}
.btn.primary{border:0;background:linear-gradient(135deg,var(--a1),var(--a2));padding:12px 20px;font-size:15px;box-shadow:0 6px 20px #ff4d6d33}
.btn.primary:disabled{opacity:.5;cursor:default}
.btn.small{padding:6px 10px;font-size:13px}
.grid{display:grid;grid-template-columns:1.1fr 1fr;gap:20px}
@media(max-width:900px){.grid{grid-template-columns:1fr}}
.card{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:20px}
label{display:block;font-size:12px;font-weight:700;color:var(--muted);text-transform:uppercase;letter-spacing:.06em;margin:0 0 6px}
input[type=text],select{width:100%;background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:11px 12px;font:500 15px inherit;font-family:inherit;outline:none}
input[type=text]:focus,select:focus{border-color:var(--a2)}
.row{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:14px}
.field{margin-top:14px}
.chips{display:flex;gap:8px;flex-wrap:wrap}
.chip{border:1px solid var(--line);background:var(--bg);border-radius:999px;padding:7px 14px;cursor:pointer;font-weight:600;font-size:14px;user-select:none}
.chip.on{border-color:transparent;background:linear-gradient(135deg,#ff4d6d33,#7c3aed44);box-shadow:inset 0 0 0 1px #a78bfa}
.hint{color:var(--muted);font-size:12.5px;margin-top:6px}
.preview{aspect-ratio:16/9;background:#000;border-radius:12px;overflow:hidden;border:1px solid var(--line);display:grid;place-items:center;color:var(--muted)}
.preview iframe,#player{width:100%;height:100%;border:0}
.len{margin-top:10px;color:var(--muted);font-size:13px}
.err{color:#fca5a5;margin-top:10px;font-size:14px;min-height:1px}
.banner{background:#2a2112;border:1px solid #6b4f12;color:#fcd34d;border-radius:12px;padding:12px 14px;margin-bottom:18px;font-weight:600}
.banner.bad{background:#2a1215;border-color:#7f1d1d;color:#fca5a5}
h2{font-size:16px;margin:28px 0 12px;font-weight:800}
.job{background:var(--panel);border:1px solid var(--line);border-radius:14px;padding:14px 16px;margin-bottom:10px}
.jtop{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.jname{font-weight:700;flex:1;min-width:200px}
.pill{font-size:12px;font-weight:700;border-radius:999px;padding:3px 10px;background:var(--panel2);color:var(--muted)}
.pill.running{color:#c4b5fd;background:#2e2350}.pill.done{color:#86efac;background:#12301f}.pill.error{color:#fca5a5;background:#3a1518}
.jmeta{color:var(--muted);font-size:13px;margin-top:4px}
.bar{height:6px;background:var(--bg);border-radius:6px;overflow:hidden;margin-top:10px}
.bar>i{display:block;height:100%;background:linear-gradient(90deg,var(--a1),var(--a2));transition:width .4s}
.jerr{color:#fca5a5;font-size:13px;margin-top:8px;word-break:break-word}
.outs{display:flex;gap:8px;flex-wrap:wrap;margin-top:10px}
.empty{color:var(--muted);padding:18px;text-align:center;border:1px dashed var(--line);border-radius:14px}
dialog{background:var(--panel);color:var(--text);border:1px solid var(--line);border-radius:16px;padding:22px;width:min(560px,92vw)}
dialog::backdrop{background:#000a}
.check{display:flex;align-items:center;gap:8px;margin-top:14px;font-weight:600}
.tin{display:flex;gap:8px}.tin input{flex:1;min-width:0}
.dim{opacity:.4;pointer-events:none}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <svg class="mark" viewBox="36 22 212 212" aria-hidden="true"><path fill="#e11d48" d="M38 46A22 22 0 0 1 71 26.9L92.1 39.1A38 38 0 0 0 152.9 83.8A26 26 0 0 0 201.4 102.2L213 109A22 22 0 0 1 213 147.1L71 229.1A22 22 0 0 1 38 210Z"/></svg>
    <div><h1 class="name"><svg viewBox="0 -72 626 96" role="img" aria-label="Crave Clipper"><path fill="currentColor" d="M40.7 1.1Q32.6 1.1 25.7 -1.6Q18.8 -4.4 13.7 -9.3Q8.5 -14.3 5.7 -21Q2.8 -27.7 2.8 -35.5Q2.8 -43.4 5.7 -50Q8.5 -56.7 13.7 -61.6Q18.8 -66.5 25.6 -69.3Q32.5 -72.1 40.5 -72.1Q48.9 -72.1 55.6 -69.5Q62.3 -66.8 67.4 -62.1L55.4 -50.1Q52.9 -52.9 49.2 -54.5Q45.5 -56.1 40.5 -56.1Q36.2 -56.1 32.6 -54.7Q29.1 -53.3 26.5 -50.5Q23.9 -47.8 22.4 -44Q21 -40.2 21 -35.5Q21 -30.8 22.4 -27Q23.9 -23.2 26.5 -20.4Q29.1 -17.7 32.6 -16.2Q36.2 -14.8 40.5 -14.8Q45.5 -14.8 49.3 -16.4Q53.1 -17.9 55.8 -20.8L67.8 -8.8Q62.6 -4.1 56 -1.5Q49.5 1.1 40.7 1.1ZM72.3 0V-48.9H89.7V0ZM89.7 -26.6 81.9 -33.2Q84.8 -41.5 89.6 -45.7Q94.4 -49.9 102.1 -49.9Q105.6 -49.9 108.2 -49Q110.7 -48.1 112.5 -46.2L102.4 -32.7Q101.6 -33.6 100.2 -34.1Q98.7 -34.7 96.9 -34.7Q93.5 -34.7 91.6 -32.6Q89.7 -30.6 89.7 -26.6ZM136 1Q129.2 1 123.9 -2.3Q118.6 -5.6 115.6 -11.3Q112.6 -17.1 112.6 -24.4Q112.6 -31.8 115.6 -37.6Q118.6 -43.4 123.9 -46.6Q129.2 -49.9 136 -49.9Q140.6 -49.9 144.4 -48.2Q148.2 -46.6 150.7 -43.6Q153.1 -40.6 153.6 -36.8V-12.2Q153.1 -8.3 150.7 -5.3Q148.2 -2.4 144.4 -0.7Q140.6 1 136 1ZM139.7 -14.5Q144 -14.5 146.7 -17.3Q149.3 -20.1 149.3 -24.5Q149.3 -27.4 148.1 -29.6Q146.9 -31.8 144.8 -33.1Q142.6 -34.4 139.8 -34.4Q137 -34.4 134.8 -33.1Q132.7 -31.8 131.4 -29.6Q130.2 -27.3 130.2 -24.5Q130.2 -21.6 131.4 -19.4Q132.6 -17.1 134.8 -15.8Q137 -14.5 139.7 -14.5ZM148.6 0V-13.1L151.1 -25.1L148.6 -36.9V-48.9H165.7V0ZM188.6 0 168.7 -48.9H187.3L200 -7.7H192.9L205.5 -48.9H223.9L204 0ZM251.6 1.1Q243.4 1.1 237.1 -2.1Q230.8 -5.4 227.2 -11.2Q223.6 -17 223.6 -24.5Q223.6 -31.9 227.1 -37.6Q230.6 -43.4 236.7 -46.8Q242.7 -50.1 250.3 -50.1Q257.7 -50.1 263.4 -47Q269.2 -43.8 272.4 -38.2Q275.7 -32.7 275.7 -25.6Q275.7 -24.1 275.6 -22.6Q275.4 -21 274.9 -19L231.8 -18.8V-30L268 -30.3L260.2 -25.4Q260.1 -29.5 259 -32.1Q257.9 -34.8 255.8 -36.2Q253.7 -37.6 250.5 -37.6Q247.2 -37.6 244.8 -36Q242.4 -34.4 241.1 -31.5Q239.8 -28.6 239.8 -24.5Q239.8 -20.3 241.2 -17.4Q242.6 -14.4 245.2 -12.9Q247.8 -11.4 251.6 -11.4Q255.2 -11.4 257.9 -12.6Q260.7 -13.8 262.9 -16.3L272 -7.2Q268.4 -3.1 263.2 -1Q258.1 1.1 251.6 1.1ZM332.4 1.1Q324.3 1.1 317.4 -1.6Q310.5 -4.4 305.4 -9.3Q300.2 -14.3 297.4 -21Q294.5 -27.7 294.5 -35.5Q294.5 -43.4 297.4 -50Q300.2 -56.7 305.4 -61.6Q310.5 -66.5 317.4 -69.3Q324.2 -72.1 332.2 -72.1Q340.6 -72.1 347.3 -69.5Q354 -66.8 359.1 -62.1L347.1 -50.1Q344.6 -52.9 340.9 -54.5Q337.2 -56.1 332.2 -56.1Q327.9 -56.1 324.4 -54.7Q320.8 -53.3 318.2 -50.5Q315.6 -47.8 314.1 -44Q312.7 -40.2 312.7 -35.5Q312.7 -30.8 314.1 -27Q315.6 -23.2 318.2 -20.4Q320.8 -17.7 324.4 -16.2Q327.9 -14.8 332.2 -14.8Q337.2 -14.8 341 -16.4Q344.8 -17.9 347.5 -20.8L359.5 -8.8Q354.3 -4.1 347.8 -1.5Q341.2 1.1 332.4 1.1ZM364 0V-72.9H381.4V0ZM389.5 0V-48.9H407V0ZM398.2 -54.6Q394.3 -54.6 391.7 -57.2Q389.1 -59.9 389.1 -63.9Q389.1 -67.8 391.7 -70.5Q394.3 -73.2 398.2 -73.2Q402.3 -73.2 404.9 -70.5Q407.4 -67.8 407.4 -63.9Q407.4 -59.9 404.9 -57.2Q402.3 -54.6 398.2 -54.6ZM444.2 1Q439.5 1 435.5 -0.7Q431.5 -2.4 428.9 -5.3Q426.3 -8.3 425.7 -12.2V-36Q426.3 -39.9 428.9 -43Q431.6 -46.2 435.6 -48Q439.5 -49.9 444.2 -49.9Q451.3 -49.9 456.7 -46.6Q462.1 -43.4 465.1 -37.6Q468.2 -31.8 468.2 -24.4Q468.2 -17.1 465.1 -11.3Q462.1 -5.6 456.7 -2.3Q451.3 1 444.2 1ZM415.1 20.7V-48.9H432.5V-36.6L429.6 -24.8L432.1 -12.9V20.7ZM440.9 -14.5Q443.8 -14.5 446 -15.8Q448.2 -17.1 449.4 -19.4Q450.6 -21.6 450.6 -24.5Q450.6 -27.4 449.4 -29.6Q448.2 -31.8 446 -33.1Q443.8 -34.4 441 -34.4Q438.3 -34.4 436.1 -33.1Q433.9 -31.9 432.7 -29.6Q431.5 -27.4 431.5 -24.5Q431.5 -21.6 432.7 -19.4Q433.9 -17.1 436.1 -15.8Q438.2 -14.5 440.9 -14.5ZM502.5 1Q497.8 1 493.8 -0.7Q489.8 -2.4 487.2 -5.3Q484.6 -8.3 484 -12.2V-36Q484.6 -39.9 487.2 -43Q489.9 -46.2 493.9 -48Q497.8 -49.9 502.5 -49.9Q509.6 -49.9 515 -46.6Q520.4 -43.4 523.5 -37.6Q526.5 -31.8 526.5 -24.4Q526.5 -17.1 523.5 -11.3Q520.4 -5.6 515 -2.3Q509.6 1 502.5 1ZM473.4 20.7V-48.9H490.8V-36.6L487.9 -24.8L490.4 -12.9V20.7ZM499.2 -14.5Q502.1 -14.5 504.3 -15.8Q506.5 -17.1 507.7 -19.4Q508.9 -21.6 508.9 -24.5Q508.9 -27.4 507.7 -29.6Q506.5 -31.8 504.3 -33.1Q502.1 -34.4 499.3 -34.4Q496.6 -34.4 494.4 -33.1Q492.2 -31.9 491 -29.6Q489.8 -27.4 489.8 -24.5Q489.8 -21.6 491 -19.4Q492.2 -17.1 494.4 -15.8Q496.5 -14.5 499.2 -14.5ZM556.4 1.1Q548.2 1.1 541.9 -2.1Q535.6 -5.4 532 -11.2Q528.4 -17 528.4 -24.5Q528.4 -31.9 531.9 -37.6Q535.4 -43.4 541.5 -46.8Q547.5 -50.1 555.1 -50.1Q562.5 -50.1 568.2 -47Q574 -43.8 577.2 -38.2Q580.5 -32.7 580.5 -25.6Q580.5 -24.1 580.4 -22.6Q580.2 -21 579.7 -19L536.6 -18.8V-30L572.8 -30.3L565 -25.4Q564.9 -29.5 563.8 -32.1Q562.7 -34.8 560.6 -36.2Q558.5 -37.6 555.3 -37.6Q552 -37.6 549.6 -36Q547.2 -34.4 545.9 -31.5Q544.6 -28.6 544.6 -24.5Q544.6 -20.3 546 -17.4Q547.4 -14.4 550 -12.9Q552.6 -11.4 556.4 -11.4Q560 -11.4 562.8 -12.6Q565.5 -13.8 567.7 -16.3L576.8 -7.2Q573.2 -3.1 568 -1Q562.9 1.1 556.4 1.1ZM585.1 0V-48.9H602.5V0ZM602.5 -26.6 594.7 -33.2Q597.6 -41.5 602.4 -45.7Q607.2 -49.9 614.9 -49.9Q618.4 -49.9 621 -49Q623.5 -48.1 625.3 -46.2L615.2 -32.7Q614.4 -33.6 613 -34.1Q611.5 -34.7 609.7 -34.7Q606.3 -34.7 604.4 -32.6Q602.5 -30.6 602.5 -26.6Z"/></svg></h1><div class="sub">Sitcom Crave's in-house clipper &middot; v{{VERSION}}</div></div>
    <div class="spacer"></div>
    <span class="hint" id="remote" style="margin-right:6px"></span>
    <a class="btn" id="webLink" href="#" target="_blank" rel="noopener" hidden>Web app</a>
    <button class="btn" id="openFolder">Open clips folder</button>
    <button class="btn" id="openSettings">Settings</button>
  </header>

  <div id="setup" class="banner" hidden></div>

  <div class="grid">
    <div class="card">
      <label for="url">YouTube link</label>
      <input type="text" id="url" placeholder="YouTube link, or a video on this PC (C:\...\video.mp4)" autocomplete="off">
      <div class="row" id="clipTimes">
        <div><label for="start">Start</label><div class="tin"><input type="text" id="start" placeholder="17:20"><button class="btn small" data-set="start" title="Use the preview's current time">Now</button></div></div>
        <div><label for="end">End</label><div class="tin"><input type="text" id="end" placeholder="18:45"><button class="btn small" data-set="end" title="Use the preview's current time">Now</button></div></div>
      </div>
      <div class="field">
        <label for="thumb">Thumbnail at <span style="text-transform:none;letter-spacing:0;font-weight:500">(optional)</span></label>
        <div class="tin"><input type="text" id="thumb" placeholder="17:45"><button class="btn small" data-set="thumb" title="Use the preview's current time">Now</button><button class="btn small" id="thumbShow">Show frame</button></div>
        <div class="hint">Pause the preview on the frame you want and press Now. The thumbnail can be any moment in the video, not just inside the clip. Saved as a JPG in the same formats.</div>
        <label class="check" style="text-transform:none;letter-spacing:0;font-size:14px;color:var(--text)"><input type="checkbox" id="thumbOnly"> Thumbnail only (no video)</label>
      </div>
      <div class="field"><label for="name">File name</label><input type="text" id="name" placeholder="Denise Richards plane search"></div>
      <div class="field">
        <label>Formats</label>
        <div class="chips" id="formats">
          <span class="chip" data-f="16x9">16:9 original</span>
          <span class="chip" data-f="4x5">4:5 &middot; 1080&times;1350</span>
          <span class="chip" data-f="9x16">9:16 &middot; reel</span>
        </div>
      </div>
      <div class="field">
        <label>4:5 and 9:16 framing</label>
        <div class="chips" id="mode">
          <span class="chip" data-m="fit">Fit &middot; blurred sides, nobody cut off</span>
          <span class="chip" data-m="crop">Fill &middot; crop to the centre</span>
        </div>
      </div>
      <div class="field">
        <label>Quality</label>
        <div class="chips" id="quality">
          <span class="chip" data-q="best">Best available</span>
          <span class="chip" data-q="2160">4K</span>
          <span class="chip" data-q="1440">1440p</span>
          <span class="chip" data-q="1080">1080p</span>
          <span class="chip" data-q="720">720p</span>
          <span class="chip" data-q="480">480p &middot; small file</span>
        </div>
        <div class="hint" style="margin-top:6px">Higher quality keeps 4:5 and 9:16 crops sharper. If the video doesn't come that high, you get its best.</div>
      </div>
      <div class="field" style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
        <button class="btn primary" id="go">Clip it</button>
        <span class="hint">Times like 17:20 or 1:02:05. Clips save to your Sitcom Crave Clips folder.</span>
      </div>
      <div class="err" id="err"></div>
    </div>
    <div class="card">
      <label>Preview</label>
      <div class="preview" id="preview"><div id="pvMsg">Paste a YouTube link to preview the moment.<br>Videos from your PC have no preview here: type the times.</div><div id="player" hidden></div></div>
      <div class="len" id="len"></div>
      <div class="field" style="display:flex;gap:8px;flex-wrap:wrap"><button class="btn small" id="replay">Replay the clip</button><button class="btn small" id="timeline">Open the timeline</button></div>
      <div class="hint">The timeline opens in the web app: see the video as frames, pick exact scenes, cut parts out and join scenes.</div>
    </div>
  </div>

  <h2>Clips</h2>
  <div id="jobs"></div>
</div>

<dialog id="settings">
  <h2 style="margin-top:0">Settings</h2>
  <div class="field"><label for="sOut">Save clips to</label><input type="text" id="sOut"></div>
  <div class="field"><label for="sQueue">Google Drive queue folder</label><input type="text" id="sQueue">
    <div class="hint">Claude drops clip jobs in the Queue folder inside this one. Finished clips are copied to its Clips folder.</div></div>
  <div class="field"><label for="sCookies">Use browser sign-in</label>
    <select id="sCookies"><option value="">Off</option><option value="edge">Edge</option><option value="firefox">Firefox</option><option value="chrome">Chrome</option><option value="brave">Brave</option></select>
    <div class="hint">Only needed if YouTube says "Sign in to confirm you're not a bot". Edge works best on Windows.</div></div>
  <label class="check"><input type="checkbox" id="sLocal"> Use videos already on this PC</label>
  <div class="field"><label for="sDirs">Look for them in</label><textarea id="sDirs" rows="3" style="width:100%;background:var(--bg);border:1px solid var(--line);color:var(--text);border-radius:10px;padding:10px 12px;font:500 14px inherit;font-family:inherit;resize:vertical"></textarea>
    <div class="hint">One folder per line (subfolders too). Before downloading, Crave Clipper looks here for the same YouTube video, by its id or title in the file name, and cuts that copy instead.</div></div>
  <label class="check"><input type="checkbox" id="sStartup"> Start with Windows</label>
  <div class="field" style="display:flex;gap:10px;justify-content:space-between;flex-wrap:wrap">
    <button class="btn" id="updTools">Update yt-dlp now</button>
    <span style="display:flex;gap:10px"><button class="btn" id="sCancel">Cancel</button><button class="btn primary" id="sSave">Save</button></span>
  </div>
</dialog>

<script>
const $ = s => document.querySelector(s);
const H = {'Content-Type':'application/json','X-Crave':'1'};
let state = null, fmts = new Set(), mode = 'fit', prefilled = false;

function vid(u){const m=(u||'').match(/(?:v=|youtu\.be\/|shorts\/|embed\/|live\/)([A-Za-z0-9_-]{11})/);return m?m[1]:''}
function secs(t){t=(t||'').trim();if(!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(t))return null;return t.split(':').reduce((a,p)=>a*60+parseFloat(p),0)}
function fmt(s){s=Math.floor(s);const h=Math.floor(s/3600),m=Math.floor(s%3600/60),x=s%60;return (h?h+':'+String(m).padStart(2,'0'):m)+':'+String(x).padStart(2,'0')}
function esc(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
async function api(path, body){const r=await fetch(path,{method:'POST',headers:H,body:JSON.stringify(body||{})});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||'Request failed');return j}

function setChips(){
  document.querySelectorAll('#formats .chip').forEach(c=>c.classList.toggle('on',fmts.has(c.dataset.f)));
  document.querySelectorAll('#mode .chip').forEach(c=>c.classList.toggle('on',c.dataset.m===mode));
  document.querySelectorAll('#quality .chip').forEach(c=>c.classList.toggle('on',c.dataset.q===quality));
}
document.querySelectorAll('#formats .chip').forEach(c=>c.onclick=()=>{fmts.has(c.dataset.f)?fmts.delete(c.dataset.f):fmts.add(c.dataset.f);if(!fmts.size)fmts.add(c.dataset.f);setChips()});
document.querySelectorAll('#mode .chip').forEach(c=>c.onclick=()=>{mode=c.dataset.m;setChips()});
let quality='1080';document.querySelectorAll('#quality .chip').forEach(c=>c.onclick=()=>{quality=c.dataset.q;setChips()});

let pvTimer, player=null, playerVid='', apiReady=false, pendingLoad=null;
window.onYouTubeIframeAPIReady=()=>{apiReady=true;if(pendingLoad){pendingLoad();pendingLoad=null}};
(()=>{const t=document.createElement('script');t.src='https://www.youtube.com/iframe_api';document.head.appendChild(t)})();
function loadVideo(id,s,e,play){
  const run=()=>{
    $('#pvMsg').hidden=true;$('#player').hidden=false;
    const opts={videoId:id,startSeconds:s||0};if(e)opts.endSeconds=e;
    if(!player){
      player=new YT.Player('player',{host:'https://www.youtube.com',videoId:id,playerVars:{rel:0,modestbranding:1,start:Math.floor(s||0),end:e?Math.ceil(e):undefined,playsinline:1},events:{onReady:()=>{if(play)player.playVideo()}}});
    }else if(play){player.loadVideoById(opts)}else{player.cueVideoById(opts)}
    playerVid=id;
  };
  if(apiReady)run();else pendingLoad=run;
}
function lenText(){
  const s=secs($('#start').value), e=secs($('#end').value), t=secs($('#thumb').value), only=$('#thumbOnly').checked;
  let txt='';
  if(!only&&s!=null&&e!=null&&e>s)txt='Clip length: '+fmt(e-s)+'  ('+fmt(s)+' to '+fmt(e)+')';
  if(t!=null)txt+=(txt?'  ·  ':'')+'Thumbnail at '+fmt(t);
  $('#len').textContent=txt;
}
function preview(force){
  clearTimeout(pvTimer);
  pvTimer=setTimeout(()=>{
    lenText();
    const id=vid($('#url').value), s=secs($('#start').value), e=secs($('#end').value);
    if(!id){$('#pvMsg').hidden=false;$('#player').hidden=true;return}
    if(id!==playerVid||force)loadVideo(id,s,(e!=null&&(s==null||e>s))?e:null,force);
  }, force?0:450);
}
['#url','#start','#end','#thumb'].forEach(s=>$(s).addEventListener('input',()=>preview(false)));
$('#replay').onclick=()=>preview(true);
document.querySelectorAll('[data-set]').forEach(b=>b.onclick=()=>{
  if(!player||!player.getCurrentTime){$('#err').textContent='Load the preview first, then pause it on the moment you want.';return}
  const t=player.getCurrentTime();$('#'+b.dataset.set).value=fmt(t)+(t%1>=.05?'.'+String(Math.floor(t%1*10)):'');
  if(b.dataset.set==='thumb')player.pauseVideo();
  $('#err').textContent='';lenText();
});
$('#thumbShow').onclick=()=>{const id=vid($('#url').value),t=secs($('#thumb').value);if(!id||t==null){$('#err').textContent='Add a link and a thumbnail time first.';return}loadVideo(id,t,null,false);setTimeout(()=>{try{player.seekTo(t,true);player.pauseVideo()}catch(e){}},600)};
$('#thumbOnly').onchange=()=>{$('#clipTimes').classList.toggle('dim',$('#thumbOnly').checked);lenText()};

async function submit(){
  $('#err').textContent='';
  const body={url:$('#url').value.trim(),start:$('#start').value.trim(),end:$('#end').value.trim(),thumb:$('#thumb').value.trim(),thumbOnly:$('#thumbOnly').checked,name:$('#name').value.trim(),formats:[...fmts],mode,quality};
  if(!body.url){$('#err').textContent='Paste a YouTube link (or the path of a video on this PC) first.';return}
  if(body.thumb&&secs(body.thumb)==null){$('#err').textContent='The thumbnail time must look like 17:45 or 1:02:05.';return}
  if(body.thumbOnly){if(!body.thumb){$('#err').textContent='Pick a time for the thumbnail.';return}}
  else{
    const s=secs(body.start),e=secs(body.end);
    if(s==null||e==null){$('#err').textContent='Times must look like 17:20 or 1:02:05.';return}
    if(e<=s){$('#err').textContent='The end time has to be after the start time.';return}
  }
  $('#go').disabled=true;
  try{await api('/api/clip',body);await refresh()}catch(x){$('#err').textContent=x.message}
  $('#go').disabled=false;
}
$('#go').onclick=submit;

function renderJobs(){
  const box=$('#jobs'), jobs=(state.jobs||[]).slice().reverse();
  if(!jobs.length){box.innerHTML='<div class="empty">No clips yet. Paste a link above, or click a Crave Clipper link from Claude.</div>';return}
  box.innerHTML=jobs.map(j=>{
    const st=j.status, label={queued:'Waiting',running:'Clipping',done:'Done',error:'Failed'}[st]||st;
    const outs=(j.outputs||[]).map((o,i)=>{const r=(o.match(/ (4x5|9x16)(?: \(\d+\))?\.(mp4|jpg)$/)||[,'16x9'])[1].replace('x',':');return '<button class="btn small" data-open="'+esc(j.id)+'" data-i="'+i+'">Show '+(o.endsWith('.jpg')?'thumbnail '+r:r+' video')+'</button>'}).join('');
    return '<div class="job"><div class="jtop"><span class="jname">'+esc(j.name)+'</span><span class="pill '+st+'">'+label+'</span></div>'+
      '<div class="jmeta">'+(j.thumbOnly?'Thumbnail only':esc(j.startText)+' to '+esc(j.endText))+(j.thumbText&&!j.thumbOnly?' &middot; thumbnail at '+esc(j.thumbText):'')+(j.thumbOnly?' at '+esc(j.thumbText):'')+((j.scenes||[]).length?' &middot; '+j.scenes.length+' scene'+(j.scenes.length>1?'s':''):'')+' &middot; '+(j.formats||[]).map(f=>f.replace('x',':')).join(', ')+(j.source==='drive'?' &middot; from Drive':j.source==='web'?' &middot; from the web app':'')+(st==='running'?' &middot; '+esc(j.stage):'')+'</div>'+
      (st==='running'?'<div class="bar"><i style="width:'+(j.progress||2)+'%"></i></div>':'')+
      (st==='error'?'<div class="jerr">'+esc(j.error)+'</div>':'')+
      '<div class="outs">'+(st==='done'?outs:'')+
      (st==='error'?'<button class="btn small" data-retry="'+esc(j.id)+'">Retry</button>':'')+
      ((j.scenes||[]).length?'':'<button class="btn small" data-load="'+esc(j.id)+'">Edit times</button>')+
      '<button class="btn small" data-remove="'+esc(j.id)+'">'+(st==='running'||st==='queued'?'Cancel':'Remove')+'</button></div></div>';
  }).join('');
}
$('#jobs').addEventListener('click',async e=>{
  const b=e.target.closest('button');if(!b)return;
  try{
    if(b.dataset.open)await api('/api/open',{id:b.dataset.open,i:+b.dataset.i});
    if(b.dataset.retry)await api('/api/retry',{id:b.dataset.retry});
    if(b.dataset.remove)await api('/api/remove',{id:b.dataset.remove});
    if(b.dataset.load){const j=state.jobs.find(x=>x.id===b.dataset.load);if(j){$('#url').value=j.url;$('#start').value=j.startText;$('#end').value=j.endText;$('#name').value=j.name;$('#thumb').value=j.thumbText||'';$('#thumbOnly').checked=!!j.thumbOnly;$('#thumbOnly').onchange();fmts=new Set(j.formats);mode=j.mode;quality=j.quality||'1080';setChips();preview(false);window.scrollTo({top:0,behavior:'smooth'})}}
    await refresh();
  }catch(x){alert(x.message)}
});

function renderSetup(){
  const b=$('#setup'), t=state.setup;
  if(t==='READY'){b.hidden=true;return}
  b.hidden=false;b.classList.toggle('bad',t.startsWith('SETUP FAILED'));
  b.textContent=t.startsWith('SETUP FAILED')?t+'  Check your internet and restart Crave Clipper from the tray.':'First-time setup: '+t+' Clips you add now will start as soon as it finishes.';
}

async function refresh(){
  try{
    state=await (await fetch('/api/state',{cache:'no-store'})).json();
    if(!prefilled){prefill();prefilled=true}
    renderSetup();renderJobs();
    const srv=state.settings.Server;$('#webLink').hidden=false;$('#webLink').href='https://aduseii.github.io/crave-clipper/';
    $('#remote').textContent=srv?'Web app: '+state.remote:'Not linked to the web app';
  }catch(e){}
}

function prefill(){
  const p=new URLSearchParams(location.search);
  // linked to the web app: it has the preview and the timeline, so links and the Start menu open it instead
  if(state.settings.Server&&(p.get('url')||(p.get('open')==='1'&&state.setup==='READY'))){
    p.delete('open');const q=p.toString();location.replace('https://aduseii.github.io/crave-clipper/'+(q?'?'+q:''));return;
  }
  if(p.get('connect')==='1'){
    history.replaceState(null,'','/');
    if(confirm('Link this PC to the Crave Clipper web app?\n\nClips you start in the web app will be cut on this PC.'))
      api('/api/connect',{server:p.get('server'),key:p.get('key')}).then(()=>alert('Linked. This PC will now pick up clips from the web app.')).catch(x=>alert(x.message));
  }
  fmts=new Set(['16x9']);mode=state.settings.Mode||'fit';
  if(p.get('url'))$('#url').value=p.get('url');
  if(p.get('start'))$('#start').value=p.get('start');
  if(p.get('end'))$('#end').value=p.get('end');
  if(p.get('name'))$('#name').value=p.get('name');
  if(p.get('thumb'))$('#thumb').value=p.get('thumb');
  if(p.get('thumbOnly')==='1'){$('#thumbOnly').checked=true;$('#thumbOnly').onchange()}
  if(p.get('formats'))fmts=new Set(p.get('formats').split(',').map(x=>x.trim().replace(':','x')).filter(x=>['16x9','4x5','9x16'].includes(x)));
  if(!fmts.size)fmts=new Set(['16x9']);
  if(p.get('mode')==='fit'||p.get('mode')==='crop')mode=p.get('mode');
  if(['best','2160','1440','1080','720','480'].includes(p.get('quality')))quality=p.get('quality');
  setChips();preview(false);
  // links fill the form and wait for Clip it, so there's time to check them
  if(location.search)history.replaceState(null,'','/');
}

$('#timeline').onclick=()=>{
  const q=new URLSearchParams({timeline:'1'});
  for(const k of ['url','start','end','thumb','name']){const v=$('#'+k).value.trim();if(v)q.set(k,v)}
  if(!q.get('url')){$('#err').textContent='Add a link first.';return}
  q.set('formats',[...fmts].join(','));q.set('mode',mode);q.set('quality',quality);
  window.open('https://aduseii.github.io/crave-clipper/?'+q,'_blank','noopener');
};
$('#openFolder').onclick=()=>api('/api/open',{}).catch(x=>alert(x.message));
$('#openSettings').onclick=()=>{const s=state.settings;$('#sOut').value=s.OutDir||'';$('#sQueue').value=s.QueueDir||'';$('#sCookies').value=s.Cookies||'';$('#sStartup').checked=!!s.AutoStart;$('#sLocal').checked=s.UseLocal!==false;$('#sDirs').value=[].concat(s.LocalDirs||[]).join('\n');$('#settings').showModal()};
$('#sCancel').onclick=()=>$('#settings').close();
$('#sSave').onclick=async()=>{try{await api('/api/settings',{OutDir:$('#sOut').value.trim(),QueueDir:$('#sQueue').value.trim(),Cookies:$('#sCookies').value,AutoStart:$('#sStartup').checked,UseLocal:$('#sLocal').checked,LocalDirs:$('#sDirs').value.split(/\r?\n/).map(x=>x.trim()).filter(Boolean),Formats:[...fmts],Mode:mode});$('#settings').close();refresh()}catch(x){alert(x.message)}};
$('#updTools').onclick=async()=>{try{await api('/api/update-tools');alert('Updating yt-dlp in the background.')}catch(x){alert(x.message)}};

refresh();setInterval(refresh,1000);
</script>
</body>
</html>
'@

# ---------------------------------------------------------------- web server (http://localhost:8765)
function Send-Text($ctx, [int]$code, [string]$type, [string]$body) {
    try {
        $b = [Text.Encoding]::UTF8.GetBytes($body)
        $ctx.Response.StatusCode = $code
        $ctx.Response.ContentType = $type
        $ctx.Response.Headers['Cache-Control'] = 'no-store'
        $ctx.Response.ContentLength64 = $b.Length
        $ctx.Response.OutputStream.Write($b, 0, $b.Length)
    } catch { Write-Log "send: $_" } finally { try { $ctx.Response.OutputStream.Close() } catch {} }
}
function Send-Json($ctx, $obj, [int]$code = 200) { Send-Text $ctx $code 'application/json; charset=utf-8' (ConvertTo-Json -InputObject $obj -Depth 6 -Compress) }
function Find-Job([string]$id) {
    foreach ($j in $script:Jobs) { if ($j.id -eq $id) { return $j } }
    return $null
}

function Handle-Request($ctx) {
    $req = $ctx.Request
    $path = $req.Url.AbsolutePath
    try {
        if ($req.HttpMethod -eq 'GET') {
            if ($path -eq '/' -or $path -eq '/index.html') { Send-Text $ctx 200 'text/html; charset=utf-8' ($Html.Replace('{{VERSION}}', $Version)); return }
            if ($path -eq '/api/state') {
                $settings = [ordered]@{}; foreach ($k in $script:S.Keys) { $settings[$k] = $script:S[$k] }
                $settings['Formats'] = @($script:S['Formats'])
                $settings.Remove('WorkerKey')
                Send-Json $ctx ([ordered]@{ version = $Version; setup = (Get-SetupText); settings = $settings; remote = $script:RemoteState; jobs = @($script:Jobs | ForEach-Object { Get-JobView $_ }) })
                return
            }
            if ($path -eq '/favicon.ico') { Send-Text $ctx 204 'text/plain' ''; return }
            Send-Text $ctx 404 'text/plain' 'Not found'; return
        }
        if ($req.HttpMethod -ne 'POST') { Send-Text $ctx 405 'text/plain' 'Method not allowed'; return }
        # only the clipper page itself can make changes (other sites can't send this header without a preflight we never answer)
        if ($req.Headers['X-Crave'] -ne '1') { Send-Json $ctx @{ error = 'Forbidden' } 403; return }
        $sr = New-Object IO.StreamReader($req.InputStream, [Text.Encoding]::UTF8)
        $bodyText = $sr.ReadToEnd()
        $d = $null
        if ($bodyText.Trim()) { $d = $bodyText | ConvertFrom-Json }

        switch ($path) {
            '/api/clip' {
                $r = New-ClipJob $d 'page'
                if ($r.error) { Send-Json $ctx @{ error = $r.error } 400 } else { Send-Json $ctx @{ ok = $true; id = $r.id } }
            }
            '/api/open' {
                $f = $null
                if ($d -and $d.id) { $j = Find-Job ([string]$d.id); if ($j) { $i = 0; if ($null -ne $d.i) { $i = [int]$d.i }; $outs = @($j.outputs); if ($i -lt $outs.Count) { $f = $outs[$i] } } }
                if ($f -and (Test-Path -LiteralPath $f)) { Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"{0}"' -f $f) }
                else {
                    $dir = [string]$script:S['OutDir']
                    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
                    Start-Process -FilePath 'explorer.exe' -ArgumentList ('"{0}"' -f $dir)
                }
                Send-Json $ctx @{ ok = $true }
            }
            '/api/retry' {
                $j = Find-Job ([string]$d.id)
                if ($j -and $j.status -eq 'error') { $j.status = 'queued'; $j.stage = 'Waiting'; $j.error = ''; $j.progress = 0; $j['localFile'] = ''; $j['lookedUp'] = $false; Save-Jobs }
                Send-Json $ctx @{ ok = $true }
            }
            '/api/remove' {
                $j = Find-Job ([string]$d.id)
                if ($j) {
                    if ($j.status -eq 'running') { Stop-Clip $j; $j.error = 'Cancelled'; Finish-DriveJob $j $false }
                    elseif ($j.status -eq 'queued') { $j.error = 'Cancelled'; Finish-DriveJob $j $false }
                    $script:Jobs.Remove($j); Save-Jobs
                }
                Send-Json $ctx @{ ok = $true }
            }
            '/api/settings' {
                if ($d.OutDir) { $script:S['OutDir'] = [string]$d.OutDir }
                if ($null -ne $d.QueueDir) { $script:S['QueueDir'] = [string]$d.QueueDir }
                if ($null -ne $d.Cookies) { $script:S['Cookies'] = [string]$d.Cookies }
                if ($null -ne $d.UseLocal) { $script:S['UseLocal'] = [bool]$d.UseLocal }
                if ($null -ne $d.LocalDirs) { $script:S['LocalDirs'] = @(@($d.LocalDirs) | ForEach-Object { ([string]$_).Trim().Trim('"') } | Where-Object { $_ }); $script:LocalIndex = $null }
                if ($d.Formats) { $script:S['Formats'] = @($d.Formats) }
                if ($d.Mode -eq 'fit' -or $d.Mode -eq 'crop') { $script:S['Mode'] = [string]$d.Mode }
                if ($null -ne $d.AutoStart) { $script:S['AutoStart'] = [bool]$d.AutoStart; Set-Startup ([bool]$d.AutoStart) }
                Save-Settings
                Send-Json $ctx @{ ok = $true }
            }
            '/api/update-tools' { Update-Tools $true; Send-Json $ctx @{ ok = $true } }
            '/api/connect' {
                $srv = ([string]$d.server).Trim().TrimEnd('/')
                $key = ([string]$d.key).Trim()
                if ($srv -notmatch '^https://[A-Za-z0-9-]+\.upstash\.io$' -or $key -notmatch '^[A-Za-z0-9_=-]{20,}$') { Send-Json $ctx @{ error = 'That connect link looks wrong. Open it again from the web app Settings.' } 400; break }
                $script:S['Server'] = $srv; $script:S['WorkerKey'] = $key
                Save-Settings
                $script:RemoteState = 'Connecting...'; $script:NextPoll = Get-Date
                Send-Json $ctx @{ ok = $true }
            }
            '/api/disconnect' {
                $script:S['Server'] = ''; $script:S['WorkerKey'] = ''
                Save-Settings
                Send-Json $ctx @{ ok = $true }
            }
            default { Send-Json $ctx @{ error = 'Not found' } 404 }
        }
    } catch {
        Write-Log "request ${path}: $_"
        Send-Json $ctx @{ error = "$_" } 500
    }
}

$script:Listener = New-Object System.Net.HttpListener
$script:Listener.Prefixes.Add($BaseUrl)
$script:Ctx = $null
try {
    $script:Listener.Start()
    $script:Ctx = $script:Listener.GetContextAsync()
} catch {
    Write-Log "listener: $_"
}
function Pump-Http {
    if (-not $script:Ctx) { return }
    $n = 0
    while ($script:Ctx -and $script:Ctx.IsCompleted -and $n -lt 20) {
        $n++
        $c = $null
        try { $c = $script:Ctx.Result } catch { Write-Log "listener result: $_" }
        try { $script:Ctx = $script:Listener.GetContextAsync() } catch { $script:Ctx = $null; Write-Log "listener restart: $_" }
        if ($c) { Handle-Request $c }
    }
}

# ---------------------------------------------------------------- launcher + startup (no console window)
# The logo: a play button with a bite out of it (the same shape as the web page's tab icon).
function New-AppIcon {
    try {
        $bmp = New-Object System.Drawing.Bitmap 64, 64
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        $g.SmoothingMode = 'AntiAlias'
        $g.Clear([System.Drawing.Color]::Transparent)
        $gp = New-Object System.Drawing.Drawing2D.GraphicsPath
        $gp.AddArc([single]5.05, [single]2.81, [single]12.35, [single]12.35, [single]180, [single]120)
        $gp.AddArc([single]44.92, [single]25.82, [single]12.35, [single]12.35, [single]300, [single]120)
        $gp.AddArc([single]5.05, [single]48.84, [single]12.35, [single]12.35, [single]60, [single]120)
        $gp.CloseFigure()
        $g.FillPath((New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 225, 29, 72))), $gp)
        $g.CompositingMode = [System.Drawing.Drawing2D.CompositingMode]::SourceCopy
        $g.FillEllipse([System.Drawing.Brushes]::Transparent, [single]24.73, [single]2.48, [single]24.70, [single]24.70)
        $g.Dispose()
        return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
    } catch { return [System.Drawing.SystemIcons]::Application }
}
$icon = New-AppIcon

function Ensure-Launcher {
    $vbs = @'
' Crave Clipper silent launcher - starts CraveClipper.ps1 with no console window.
Set sh = CreateObject("WScript.Shell")
dir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
args = ""
For Each a In WScript.Arguments
    args = args & " " & a
Next
sh.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & dir & "\CraveClipper.ps1""" & args, 0, False
'@
    $vbs = $vbs -replace "`r?`n", "`r`n"
    try {
        $cur = ''
        if (Test-Path -LiteralPath $LauncherPath) { $cur = [IO.File]::ReadAllText($LauncherPath) }
        if ($cur -ne $vbs) { [IO.File]::WriteAllText($LauncherPath, $vbs, [Text.Encoding]::ASCII) }
    } catch { Write-Log "launcher: $_" }
    try {
        $lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Crave Clipper.lnk'
        $sh = New-Object -ComObject WScript.Shell
        $s = $sh.CreateShortcut($lnk)
        $s.TargetPath = Join-Path $env:WINDIR 'System32\wscript.exe'
        $s.Arguments = '"{0}"' -f $LauncherPath
        $s.WorkingDirectory = $AppDir
        $ico = Join-Path $AppDir 'CraveClipper.ico'
        try { $fs = [IO.File]::Create($ico); $icon.Save($fs); $fs.Close(); $s.IconLocation = $ico } catch {}
        $s.Save()
    } catch { Write-Log "shortcut: $_" }
}
function Set-Startup([bool]$on) {
    try {
        if ($on) { Set-ItemProperty -Path $RunKey -Name 'CraveClipper' -Value ('"{0}" "{1}" -Background' -f (Join-Path $env:WINDIR 'System32\wscript.exe'), $LauncherPath) }
        else { Remove-ItemProperty -Path $RunKey -Name 'CraveClipper' -ErrorAction SilentlyContinue }
    } catch { Write-Log "startup: $_" }
}
Ensure-Launcher
Set-Startup ([bool]$script:S['AutoStart'])   # off also clears the entry older versions added

# ---------------------------------------------------------------- tray
$script:tray = New-Object System.Windows.Forms.NotifyIcon
$script:tray.Icon = $icon
$script:tray.Text = $App
$script:tray.Visible = $true
$script:LastDoneFile = $null

# open=1: once this PC is linked, the page goes straight to the web app (one place for everything)
function Open-Page { Start-Process ($BaseUrl + '?open=1') }
function Open-Clips {
    $dir = [string]$script:S['OutDir']
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Start-Process -FilePath 'explorer.exe' -ArgumentList ('"{0}"' -f $dir)
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
[void]$menu.Items.Add('Open the web app', $null, { Start-Process $WebUrl })
[void]$menu.Items.Add('PC settings', $null, { Start-Process $BaseUrl })
[void]$menu.Items.Add('Open clips folder', $null, { Open-Clips })
[void]$menu.Items.Add('Open Drive queue folder', $null, { $q = Get-QueueDirs; if ($q) { Start-Process -FilePath 'explorer.exe' -ArgumentList ('"{0}"' -f $q.Root) } else { [void][System.Windows.Forms.MessageBox]::Show("Google Drive for desktop wasn't found. Install it, or set the folder in Settings.", $App) } })
[void]$menu.Items.Add('Update yt-dlp now', $null, { Update-Tools $true })
[void]$menu.Items.Add('Check for updates', $null, { Invoke-UpdateCheck $true })
[void]$menu.Items.Add('-')
[void]$menu.Items.Add('Exit', $null, { Exit-App })
$script:tray.ContextMenuStrip = $menu
$script:tray.Add_DoubleClick({ Open-Page })
$script:tray.Add_BalloonTipClicked({
    if ($script:LastDoneFile -and (Test-Path -LiteralPath $script:LastDoneFile)) { Start-Process -FilePath 'explorer.exe' -ArgumentList ('/select,"{0}"' -f $script:LastDoneFile) } else { Open-Page }
})

$script:AppContext = New-Object System.Windows.Forms.ApplicationContext
function Stop-Everything {
    try { $timer.Stop(); $updTimer.Stop() } catch {}
    try { $script:Listener.Stop(); $script:Listener.Close() } catch {}
    $script:tray.Visible = $false
    try { $mutex.ReleaseMutex(); $mutex.Dispose() } catch {}
}
function Exit-App {
    foreach ($j in $script:Jobs) { if ($j.status -eq 'running') { Stop-Clip $j; $j.status = 'queued'; $j.stage = 'Waiting' } }
    foreach ($p in $script:Preps) { Stop-Clip $p }
    Save-Jobs
    Stop-Everything
    $script:AppContext.ExitThread()
}

# ---------------------------------------------------------------- self-update from GitHub
function Invoke-UpdateCheck([bool]$manual = $false) {
    try {
        if (-not $manual -and ($script:Preps.Count -or $script:Sends.Count)) { return }
        foreach ($j in $script:Jobs) { if ($j.status -eq 'running') { if ($manual) { $script:tray.ShowBalloonTip(3000, $App, 'Finishing a clip first. Try again in a moment.', [System.Windows.Forms.ToolTipIcon]::Info) }; return } }
        [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
        $r = Invoke-WebRequest -Uri ('{0}?t={1}' -f $UpdateUrl, [DateTime]::UtcNow.Ticks) -UseBasicParsing -TimeoutSec 20
        $code = [string]$r.Content
        $m = [regex]::Match($code, "(?m)^\`$Version\s*=\s*'(?<v>[\d.]+)'")
        if (-not $m.Success) { throw 'No version found in the GitHub copy.' }
        $remote = [version]$m.Groups['v'].Value
        if ($remote -le [version]$Version) {
            if ($manual) { $script:tray.ShowBalloonTip(3000, $App, "You have the latest version (v$Version).", [System.Windows.Forms.ToolTipIcon]::Info) }
            return
        }
        $errs = $null
        [void][System.Management.Automation.PSParser]::Tokenize($code, [ref]$errs)
        if ($errs.Count -gt 0 -or $code -notmatch "\`$App\s*=\s*'Crave Clipper'") { throw 'The GitHub copy looks broken, skipped it.' }
        $tmp = "$PSCommandPath.new"
        [IO.File]::WriteAllText($tmp, $code, (New-Object Text.UTF8Encoding $true))
        Copy-Item -LiteralPath $PSCommandPath -Destination "$PSCommandPath.old" -Force
        Move-Item -LiteralPath $tmp -Destination $PSCommandPath -Force
        Write-Log "updated $Version -> $remote"
        $script:tray.ShowBalloonTip(3000, $App, "Updated to v$remote. Restarting...", [System.Windows.Forms.ToolTipIcon]::Info)
        Start-Sleep -Seconds 2
        Save-Jobs
        Stop-Everything
        Ensure-Launcher
        Start-Process -FilePath (Join-Path $env:WINDIR 'System32\wscript.exe') -ArgumentList ('"{0}" -Background' -f $LauncherPath)
        $script:AppContext.ExitThread()
    } catch {
        Write-Log "update: $_"
        if ($manual) { [void][System.Windows.Forms.MessageBox]::Show("Couldn't check for updates.`n`n$_", $App) }
    }
}

# ---------------------------------------------------------------- main loop
Load-Jobs
if (-not $script:Ready) { Start-Setup }
if (-not $script:Ctx) {
    $script:tray.ShowBalloonTip(6000, $App, "Port $Port is busy, so the clipping page can't open. Restart the PC or close whatever is using it.", [System.Windows.Forms.ToolTipIcon]::Error)
}

$script:Tick = 0
$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 250
$timer.Add_Tick({
    try {
        Pump-Http
        Poll-Remote
        Pump-Sends
        $script:Tick++
        if ($script:Tick % 4 -eq 0) { Update-Jobs; Update-Preps; Check-Setup }
        if ($script:Tick % 20 -eq 0) { Poll-Queue }
        if ($script:Tick % 14400 -eq 0) { Update-Tools $false }
    } catch { Write-Log "tick: $_" }
})
$timer.Start()

$updTimer = New-Object System.Windows.Forms.Timer
$updTimer.Interval = 20000
$updTimer.Add_Tick({
    $updTimer.Interval = 30 * 60 * 1000   # new versions arrive within half an hour
    Invoke-UpdateCheck $false
    Update-Tools $false
})
$updTimer.Start()

if (-not $Background) { Open-Page }

try {
    [System.Windows.Forms.Application]::Run($script:AppContext)
} finally {
    try { $script:tray.Visible = $false } catch {}
    try { $mutex.ReleaseMutex() } catch {}
}
