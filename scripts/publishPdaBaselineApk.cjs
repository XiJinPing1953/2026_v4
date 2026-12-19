#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const https = require('node:https')
const { execFileSync } = require('node:child_process')
const { validateBaselineConfig, buildPublicManifest, sha256File } = require('./buildPdaWindowsInstaller.cjs')

const REPO_ROOT = path.resolve(__dirname, '..')
const DEFAULT_BASELINE_PATH = path.join(REPO_ROOT, 'config/pda-apk-baseline.json')
const HBUILDER_CLI = '/Applications/HBuilderX.app/Contents/MacOS/cli'

function fetchBuffer(url, maxRedirects = 5) {
	return new Promise((resolve, reject) => {
		const req = https.get(url, { headers: { 'Cache-Control': 'no-cache' } }, (res) => {
			if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location) {
				res.resume()
				if (maxRedirects <= 0) return reject(new Error(`Too many redirects for ${url}`))
				const nextUrl = new URL(res.headers.location, url).toString()
				return fetchBuffer(nextUrl, maxRedirects - 1).then(resolve, reject)
			}
			const chunks = []
			res.on('data', (c) => chunks.push(c))
			res.on('end', () => resolve({ statusCode: res.statusCode, body: Buffer.concat(chunks) }))
		})
		req.on('error', reject)
		req.setTimeout(60000, () => req.destroy(new Error(`Timeout fetching ${url}`)))
	})
}

function parseCliJsonLines(output) {
	const lines = String(output || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
	const events = []
	for (const line of lines) {
		try {
			events.push(JSON.parse(line))
		} catch {
			events.push({ type: 'raw', message: line })
		}
	}
	const failed = events.some((e) => e.type === 'error' || e.phase === 'web-host-file-failed')
	const result = events.find((e) => e.type === 'result')
	if (failed || !result || Number(result.data?.failedCount || 0) !== 0) {
		throw new Error(`CLI web-host upload reported failure:\n${output}`)
	}
	return events
}

function uploadDirectory({ cliPath, projectPath, provider, spaceId, sourceDir, prefix, requestId, logPath }) {
	const args = [
		'unicloud', 'web-host', 'upload',
		'--project', projectPath,
		'--provider', provider,
		'--space', spaceId,
		'--source', sourceDir,
		'--prefix', prefix,
		'--protocol-version', '1',
		'--request-id', requestId,
		'--force',
		'--json'
	]
	const out = execFileSync(cliPath, args, { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 })
	if (logPath) fs.writeFileSync(logPath, out, 'utf8')
	parseCliJsonLines(out)
	return out
}

async function verifyDualDomainFile(domains, remoteDir, fileName, expectedBuffer) {
	const expectedSha = crypto.createHash('sha256').update(expectedBuffer).digest('hex')
	const ts = Date.now()
	const results = []
	for (const domain of domains) {
		const url = `${domain.replace(/\/$/, '')}/${remoteDir}/${fileName}?verify=${ts}`
		const res = await fetchBuffer(url)
		if (res.statusCode !== 200) {
			throw new Error(`Readback failed (${res.statusCode}) for ${url}`)
		}
		const actualSha = crypto.createHash('sha256').update(res.body).digest('hex')
		if (res.body.length !== expectedBuffer.length || actualSha !== expectedSha) {
			throw new Error(`Readback hash/size mismatch for ${url}: got ${res.body.length}/${actualSha}, expected ${expectedBuffer.length}/${expectedSha}`)
		}
		results.push({ url, statusCode: res.statusCode, size: res.body.length, sha256: actualSha })
	}
	return results
}

async function main() {
	const dryRun = process.argv.includes('--dry-run')
	const cfg = validateBaselineConfig(JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, 'utf8')))
	const apkPath = path.join(REPO_ROOT, cfg.baseline.localApkPath)
	if (!fs.existsSync(apkPath)) throw new Error(`APK not found: ${apkPath}`)
	const apkBuf = fs.readFileSync(apkPath)
	const apkSha = sha256File(apkPath)
	if (apkBuf.length !== cfg.baseline.size || apkSha !== cfg.baseline.sha256) {
		throw new Error('Local APK size/sha256 does not match config/pda-apk-baseline.json')
	}

	const manifestObj = buildPublicManifest(cfg)
	const manifestBuf = Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8')
	const { provider, spaceId, remoteDir, manifestFile, domains } = cfg.environment

	const stamp = new Date().toISOString().slice(0, 10)
	const auditDir = path.join(REPO_ROOT, 'outputs/trust-audit', `${stamp}-pda-apk-baseline-${cfg.baseline.versionName}`)
	const stageApkDir = path.join(auditDir, 'stage-apk')
	const stageManifestDir = path.join(auditDir, 'stage-manifest')
	fs.rmSync(stageApkDir, { recursive: true, force: true })
	fs.rmSync(stageManifestDir, { recursive: true, force: true })
	fs.mkdirSync(stageApkDir, { recursive: true })
	fs.mkdirSync(stageManifestDir, { recursive: true })

	// Stage APK and manifest in separate single-file dirs so APK is uploaded & verified before manifest switch
	const stagedApkPath = path.join(stageApkDir, cfg.baseline.remoteFile)
	const stagedManifestPath = path.join(stageManifestDir, manifestFile)
	fs.copyFileSync(apkPath, stagedApkPath)
	fs.writeFileSync(stagedManifestPath, manifestBuf)
	if (sha256File(stagedApkPath) !== apkSha) {
		throw new Error('Staged APK sha256 verification failed')
	}

	if (dryRun) {
		console.log(JSON.stringify({
			mode: 'dry-run',
			provider,
			spaceId,
			remoteDir,
			stageApkDir,
			stageManifestDir,
			remoteApk: `${remoteDir}/${cfg.baseline.remoteFile}`,
			remoteManifest: `${remoteDir}/${manifestFile}`,
			apkSize: apkBuf.length,
			apkSha256: apkSha,
			manifest: manifestObj,
			domains
		}, null, 2))
		return
	}

	throw new Error('旧基线只支持 --dry-run。正式发布请使用 npm run release:pda，避免覆盖较新版本。')
}

if (require.main === module) {
	main().catch((err) => {
		console.error(`[publishPdaBaselineApk] ${err.message}`)
		process.exit(1)
	})
}

module.exports = { parseCliJsonLines, uploadDirectory, verifyDualDomainFile, fetchBuffer, HBUILDER_CLI }
