#requires -Version 5.1
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$root = Split-Path -Parent $PSScriptRoot
$adb = Join-Path $PSScriptRoot 'platform-tools/adb.exe'
$apk = Join-Path $root 'Xintuo.apk'
$package = 'uni.app.UNI756A841'
$target = '@VERSION@'
$code = @CODE@
$hashes = @{
@HASHES@
}
$record = [ordered]@{time=(Get-Date -Format s); target=$target; result='stopped'; stage='文件校验'}
$exitCode = 1
$log = $null

function Invoke-Device([string[]]$Arguments, [int]$Seconds = 30) {
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo.FileName = $adb
    $p.StartInfo.WorkingDirectory = [IO.Path]::GetDirectoryName($apk)
    $p.StartInfo.Arguments = $Arguments -join ' '
    $p.StartInfo.UseShellExecute = $false
    $p.StartInfo.RedirectStandardOutput = $true
    $p.StartInfo.RedirectStandardError = $true
    try {
        [void]$p.Start()
        $out = $p.StandardOutput.ReadToEndAsync()
        $err = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit($Seconds * 1000)) {
            try { $p.Kill() } catch {}
            throw 'USB 操作超时。安装可能仍在进行，请先查看 PDA 上的版本。'
        }
        $stdout = $out.GetAwaiter().GetResult()
        $stderr = $err.GetAwaiter().GetResult()
        if ($p.ExitCode -ne 0) { throw "$stdout $stderr" }
        return ($stdout.Trim() -replace '\r+\n', "`n")
    } finally { $p.Dispose() }
}

function Read-Package {
    $text = Invoke-Device @('-s',$serial,'shell','dumpsys','package',$package)
    if (!$text.Contains("Package [$package]")) { throw '无法核实已装应用，请检查连接，勿卸载。' }
    $name = [regex]::Match($text,'(?m)^\s*versionName=(\d+\.\d+\.\d+)\s*$').Groups[1].Value
    $number = [regex]::Match($text,'\bversionCode=(\d+)').Groups[1].Value
    $first = [regex]::Match($text,'firstInstallTime=([^\r\n]+)').Groups[1].Value.Trim()
    if (!$name -or !$number -or !$first) { throw '无法完整读取版本及首次安装时间，停止操作。' }
    return @{version=$name; code=[long]$number; first=$first}
}

try {
    Write-Host "新拓能源 | USB 全量安装 | 随包版本 $target" -ForegroundColor Cyan
    $dir = Join-Path $root 'logs'
    [void][IO.Directory]::CreateDirectory($dir)
    $log = Join-Path $dir ("USB-{0:yyyyMMdd-HHmmss-fff}.json" -f (Get-Date))
    foreach ($file in $hashes.Keys) {
        $path = Join-Path $root $file
        if (!(Test-Path -LiteralPath $path -PathType Leaf)) { throw "缺少文件，请重新完整解压：$file" }
        $actual = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
        if ($actual -ne $hashes[$file]) { throw "文件异常，请重新完整解压：$file" }
    }
    $minSdk = @SDK@
    $expected = $hashes['Xintuo.apk']
    # OPTIONAL_AUTO_UPDATE
    $record.stage = 'USB 设备识别'
    Write-Host '正在检查 USB 连接，请解锁 PDA 并允许 USB 调试。'
    $list = Invoke-Device @('devices')
    $rows = @($list -split '\r?\n' | Where-Object { $_ -match '^\S+\s+' -and $_ -notmatch '^(List of devices|\*)' })
    if ($rows.Count -ne 1) { throw '请只连接一台 PDA。检查数据线、USB 调试和厂商 ADB 驱动。' }
    if ($rows[0] -match 'unauthorized') { throw '请解锁 PDA 并允许此电脑 USB 调试后重试。' }
    if ($rows[0] -notmatch '^([a-zA-Z0-9_][a-zA-Z0-9_.-]*)\s+device\s*$') { throw '设备离线或连接类型异常，请重新插入 USB 数据线。' }
    $serial = $Matches[1]
    if ((Invoke-Device @('-d','get-serialno')) -cne $serial) { throw '请通过 USB 连接一台实体设备。' }
    $record.stage = '检查设备和版本'
    $model = Invoke-Device @('-s',$serial,'shell','getprop','ro.product.model')
    $abis = Invoke-Device @('-s',$serial,'shell','getprop','ro.product.cpu.abilist')
    $sdk = Invoke-Device @('-s',$serial,'shell','getprop','ro.build.version.sdk')
    if (($abis -split ',') -notcontains 'arm64-v8a' -or [int]$sdk -lt $minSdk) { throw '此安装包需要支持 arm64-v8a 的 Android 设备及兼容系统。' }
    $record.model = $model
    $packages = Invoke-Device @('-s',$serial,'shell','pm','list','packages')
    if ($packages -notmatch '(?m)^package:android\s*$') { throw '无法读取软件列表，请检查 USB 授权。' }
    $before = $null
    if (($packages -split '\r?\n') -contains "package:$package") {
        $before = Read-Package
        $record.before = $before
        Write-Host "设备 $model 当前底包 $($before.version)，目标 $target"
        Write-Host '底包版本与首页热更新版本可能不同。'
        if ($before.code -gt $code -or [version]$before.version -gt [version]$target) { throw '已有更高版本，禁止降级。' }
        if (($before.code -eq $code) -ne ($before.version -eq $target)) { throw '版本信息冲突，停止安装。' }
    } else { Write-Host "设备 $model 未检测到原应用，将首次安装。" }
    if ($before -and $before.code -eq $code) {
        $record.result = 'already_current'
        Write-Host '已是目标底包，跳过重复安装。'
    } else {
        $record.stage = '用户确认'
        Write-Host "请保存正在编辑的单据，退出新拓能源。若首页版本高于 $target 请取消。"
        if ((Read-Host '输入 Y 并回车确认保留数据安装，其他键取消') -ne 'Y') { throw '已取消，未执行安装。' }
        $record.stage = '覆盖安装'
        if ((Get-FileHash -LiteralPath $apk).Hash -ne $expected) { throw '安装文件发生变化。' }
        if ((Invoke-Device @('-d','get-serialno')) -cne $serial) { throw '设备连接已改变，请重新运行。' }
        Write-Host '安装中，请勿拔线。如 PDA 提示允许 USB 安装，请确认。'
        $result = Invoke-Device @('-s',$serial,'install','-r','Xintuo.apk') 240
        if ($result -notmatch '(?m)^Success\s*$') { throw "安装结果未确认：$result" }
        $record.stage = '安装后回读'
        $after = Read-Package
        $record.after = $after
        if ($after.version -ne $target -or $after.code -ne $code) { throw '安装版本回读不一致，请保留日志。' }
        if ($before -and $before.first -ne $after.first) { throw '首次安装时间发生变化，请暂停使用并核对数据。' }
        $record.result = 'apk_verified'
        Write-Host "已核实 APK $target 安装完成。" -ForegroundColor Green
    }
    Write-Host "可以拔线。打开新拓能源，核对首页版本 $target、原账号与草稿。无需点检查更新。"
    $exitCode = 0
} catch {
    $message = $_.Exception.Message
    if ($message -match 'UPDATE_INCOMPATIBLE|INCONSISTENT_CERTIFICATES') { $message = '签名冲突，请联系管理员核对原安装包。' }
    if ($message -match 'USER_RESTRICTED') { $message = '系统拒绝安装，请允许 USB 安装。' }
    if ($message -match 'INSUFFICIENT_STORAGE') { $message = '存储空间不足，请腾出空间后重试。' }
    $record.error = $message
    Write-Host "[$($record.stage)] $message" -ForegroundColor Red
    Write-Host '请勿卸载应用或清除应用数据。'
} finally {
    if ($log) {
        try {
            $record | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $log -Encoding UTF8
            Write-Host "日志：$log"
        } catch { Write-Warning '日志写入失败，请拍照保存本窗口。' }
    }
}
exit $exitCode
