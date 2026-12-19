#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const REPO_ROOT = path.resolve(__dirname, '..')
const DEFAULT_BASELINE_PATH = path.join(REPO_ROOT, 'config/pda-apk-baseline.json')
const DEFAULT_PLATFORM_TOOLS_DIR = path.join(REPO_ROOT, 'tmp/platform-tools-windows/extracted')
const DEFAULT_RELEASE_ROOT = path.join(REPO_ROOT, 'release/pda-usb-installer')
const TEMPLATE_DIR = path.join(__dirname, 'pda-usb-installer')

const REQUIRED_ADB_FILES = ['adb.exe', 'AdbWinApi.dll', 'AdbWinUsbApi.dll']

function sha256File(filePath) {
	const hash = crypto.createHash('sha256')
	hash.update(fs.readFileSync(filePath))
	return hash.digest('hex')
}

function toCrlf(text) {
	return String(text || '').replace(/\r?\n/g, '\r\n')
}

function writeCrlfUtf8(filePath, text, { bom = false } = {}) {
	const cleaned = String(text || '').replace(/^\uFEFF+/, '')
	const body = toCrlf(cleaned)
	const buf = Buffer.concat(bom ? [Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(body, 'utf8')] : [Buffer.from(body, 'utf8')])
	fs.writeFileSync(filePath, buf)
}

function validateBaselineConfig(cfg) {
	if (!cfg || typeof cfg !== 'object') throw new Error('Baseline config must be an object')
	if (cfg.schema !== 1) throw new Error(`Unsupported baseline schema: ${cfg.schema}`)
	const env = cfg.environment || {}
	const app = cfg.app || {}
	const base = cfg.baseline || {}

	if (env.provider !== 'alipay' || !env.spaceId || !env.remoteDir || !env.manifestFile) {
		throw new Error('Baseline environment configuration is incomplete')
	}
	if (!Array.isArray(env.domains) || env.domains.length < 2) {
		throw new Error('Baseline environment must define at least two verification domains')
	}
	if (app.appid !== '__UNI__756A841' || app.packageName !== 'uni.app.UNI756A841' || app.platform !== 'android') {
		throw new Error('Baseline app identity mismatch')
	}
	if (!/^[a-f0-9]{64}$/.test(String(app.signingCertSha256 || ''))) {
		throw new Error('Baseline signingCertSha256 must be 64-char lowercase hex')
	}
	if (!/^\d+\.\d+\.\d+$/.test(String(base.versionName || ''))) {
		throw new Error(`Invalid versionName: ${base.versionName}`)
	}
	if (!Number.isSafeInteger(base.versionCode) || base.versionCode <= 0) {
		throw new Error(`Invalid versionCode: ${base.versionCode}`)
	}
	if (!/^[A-Za-z0-9._-]+\.apk$/.test(String(base.remoteFile || ''))) {
		throw new Error(`Invalid remoteFile: ${base.remoteFile}`)
	}
	if (!Number.isSafeInteger(base.size) || base.size <= 0 || base.size > 200 * 1024 * 1024) {
		throw new Error(`Invalid APK size: ${base.size}`)
	}
	if (!/^[a-f0-9]{64}$/.test(String(base.sha256 || ''))) {
		throw new Error('Invalid baseline APK sha256')
	}
	if (!base.localApkPath) {
		throw new Error('Missing localApkPath in baseline')
	}
	return cfg
}

function buildPublicManifest(cfg) {
	validateBaselineConfig(cfg)
	const { app, baseline } = cfg
	return {
		schema: 1,
		appid: app.appid,
		packageName: app.packageName,
		platform: app.platform,
		versionName: baseline.versionName,
		versionCode: baseline.versionCode,
		minHotUpdateNativeVersion: baseline.minHotUpdateNativeVersion || baseline.versionName,
		file: baseline.remoteFile,
		size: baseline.size,
		sha256: baseline.sha256,
		signingCertSha256: app.signingCertSha256,
		sourceCommit: baseline.sourceCommit || '',
		notes: baseline.notes || ''
	}
}

function buildWindowsInstaller({
	repoRoot = REPO_ROOT,
	baselinePath = DEFAULT_BASELINE_PATH,
	platformToolsDir = DEFAULT_PLATFORM_TOOLS_DIR,
	releaseRoot = DEFAULT_RELEASE_ROOT
} = {}) {
	const cfg = validateBaselineConfig(JSON.parse(fs.readFileSync(baselinePath, 'utf8')))
	const apkSourcePath = path.isAbsolute(cfg.baseline.localApkPath)
		? cfg.baseline.localApkPath
		: path.join(repoRoot, cfg.baseline.localApkPath)

	if (!fs.existsSync(apkSourcePath)) {
		throw new Error(`Source APK not found: ${apkSourcePath}`)
	}
	const actualSize = fs.statSync(apkSourcePath).size
	if (actualSize !== cfg.baseline.size) {
		throw new Error(`APK size mismatch: actual ${actualSize} vs baseline ${cfg.baseline.size}`)
	}
	const actualSha256 = sha256File(apkSourcePath)
	if (actualSha256 !== cfg.baseline.sha256) {
		throw new Error(`APK sha256 mismatch: actual ${actualSha256} vs baseline ${cfg.baseline.sha256}`)
	}

	for (const fname of REQUIRED_ADB_FILES) {
		const fpath = path.join(platformToolsDir, fname)
		if (!fs.existsSync(fpath)) {
			throw new Error(`Missing Windows platform-tools file: ${fpath}`)
		}
	}

	const versionName = cfg.baseline.versionName
	const versionOutDir = path.join(releaseRoot, versionName)
	const folderName = `Xintuo-PDA-USB-Installer-${versionName}`
	const bundleDir = path.join(versionOutDir, folderName)
	const toolsDir = path.join(bundleDir, 'tools')
	const ptOutDir = path.join(toolsDir, 'platform-tools')
	const cacheDir = path.join(bundleDir, 'cache')
	const logsDir = path.join(bundleDir, 'logs')
	const cloudStageDir = path.join(versionOutDir, 'cloud-upload')

	fs.rmSync(versionOutDir, { recursive: true, force: true })
	fs.mkdirSync(ptOutDir, { recursive: true })
	fs.mkdirSync(cacheDir, { recursive: true })
	fs.mkdirSync(logsDir, { recursive: true })
	fs.mkdirSync(cloudStageDir, { recursive: true })

	const publicManifest = buildPublicManifest(cfg)
	const manifestJson = JSON.stringify(publicManifest, null, 2) + '\n'

	// Write Windows desktop entry (.bat), PowerShell script (UTF-8 BOM + CRLF), README, baseline.json
	const batRaw = fs.readFileSync(path.join(TEMPLATE_DIR, 'install-pda-apk.bat'), 'utf8')
	const ps1Raw = fs.readFileSync(path.join(TEMPLATE_DIR, 'install-pda-apk.ps1'), 'utf8')
	const readmeRaw = fs.readFileSync(path.join(TEMPLATE_DIR, 'README.txt'), 'utf8')

	writeCrlfUtf8(path.join(bundleDir, '双击安装新拓手机底包.bat'), batRaw, { bom: false })
	writeCrlfUtf8(path.join(toolsDir, 'install-pda-apk.ps1'), ps1Raw, { bom: true })
	writeCrlfUtf8(path.join(bundleDir, '使用说明.txt'), readmeRaw, { bom: true })
	fs.writeFileSync(path.join(bundleDir, 'baseline.json'), manifestJson, 'utf8')

	// Seed offline cache with verified baseline APK
	const cachedApkPath = path.join(cacheDir, cfg.baseline.remoteFile)
	fs.copyFileSync(apkSourcePath, cachedApkPath)

	// Copy minimal official Windows adb files
	const adbHashes = {}
	for (const fname of REQUIRED_ADB_FILES) {
		const dest = path.join(ptOutDir, fname)
		fs.copyFileSync(path.join(platformToolsDir, fname), dest)
		adbHashes[fname] = { size: fs.statSync(dest).size, sha256: sha256File(dest) }
	}

	// Prepare cloud-upload staging folder (for A-site publishing to pda-updates/)
	fs.writeFileSync(path.join(cloudStageDir, cfg.environment.manifestFile), manifestJson, 'utf8')
	fs.copyFileSync(apkSourcePath, path.join(cloudStageDir, cfg.baseline.remoteFile))

	// Create portable zip archive
	const zipName = `${folderName}.zip`
	const zipPath = path.join(versionOutDir, zipName)
	execFileSync('zip', ['-r', '-q', zipName, folderName], { cwd: versionOutDir })

	// Generate SHA256SUMS.txt
	const zipSha256 = sha256File(zipPath)
	const manifestSha256 = sha256File(path.join(cloudStageDir, cfg.environment.manifestFile))
	const sums = [
		`${zipSha256}  ${zipName}`,
		`${manifestSha256}  cloud-upload/${cfg.environment.manifestFile}`,
		`${actualSha256}  cloud-upload/${cfg.baseline.remoteFile}`,
		''
	].join('\n')
	fs.writeFileSync(path.join(versionOutDir, 'SHA256SUMS.txt'), sums, 'utf8')

	const buildReport = {
		builtAt: new Date().toISOString(),
		versionName,
		versionCode: cfg.baseline.versionCode,
		packageName: cfg.app.packageName,
		appid: cfg.app.appid,
		apk: {
			file: cfg.baseline.remoteFile,
			size: actualSize,
			sha256: actualSha256
		},
		zip: {
			file: zipName,
			size: fs.statSync(zipPath).size,
			sha256: zipSha256
		},
		platformTools: adbHashes,
		cloudUploadDir: cloudStageDir
	}
	fs.writeFileSync(path.join(versionOutDir, 'build-report.json'), JSON.stringify(buildReport, null, 2) + '\n', 'utf8')

	return {
		versionOutDir,
		bundleDir,
		zipPath,
		cloudStageDir,
		publicManifest,
		buildReport
	}
}

if (require.main === module) {
	try {
		const res = buildWindowsInstaller()
		console.log(JSON.stringify(res.buildReport, null, 2))
	} catch (err) {
		console.error(`[buildPdaWindowsInstaller] ${err.message}`)
		process.exit(1)
	}
}

module.exports = {
	validateBaselineConfig,
	buildPublicManifest,
	buildWindowsInstaller,
	sha256File,
	REQUIRED_ADB_FILES
}
