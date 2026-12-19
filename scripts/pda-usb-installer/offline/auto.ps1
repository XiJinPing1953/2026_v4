function Get-OfficialFile([string]$Url, [string]$Destination, [long]$Limit) {
    $request = [Net.WebRequest]::Create($Url)
    $request.AllowAutoRedirect = $false
    $request.Timeout = if ($Destination) { 30000 } else { 7000 }
    $request.ReadWriteTimeout = $request.Timeout
    $response = $request.GetResponse()
    $data = $null
    try {
        if ([int]$response.StatusCode -ne 200 -or $response.ContentLength -gt $Limit) { throw '服务响应异常' }
        $stream = $response.GetResponseStream()
        if ($Destination) { $data = [IO.File]::Create($Destination) }
        else { $data = New-Object IO.MemoryStream }
        $buffer = New-Object byte[] 65536
        $watch = [Diagnostics.Stopwatch]::StartNew()
        while (($n = $stream.Read($buffer,0,$buffer.Length)) -gt 0) {
            if ($data.Length + $n -gt $Limit -or $watch.Elapsed.TotalSeconds -gt 300) { throw '下载超时或大小异常' }
            $data.Write($buffer,0,$n)
        }
        if (!$Destination) { return [Text.Encoding]::UTF8.GetString($data.ToArray()) }
    } finally {
        if ($data) { $data.Dispose() }
        $response.Close()
    }
}

function Read-Manifest([string]$Json) {
    $m = $Json | ConvertFrom-Json
    if ($m -isnot [PSCustomObject] -or $m.schema -ne 1 -or $m.appid -cne '__UNI__756A841' -or
        $m.platform -cne 'android' -or $m.packageName -cne $package -or $m.abi -cne 'arm64-v8a' -or
        $m.signingCertSha256 -cne 'ba03517b257135aa6195a6d0011b307c4b69fe05871220e7ab2cc2fbcd386bb0' -or
        $m.versionName -cnotmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}\z' -or
        $m.versionCode -notmatch '^[1-9][0-9]{0,9}\z' -or [long]$m.versionCode -gt 2100000000 -or
        $m.minSdk -notmatch '^[1-9][0-9]\z' -or $m.size -notmatch '^[1-9][0-9]{0,8}\z' -or
        [long]$m.size -gt 209715200 -or $m.sha256 -cnotmatch '^[a-f0-9]{64}\z' -or
        $m.file -cne "Xintuo-CRM-$($m.versionName)-$($m.versionCode).apk") { throw '完整包清单不符' }
    return $m
}

function Assert-Download($Meta,[string]$Path) {
    if ([IO.FileInfo]::new($Path).Length -ne [long]$Meta.size -or
        (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Meta.sha256) { throw 'APK 大小或 SHA-256 校验失败' }
}

function Select-Update {
    $cache = Join-Path $root 'cache'
    $best = @{version=$target; code=$code; sdk=$minSdk; hash=$expected; path=$apk; origin='随包缓存'}
    if ([IO.Directory]::Exists($cache)) {
        foreach ($dir in (Get-ChildItem -LiteralPath $cache -Directory)) {
            if ($dir.Name -notmatch '^apk-[a-f0-9]{32}$') { continue }
            try {
                $m = Read-Manifest ([IO.File]::ReadAllText((Join-Path $dir.FullName 'manifest.json')))
                if ([version]$m.versionName -le [version]$best.version -or [int]$m.versionCode -le $best.code) { continue }
                $file = Join-Path $dir.FullName 'Xintuo.apk'
                Assert-Download $m $file
                $best = @{version=$m.versionName; code=[int]$m.versionCode; sdk=[int]$m.minSdk; hash=$m.sha256; path=$file; origin='本地缓存'}
            } catch { Write-Warning '已跳过损坏的缓存。' }
        }
    }
    $servers = @('https://env-00jxuffegf2n-static.normal.cloudstatic.cn/pda-updates/','https://xintuonengyuan.com/pda-updates/')
    $online = $null
    Write-Host '正在联网检查最新完整安装包，PDA 无需联网…'
    foreach ($server in $servers) {
        try {
            $m = Read-Manifest (Get-OfficialFile ($server+'apk-latest.json?t='+[DateTime]::UtcNow.Ticks) '' 65536)
            if (!$online -or [version]$m.versionName -gt [version]$online.versionName) { $online = $m }
        } catch { $record.network = $_.Exception.Message }
    }
    if (!$online) {
        Write-Warning '无法核实云端版本，使用已校验的本地包，可能并非最新版。'
        return $best
    }
    $record.online = $online.versionName
    if ($online.versionName -eq $best.version -and $online.sha256 -eq $best.hash -and [int]$online.versionCode -eq $best.code) {
        Write-Host '本地已有最新完整包。'
        return $best
    }
    if ([version]$online.versionName -le [version]$best.version -or [int]$online.versionCode -le $best.code) {
        throw '云端版本与本地包冲突，已停止，请联系管理员。'
    }
    Write-Host "正在下载完整包 $($online.versionName)…"
    foreach ($server in $servers) {
        $id = [Guid]::NewGuid().ToString('N')
        $tmp = Join-Path $cache ('partial-'+$id)
        $dest = Join-Path $cache ('apk-'+$id)
        try {
            [void][IO.Directory]::CreateDirectory($tmp)
            $file = Join-Path $tmp 'Xintuo.apk'
            Get-OfficialFile ($server+$online.file) $file $online.size
            Assert-Download $online $file
            [IO.File]::WriteAllText((Join-Path $tmp 'manifest.json'),($online | ConvertTo-Json))
            [IO.Directory]::Move($tmp,$dest)
            return @{version=$online.versionName; code=[int]$online.versionCode; sdk=[int]$online.minSdk; hash=$online.sha256; path=(Join-Path $dest 'Xintuo.apk'); origin='已下载并缓存'}
        } catch {
            $record.downloadError = $_.Exception.Message
            if ([IO.Directory]::Exists($tmp)) { [IO.Directory]::Delete($tmp,$true) }
        }
    }
    Write-Warning "新版 $($online.versionName) 下载或校验失败，仅可使用缓存 $($best.version)。"
    return $best
}

$record.stage = '检查完整包'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$selected = Select-Update
$apk = $selected.path
$expected = $selected.hash
$target = $selected.version
$code = $selected.code
$minSdk = $selected.sdk
$record.target = $target
$record.origin = $selected.origin
$record.sha256 = $expected
Write-Host "$($selected.origin) | 将使用 $target ($code)"
