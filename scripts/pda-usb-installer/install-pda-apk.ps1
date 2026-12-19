param(
    [string]$RootDir = "",
    [switch]$Force,
    [switch]$OfflineOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

# Enforce UTF-8 output and TLS 1.2 for Windows PowerShell 5.1
try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {}
try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch {}

# Locked official identity & trusted hosts (defense-in-depth)
$LOCKED_APPID = "__UNI__756A841"
$LOCKED_PACKAGE = "uni.app.UNI756A841"
$LOCKED_PLATFORM = "android"
$LOCKED_SIGNING_SHA256 = "ba03517b257135aa6195a6d0011b307c4b69fe05871220e7ab2cc2fbcd386bb0"
$TRUSTED_BASES = @(
    "https://env-00jxuffegf2n-static.normal.cloudstatic.cn/pda-updates",
    "https://xintuonengyuan.com/pda-updates"
)
$MANIFEST_NAME = "apk-latest.json"

if ([string]::IsNullOrWhiteSpace($RootDir)) {
    $RootDir = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$RootDir = $RootDir.TrimEnd('\', '/')

$AdbPath = Join-Path $RootDir "tools\platform-tools\adb.exe"
$CacheDir = Join-Path $RootDir "cache"
$LogsDir = Join-Path $RootDir "logs"
$LocalBaselinePath = Join-Path $RootDir "baseline.json"

function Write-Section([string]$Title) {
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Cyan
    Write-Host "  $Title" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor Cyan
}

function Write-Info([string]$Msg) {
    Write-Host "[信息] $Msg" -ForegroundColor White
}

function Write-Ok([string]$Msg) {
    Write-Host "[通过] $Msg" -ForegroundColor Green
}

function Write-Warn([string]$Msg) {
    Write-Host "[提示] $Msg" -ForegroundColor Yellow
}

function Write-Err([string]$Msg) {
    Write-Host "[错误] $Msg" -ForegroundColor Red
}

function Read-Utf8Json([string]$Path) {
    $raw = [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
    return ($raw | ConvertFrom-Json)
}

function Write-Utf8Text([string]$Path, [string]$Text) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $utf8NoBom)
}

function Compare-SemVer([string]$A, [string]$B) {
    if ($A -notmatch '^\d+\.\d+\.\d+$' -or $B -notmatch '^\d+\.\d+\.\d+$') {
        throw "版本号格式不合法：$A / $B"
    }
    $xa = $A.Split('.') | ForEach-Object { [int]$_ }
    $xb = $B.Split('.') | ForEach-Object { [int]$_ }
    for ($i = 0; $i -lt 3; $i++) {
        if ($xa[$i] -ne $xb[$i]) {
            if ($xa[$i] -gt $xb[$i]) { return 1 } else { return -1 }
        }
    }
    return 0
}

function Invoke-HttpGetString([string]$Url, [int]$TimeoutMs = 15000) {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = "GET"
    $req.Timeout = $TimeoutMs
    $req.ReadWriteTimeout = $TimeoutMs
    $req.UserAgent = "Xintuo-PDA-USB-Installer/1.0"
    $req.Headers.Add("Cache-Control", "no-cache")
    $resp = $null
    $stream = $null
    $reader = $null
    try {
        $resp = $req.GetResponse()
        $stream = $resp.GetResponseStream()
        $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::UTF8)
        return $reader.ReadToEnd()
    } finally {
        if ($null -ne $reader) { $reader.Dispose() }
        if ($null -ne $stream) { $stream.Dispose() }
        if ($null -ne $resp) { $resp.Close() }
    }
}

function Invoke-HttpDownloadFile([string]$Url, [string]$DestPath, [int]$TimeoutMs = 120000) {
    $req = [System.Net.HttpWebRequest]::Create($Url)
    $req.Method = "GET"
    $req.Timeout = 20000
    $req.ReadWriteTimeout = $TimeoutMs
    $req.UserAgent = "Xintuo-PDA-USB-Installer/1.0"
    $req.Headers.Add("Cache-Control", "no-cache")
    $resp = $null
    $inStream = $null
    $outStream = $null
    try {
        $resp = $req.GetResponse()
        $inStream = $resp.GetResponseStream()
        $outStream = [System.IO.File]::Create($DestPath)
        $buffer = New-Object byte[] 65536
        while (($read = $inStream.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $outStream.Write($buffer, 0, $read)
        }
        $outStream.Flush()
    } finally {
        if ($null -ne $outStream) { $outStream.Dispose() }
        if ($null -ne $inStream) { $inStream.Dispose() }
        if ($null -ne $resp) { $resp.Close() }
    }
}

function Test-Manifest([object]$Meta) {
    if ($null -eq $Meta) { throw "基线清单为空" }
    if ([int]$Meta.schema -ne 1) { throw "不支持的清单 schema：$($Meta.schema)" }
    if ([string]$Meta.appid -ne $LOCKED_APPID) { throw "清单 appid 不匹配：$($Meta.appid)" }
    if ([string]$Meta.packageName -ne $LOCKED_PACKAGE) { throw "清单包名不匹配：$($Meta.packageName)" }
    if ([string]$Meta.platform -ne $LOCKED_PLATFORM) { throw "清单平台不匹配：$($Meta.platform)" }
    if ([string]$Meta.signingCertSha256 -ne $LOCKED_SIGNING_SHA256) {
        throw "清单签名指纹与官方正式签名不一致，已拒绝安装"
    }
    if ([string]$Meta.versionName -notmatch '^\d+\.\d+\.\d+$') {
        throw "清单 versionName 格式非法：$($Meta.versionName)"
    }
    $vc = [int]$Meta.versionCode
    if ($vc -le 0) { throw "清单 versionCode 非法：$($Meta.versionCode)" }
    if ([string]$Meta.file -notmatch '^[A-Za-z0-9._-]+\.apk$') {
        throw "清单文件名包含非法字符：$($Meta.file)"
    }
    $size = [int64]$Meta.size
    if ($size -le 0 -or $size -gt (200L * 1024L * 1024L)) {
        throw "清单文件大小异常：$($Meta.size)"
    }
    if ([string]$Meta.sha256 -notmatch '^[a-f0-9]{64}$') {
        throw "清单 SHA-256 格式非法：$($Meta.sha256)"
    }
    return $Meta
}

function Test-ApkFile([string]$FilePath, [int64]$ExpectedSize, [string]$ExpectedSha256) {
    if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) {
        return @{ ok = $false; reason = "文件不存在" }
    }
    $item = Get-Item -LiteralPath $FilePath
    if ([int64]$item.Length -ne $ExpectedSize) {
        return @{ ok = $false; reason = "大小不匹配（实际 $($item.Length) 字节，期望 $ExpectedSize 字节）" }
    }
    $actualHash = (Get-FileHash -LiteralPath $FilePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $ExpectedSha256.ToLowerInvariant()) {
        return @{ ok = $false; reason = "SHA-256 校验失败" }
    }
    return @{ ok = $true; reason = "OK"; sha256 = $actualHash; size = [int64]$item.Length }
}

function Fetch-RemoteManifest() {
    $ts = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $errors = @()
    foreach ($base in $TRUSTED_BASES) {
        $url = "${base}/${MANIFEST_NAME}?t=${ts}"
        Write-Info "检查云端最新底包基线：$base/$MANIFEST_NAME"
        try {
            $jsonText = Invoke-HttpGetString $url 15000
            $meta = $jsonText | ConvertFrom-Json
            $validated = Test-Manifest $meta
            Write-Ok "已取得云端最新底包基线：$($validated.versionName) ($($validated.versionCode))"
            return @{ meta = $validated; baseUrl = $base; source = "cloud" }
        } catch {
            $errors += "$base -> $($_.Exception.Message)"
        }
    }
    return @{ meta = $null; errors = $errors; source = "failed" }
}

function Download-VerifiedApk([object]$Meta, [string]$PreferredBase, [string]$TargetPath) {
    $orderedBases = @($PreferredBase) + ($TRUSTED_BASES | Where-Object { $_ -ne $PreferredBase })
    $partPath = "$TargetPath.part"
    $lastError = ""
    foreach ($base in $orderedBases) {
        if ([string]::IsNullOrWhiteSpace($base)) { continue }
        $url = "$base/$($Meta.file)?t=$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
        Write-Info "正在从云端下载底包：$($Meta.file)（约 $([Math]::Round([double]$Meta.size / 1MB, 2)) MB）..."
        try {
            if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force }
            Invoke-HttpDownloadFile $url $partPath 120000

            $check = Test-ApkFile $partPath ([int64]$Meta.size) ([string]$Meta.sha256)
            if (-not $check.ok) {
                Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue
                throw "下载文件校验失败：$($check.reason)"
            }
            if (Test-Path -LiteralPath $TargetPath) { Remove-Item -LiteralPath $TargetPath -Force }
            Move-Item -LiteralPath $partPath -Destination $TargetPath -Force
            Write-Ok "下载并校验通过：$TargetPath"
            return $true
        } catch {
            $lastError = "$base -> $($_.Exception.Message)"
            Write-Warn "下载失败，尝试备用线路：$lastError"
            if (Test-Path -LiteralPath $partPath) { Remove-Item -LiteralPath $partPath -Force -ErrorAction SilentlyContinue }
        }
    }
    throw "云端下载底包失败：$lastError"
}

function Invoke-Adb([string[]]$ArgsList, [int]$TimeoutSec = 180) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $AdbPath
    $escaped = $ArgsList | ForEach-Object {
        if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ }
    }
    $psi.Arguments = ($escaped -join ' ')
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    [void]$proc.Start()

    $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
    $stderrTask = $proc.StandardError.ReadToEndAsync()

    if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
        try { $proc.Kill() } catch {}
        throw "adb 命令超时（${TimeoutSec}秒）：$($psi.Arguments)"
    }
    $proc.WaitForExit()

    return @{
        exitCode = $proc.ExitCode
        stdout   = $stdoutTask.GetAwaiter().GetResult()
        stderr   = $stderrTask.GetAwaiter().GetResult()
    }
}

function Get-ConnectedDevices() {
    $res = Invoke-Adb @("devices", "-l") 30
    if ($res.exitCode -ne 0) {
        throw "adb devices 执行失败：$($res.stderr)"
    }
    $list = @()
    $lines = $res.stdout -split "`r?`n"
    foreach ($line in $lines) {
        $trim = $line.Trim()
        if ([string]::IsNullOrWhiteSpace($trim)) { continue }
        if ($trim.StartsWith("List of devices")) { continue }
        if ($trim.StartsWith("*")) { continue }
        if ($trim -match '^(\S+)\s+(\S+)(.*)$') {
            $serial = $Matches[1]
            $state = $Matches[2]
            $rest = $Matches[3]
            $model = ""
            if ($rest -match 'model:(\S+)') { $model = $Matches[1] }
            $list += [PSCustomObject]@{
                serial = $serial
                state  = $state
                model  = $model
                raw    = $trim
            }
        }
    }
    return $list
}

function Show-UsbTroubleshoot() {
    Write-Warn "未检测到可用的 Android 设备，请逐项检查："
    Write-Host "  1. 确认使用的是【可传数据】的 USB 数据线（部分充电线不能传数据）；"
    Write-Host "  2. 手机/PDA 已开启【开发者选项】→【USB 调试】；"
    Write-Host "  3. 手机下拉通知栏，将 USB 用途切换为【传输文件 (MTP)】；"
    try {
        if (Get-Command Get-PnpDevice -ErrorAction SilentlyContinue) {
            $problemDevs = @(Get-PnpDevice -ErrorAction SilentlyContinue | Where-Object {
                $_.Status -ne "OK" -and ($_.FriendlyName -match 'Android|ADB|Composite|PDA|Urovo|Qualcomm|MTK|MediaTek')
            })
            if ($problemDevs.Count -gt 0) {
                Write-Warn "  4. 检测到 Windows 设备管理器存在异常设备（缺少 USB 驱动）："
                foreach ($d in $problemDevs) {
                    Write-Host "     - $($d.FriendlyName) [$($d.Status)]" -ForegroundColor Yellow
                }
                Write-Host "     请先为这台 Windows 安装对应手机/PDA 厂家的 USB/ADB 驱动后再试。"
                return
            }
        }
    } catch {}
    Write-Host "  4. 若设备管理器中出现带黄色感叹号的 Android 设备，请先安装对应厂家 USB 驱动。"
}

function Get-InstalledPackageInfo([string]$Serial) {
    $res = Invoke-Adb @("-s", $Serial, "shell", "dumpsys", "package", $LOCKED_PACKAGE) 30
    $text = $res.stdout
    $pkgHeader = "Package [$LOCKED_PACKAGE]"
    if ($res.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace($text)) {
        return @{ installed = $false; versionName = ""; versionCode = 0; firstInstallTime = ""; lastUpdateTime = "" }
    }
    $startIdx = $text.IndexOf($pkgHeader)
    if ($startIdx -lt 0) {
        return @{ installed = $false; versionName = ""; versionCode = 0; firstInstallTime = ""; lastUpdateTime = "" }
    }
    $section = $text.Substring($startIdx)
    $nextPkgIdx = $section.IndexOf("`n  Package [", 10)
    if ($nextPkgIdx -gt 0) {
        $section = $section.Substring(0, $nextPkgIdx)
    }

    $vn = ""
    $vc = 0
    $fit = ""
    $lut = ""
    if ($section -match 'versionCode=(\d+)') { $vc = [int]$Matches[1] }
    if ($section -match 'versionName=([^\r\n\s]+)') { $vn = $Matches[1].Trim() }
    if ($section -match 'firstInstallTime=([^\r\n]+)') { $fit = $Matches[1].Trim() }
    if ($section -match 'lastUpdateTime=([^\r\n]+)') { $lut = $Matches[1].Trim() }
    return @{
        installed        = $true
        versionName      = $vn
        versionCode      = $vc
        firstInstallTime = $fit
        lastUpdateTime   = $lut
    }
}

function Get-DeviceProps([string]$Serial) {
    $brand = (Invoke-Adb @("-s", $Serial, "shell", "getprop", "ro.product.brand") 15).stdout.Trim()
    $model = (Invoke-Adb @("-s", $Serial, "shell", "getprop", "ro.product.model") 15).stdout.Trim()
    $androidVer = (Invoke-Adb @("-s", $Serial, "shell", "getprop", "ro.build.version.release") 15).stdout.Trim()
    return @{ brand = $brand; model = $model; androidVersion = $androidVer }
}

function Save-InstallReceipt([hashtable]$Record) {
    try {
        if (-not (Test-Path -LiteralPath $LogsDir)) {
            [void](New-Item -ItemType Directory -Path $LogsDir -Force)
        }
        $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
        $safeSerial = ($Record.serial -replace '[^A-Za-z0-9._-]', '_')
        $file = Join-Path $LogsDir "install-$stamp-$safeSerial.json"
        $json = $Record | ConvertTo-Json -Depth 6
        Write-Utf8Text $file $json
        Write-Info "安装回执已保存：$file"
    } catch {
        Write-Warn "保存本地回执失败（不影响安装结果）：$($_.Exception.Message)"
    }
}

# ==============================================================================
# Main Flow
# ==============================================================================
try {
    Write-Section "新拓能源 Android 手机 / PDA 底包 USB 安装工具"

    if (-not (Test-Path -LiteralPath $AdbPath -PathType Leaf)) {
        throw "未找到内置 adb.exe：$AdbPath`n请确保完整解压便携包，不要单独移动 .bat 文件。"
    }
    if (-not (Test-Path -LiteralPath $CacheDir)) {
        [void](New-Item -ItemType Directory -Path $CacheDir -Force)
    }

    # 1. Resolve target baseline manifest (cloud first, offline cache fallback with confirmation)
    $targetMeta = $null
    $resolvedSource = ""
    $preferredBase = ""
    $fromCloud = $false

    if (-not $OfflineOnly) {
        $remote = Fetch-RemoteManifest
        if ($remote.source -eq "cloud") {
            $targetMeta = $remote.meta
            $resolvedSource = "cloud ($($remote.baseUrl))"
            $preferredBase = $remote.baseUrl
            $fromCloud = $true
        } else {
            Write-Warn "未能连接云端获取最新底包清单："
            foreach ($e in $remote.errors) { Write-Host "  - $e" -ForegroundColor DarkYellow }
        }
    }

    if ($null -eq $targetMeta) {
        if (-not (Test-Path -LiteralPath $LocalBaselinePath -PathType Leaf)) {
            throw "既无法连接云端，本地也缺少 baseline.json，无法继续安装。"
        }
        $localMeta = Test-Manifest (Read-Utf8Json $LocalBaselinePath)
        Write-Warn "当前处于离线/断网状态，无法确认云端是否有更新底包。"
        Write-Warn "本地缓存底包版本：$($localMeta.versionName) ($($localMeta.versionCode)) - $($localMeta.file)"
        $ans = Read-Host "是否仍使用本地缓存的 $($localMeta.versionName) 继续安装？输入 Y 确认，其他键取消"
        if ($ans.Trim().ToUpperInvariant() -ne "Y") {
            Write-Info "已取消安装。"
            exit 0
        }
        $targetMeta = $localMeta
        $resolvedSource = "offline-cache"
    }

    # 2. Prepare & verify target APK in local cache BEFORE updating local baseline.json
    $targetApkPath = Join-Path $CacheDir $targetMeta.file
    $check = Test-ApkFile $targetApkPath ([int64]$targetMeta.size) ([string]$targetMeta.sha256)
    if ($check.ok) {
        Write-Ok "本地缓存命中且 SHA-256 校验通过：$($targetMeta.file)"
    } else {
        if (-not $fromCloud) {
            throw "离线模式无法下载，且本地缓存 APK 校验失败（$($check.reason)）：$targetApkPath"
        }
        Write-Info "本地缓存未命中（$($check.reason)），准备从云端拉取新版底包..."
        [void](Download-VerifiedApk $targetMeta $preferredBase $targetApkPath)
    }

    # Only persist local baseline.json AFTER target APK is verified in cache (atomic cache consistency)
    if ($fromCloud) {
        try {
            Write-Utf8Text $LocalBaselinePath ($targetMeta | ConvertTo-Json -Depth 6)
        } catch {}
    }

    # 3. Ensure adb server & detect USB devices
    Write-Section "检测 USB 连接的 Android 手机 / PDA"
    [void](Invoke-Adb @("start-server") 30)

    $selectedDevice = $null
    while ($null -eq $selectedDevice) {
        $devices = @(Get-ConnectedDevices)
        $ready = @($devices | Where-Object { $_.state -eq "device" })
        $unauth = @($devices | Where-Object { $_.state -eq "unauthorized" })

        if ($ready.Count -eq 1 -and $unauth.Count -eq 0) {
            $selectedDevice = $ready[0]
            break
        }
        if ($ready.Count -gt 1) {
            Write-Warn "检测到多台已连接的 Android 设备，为防误刷，请选择目标设备："
            for ($i = 0; $i -lt $ready.Count; $i++) {
                Write-Host "  [$($i + 1)] $($ready[$i].serial)  型号：$($ready[$i].model)"
            }
            $pick = Read-Host "请输入序号（1-$($ready.Count)），直接回车重新扫描，输入 Q 取消"
            if ($pick.Trim().ToUpperInvariant() -eq "Q") { Write-Info "已取消。"; exit 0 }
            $idx = 0
            if ([int]::TryParse($pick.Trim(), [ref]$idx) -and $idx -ge 1 -and $idx -le $ready.Count) {
                $selectedDevice = $ready[$idx - 1]
                break
            }
            continue
        }
        if ($unauth.Count -gt 0) {
            Write-Warn "设备已接入但尚未授权 USB 调试（$($unauth[0].serial)）。"
            Write-Host "请在手机屏幕上勾选【一律允许使用这台计算机进行调试】并点击【允许】。"
            $retry = Read-Host "在手机点完“允许”后按回车重试，输入 Q 取消"
            if ($retry.Trim().ToUpperInvariant() -eq "Q") { Write-Info "已取消。"; exit 0 }
            continue
        }

        Show-UsbTroubleshoot
        $retry = Read-Host "连接好手机并开启 USB 调试后按回车重新检测，输入 Q 取消"
        if ($retry.Trim().ToUpperInvariant() -eq "Q") { Write-Info "已取消。"; exit 0 }
    }

    $serial = $selectedDevice.serial
    $props = Get-DeviceProps $serial
    $beforePkg = Get-InstalledPackageInfo $serial

    Write-Section "安装前核对（请确认以下信息）"
    Write-Host "  目标设备：$($props.brand) $($props.model)（Android $($props.androidVersion)）"
    Write-Host "  设备序列号：$serial"
    if ($beforePkg.installed) {
        Write-Host "  手机当前底包：$($beforePkg.versionName) (versionCode=$($beforePkg.versionCode))"
        Write-Host "  首次安装时间：$($beforePkg.firstInstallTime)"
    } else {
        Write-Host "  手机当前底包：未安装（首次装机）"
    }
    Write-Host "  准备安装底包：$($targetMeta.versionName) (versionCode=$($targetMeta.versionCode))"
    Write-Host "  基线来源：$resolvedSource"
    Write-Host "  安装方式：保留数据覆盖安装（adb install -r，绝不卸载原 App）"
    if (-not [string]::IsNullOrWhiteSpace([string]$targetMeta.notes)) {
        Write-Host "  版本说明：$($targetMeta.notes)"
    }

    # 4. Prevent downgrade or unnecessary reinstall (check both versionCode and SemVer)
    if ($beforePkg.installed -and (-not $Force)) {
        $alreadyAtLeastTarget = ($beforePkg.versionCode -ge [int]$targetMeta.versionCode)
        if (-not $alreadyAtLeastTarget -and ($beforePkg.versionName -match '^\d+\.\d+\.\d+$')) {
            if ((Compare-SemVer $beforePkg.versionName ([string]$targetMeta.versionName)) -ge 0) {
                $alreadyAtLeastTarget = $true
            }
        }
        if ($alreadyAtLeastTarget) {
            Write-Host ""
            Write-Ok "当前手机底包（$($beforePkg.versionName) / $($beforePkg.versionCode)）已满足或高于基线要求（$($targetMeta.versionName) / $($targetMeta.versionCode)），无需重装 APK！"
            Write-Host "请直接拔下数据线，在手机上打开【新拓能源】→ 首页点【检查更新】热更至最新资源版。" -ForegroundColor Green
            Save-InstallReceipt @{
                timestamp  = (Get-Date).ToString("o")
                result     = "skipped_up_to_date"
                serial     = $serial
                device     = $props
                source     = $resolvedSource
                before     = $beforePkg
                target     = @{ versionName = $targetMeta.versionName; versionCode = $targetMeta.versionCode; sha256 = $targetMeta.sha256 }
            }
            exit 0
        }
    }

    Write-Host ""
    $confirm = Read-Host "确认开始覆盖安装？直接按【回车】继续，输入 N 取消"
    if ($confirm.Trim().ToUpperInvariant() -eq "N") {
        Write-Info "已取消安装，手机未做任何修改。"
        exit 0
    }

    # 5. Execute adb install -r (never remove existing app automatically)
    Write-Section "正在安装底包，请勿拔下 USB 线"
    Write-Info "如手机屏幕弹出安装确认提示，请在手机上点击【继续安装】..."
    $installRes = Invoke-Adb @("-s", $serial, "install", "-r", $targetApkPath) 240
    $combinedOut = ($installRes.stdout + "`n" + $installRes.stderr).Trim()

    if ($installRes.exitCode -ne 0 -or $combinedOut -notmatch '(?m)^Success\b') {
        Write-Err "安装失败！adb 返回信息："
        Write-Host $combinedOut -ForegroundColor Red
        if ($combinedOut -match 'INSTALL_FAILED_UPDATE_INCOMPATIBLE') {
            Write-Warn "检测到签名不一致（手机上可能装过旧测试包）。为防止清空未提交草稿，本工具绝不自动卸载！"
            Write-Warn "请先打开手机确认所有销售/复秤草稿均已提交或妥善备份，再人工卸载旧测试包后重跑本工具。"
        } elseif ($combinedOut -match 'INSTALL_FAILED_USER_RESTRICTED') {
            Write-Warn "手机系统拦截了 USB 安装，请在手机【开发者选项】中打开【USB 安装】权限后重试。"
        }
        Save-InstallReceipt @{
            timestamp = (Get-Date).ToString("o")
            result    = "failed"
            serial    = $serial
            device    = $props
            source    = $resolvedSource
            before    = $beforePkg
            target    = @{ versionName = $targetMeta.versionName; versionCode = $targetMeta.versionCode; sha256 = $targetMeta.sha256 }
            adbOutput = $combinedOut
        }
        exit 1
    }

    # 6. Post-install readback verification
    Write-Section "装后回读核验"
    $afterPkg = Get-InstalledPackageInfo $serial
    if (-not $afterPkg.installed -or $afterPkg.versionCode -ne [int]$targetMeta.versionCode -or $afterPkg.versionName -ne [string]$targetMeta.versionName) {
        throw "装后回读版本不匹配！实际：$($afterPkg.versionName) ($($afterPkg.versionCode))，期望：$($targetMeta.versionName) ($($targetMeta.versionCode))"
    }
    Write-Ok "手机回读版本一致：$($afterPkg.versionName) (versionCode=$($afterPkg.versionCode))"

    if ($beforePkg.installed) {
        if ($beforePkg.firstInstallTime -eq $afterPkg.firstInstallTime) {
            Write-Ok "首次安装时间未变化（$($afterPkg.firstInstallTime)），确认保留原数据覆盖成功。"
        } else {
            Write-Warn "首次安装时间发生变化（原：$($beforePkg.firstInstallTime) -> 现：$($afterPkg.firstInstallTime)），请核对登录态与草稿。"
        }
    }

    Save-InstallReceipt @{
        timestamp = (Get-Date).ToString("o")
        result    = "success"
        serial    = $serial
        device    = $props
        source    = $resolvedSource
        before    = $beforePkg
        after     = $afterPkg
        target    = @{ versionName = $targetMeta.versionName; versionCode = $targetMeta.versionCode; file = $targetMeta.file; sha256 = $targetMeta.sha256 }
    }

    Write-Section "全部完成"
    Write-Ok "底包 $($targetMeta.versionName) 已安装成功！现在可以安全拔下 USB 线。"
    Write-Host "下一步：在手机上打开【新拓能源】→ 首页点击【检查更新】→ 自动热更至最新资源版。" -ForegroundColor Green
    exit 0
} catch {
    Write-Host ""
    Write-Err $_.Exception.Message
    exit 1
}
