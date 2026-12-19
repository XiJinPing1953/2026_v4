const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')

const {
	validateBaselineConfig,
	buildPublicManifest,
	buildWindowsInstaller,
	sha256File
} = require('./buildPdaWindowsInstaller.cjs')
const { parseCliJsonLines } = require('./publishPdaBaselineApk.cjs')

const REPO_ROOT = path.resolve(__dirname, '..')
const BASELINE_PATH = path.join(REPO_ROOT, 'config/pda-apk-baseline.json')
const PS1_PATH = path.join(REPO_ROOT, 'scripts/pda-usb-installer/install-pda-apk.ps1')
const BAT_PATH = path.join(REPO_ROOT, 'scripts/pda-usb-installer/install-pda-apk.bat')

test('历史基线配置及清单身份一致', () => {
	const cfg = validateBaselineConfig(JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')))
	assert.equal(cfg.app.appid, '__UNI__756A841')
	assert.equal(cfg.app.packageName, 'uni.app.UNI756A841')
	assert.equal(cfg.baseline.versionName, '1.0.90')
	assert.equal(cfg.baseline.versionCode, 191)

	const manifest = buildPublicManifest(cfg)
	assert.equal(manifest.file, cfg.baseline.remoteFile)
	assert.equal(manifest.signingCertSha256, cfg.app.signingCertSha256)
})

test('本地历史 APK 与 1.0.90 基线逐字节一致', (t) => {
	const cfg = validateBaselineConfig(JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')))
	const apkPath = path.join(REPO_ROOT, cfg.baseline.localApkPath)
	if (!fs.existsSync(apkPath)) return t.skip('历史 APK 在发布机归档，未纳入 Git')
	assert.equal(fs.statSync(apkPath).size, cfg.baseline.size)
	assert.equal(sha256File(apkPath), cfg.baseline.sha256)
})

test('基线校验拒绝篡改的 appid、路径穿越文件名与非法摘要', () => {
	const base = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
	const cases = [
		{ app: { ...base.app, appid: '__UNI__EVIL' } },
		{ app: { ...base.app, packageName: 'com.evil.app' } },
		{ app: { ...base.app, signingCertSha256: 'bad' } },
		{ baseline: { ...base.baseline, remoteFile: '../evil.apk' } },
		{ baseline: { ...base.baseline, remoteFile: 'https://evil/a.apk' } },
		{ baseline: { ...base.baseline, sha256: '1234' } },
		{ baseline: { ...base.baseline, size: 0 } }
	]
	for (const patch of cases) {
		assert.throws(() => validateBaselineConfig({ ...base, ...patch }))
	}
})

test('PowerShell 与批处理脚本锁定官方身份、TLS1.2、双域名且严禁自动卸载', () => {
	const cfg = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
	const ps1 = fs.readFileSync(PS1_PATH, 'utf8')
	const bat = fs.readFileSync(BAT_PATH, 'utf8')

	assert.match(bat, /chcp 65001/)
	assert.match(bat, /ROOT_DIR:~0,-1/)
	assert.match(bat, /-ExecutionPolicy Bypass/)
	assert.match(bat, /pause/)

	assert.match(ps1, /SecurityProtocolType\]::Tls12/)
	assert.match(ps1, /System\.Net\.HttpWebRequest/)
	assert.doesNotMatch(ps1, /System\.Net\.WebClient/)
	assert.match(ps1, /Compare-SemVer \$beforePkg\.versionName/)
	assert.match(ps1, /\$text\.IndexOf\(\$pkgHeader\)/)
	assert.ok(ps1.includes(cfg.app.appid))
	assert.ok(ps1.includes(cfg.app.packageName))
	assert.ok(ps1.includes(cfg.app.signingCertSha256))
	for (const domain of cfg.environment.domains) {
		assert.ok(ps1.includes(domain), `ps1 should include trusted domain ${domain}`)
	}
	assert.match(ps1, /"install", "-r"/)
	assert.doesNotMatch(ps1, /"uninstall"/i)
	assert.doesNotMatch(ps1, /\$[A-Za-z_][A-Za-z0-9_]*[?:]/, 'PowerShell variable followed by ? or : must use ${var}')
	assert.match(ps1, /INSTALL_FAILED_UPDATE_INCOMPATIBLE/)

	// Ensure baseline.json is only persisted AFTER Download-VerifiedApk / cache check
	const downloadIdx = ps1.indexOf('Download-VerifiedApk $targetMeta')
	const persistIdx = ps1.indexOf('Write-Utf8Text $LocalBaselinePath')
	assert.ok(downloadIdx > 0 && persistIdx > downloadIdx, 'baseline.json must be persisted only after APK is verified')
})

test('CLI JSON 上传日志解析能拦截 web-host-file-failed 与 error', () => {
	const okOut = JSON.stringify({ type: 'result', data: { failedCount: 0, successCount: 1 } })
	assert.doesNotThrow(() => parseCliJsonLines(okOut))

	const failOut = [
		JSON.stringify({ type: 'progress', phase: 'web-host-file-failed', message: 'boom' }),
		JSON.stringify({ type: 'result', data: { failedCount: 0, successCount: 1 } })
	].join('\n')
	assert.throws(() => parseCliJsonLines(failOut))
})

test('buildWindowsInstaller 完整生成隔离测试便携包（UTF-8 BOM / CRLF / 哈希 / zip）', () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xintuo-usb-test-'))
	try {
		const fakeApk = Buffer.from('FAKE_APK_PAYLOAD_FOR_TEST_ONLY')
		const fakeApkPath = path.join(tmpDir, 'fake.apk')
		fs.writeFileSync(fakeApkPath, fakeApk)
		const fakeSha = crypto.createHash('sha256').update(fakeApk).digest('hex')

		const ptDir = path.join(tmpDir, 'pt')
		fs.mkdirSync(ptDir)
		for (const f of ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']) {
			fs.writeFileSync(path.join(ptDir, f), `stub-${f}`)
		}

		const cfg = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
		cfg.baseline.localApkPath = fakeApkPath
		cfg.baseline.size = fakeApk.length
		cfg.baseline.sha256 = fakeSha
		const cfgPath = path.join(tmpDir, 'baseline.json')
		fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))

		const outRoot = path.join(tmpDir, 'release')
		const built = buildWindowsInstaller({
			repoRoot: tmpDir,
			baselinePath: cfgPath,
			platformToolsDir: ptDir,
			releaseRoot: outRoot
		})

		assert.equal(fs.existsSync(built.zipPath), true)
		const ps1Buf = fs.readFileSync(path.join(built.bundleDir, 'tools/install-pda-apk.ps1'))
		// Must start with UTF-8 BOM for Windows PowerShell 5.1 Chinese safety
		assert.deepEqual([...ps1Buf.subarray(0, 3)], [0xef, 0xbb, 0xbf])
		assert.equal(ps1Buf.includes(Buffer.from('\r\n')), true)

		const cachedApk = path.join(built.bundleDir, 'cache', cfg.baseline.remoteFile)
		assert.equal(sha256File(cachedApk), fakeSha)

		const sums = fs.readFileSync(path.join(built.versionOutDir, 'SHA256SUMS.txt'), 'utf8')
		assert.ok(sums.includes(built.buildReport.zip.sha256))
		assert.ok(sums.includes(fakeSha))
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true })
	}
})
