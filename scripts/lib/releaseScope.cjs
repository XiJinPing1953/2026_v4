'use strict'
const fs = require('fs')
const { createHash } = require('node:crypto')
const path = require('path')
const { execFileSync } = require('child_process')
const RUNTIME_ROOTS = ['electron-builder.tank.yml', 'scripts/tankTelemetryCore.cjs', 'src', 'uniCloud-alipay/cloudfunctions', 'uniCloud-alipay/database', 'index.html', 'vite.config.js', 'package-lock.json', 'nativeplugins', 'apps']

function resolveReleaseScope(root, product, requested) {
	const file = path.join(root, 'config/release-products.json')
	const config = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}
	const mode = requested || config.products?.[product]?.integrityScope || 'all'
	if (mode === 'all') return null
	if (mode !== 'deployment') throw new Error(`未知发布检查范围：${mode}`)
	const scope = config.products?.[product]?.deploymentScope || config.products?.cloud?.deploymentScope
	const webFrontendOnly = product === 'web' && scope === config.products?.web?.deploymentScope &&
		Array.isArray(scope?.functions) && scope.functions.length === 0 &&
		Array.isArray(scope.databaseFiles) && scope.databaseFiles.length === 0 && scope.baseCommit &&
		Array.isArray(scope.sourceFiles) && scope.sourceFiles.length > 0 &&
		scope.sourceFiles.every(file => typeof file === 'string' && file.startsWith('src/'))
	const pdaResourcesOnly = product === 'pda' && Array.isArray(scope?.functions) && scope.functions.length === 0 &&
		Array.isArray(scope.databaseFiles) && scope.databaseFiles.length === 0 && scope.baseCommit &&
		Array.isArray(scope.sourceFiles) && scope.sourceFiles.length > 0 && scope.sourceFiles.every(file => typeof file === 'string' && (file.startsWith('src/') || (config.products?.pda?.artifactType === 'apk' && (file.startsWith('nativeplugins/') || (file === 'package-lock.json' && scope.dependencyChanges)))))
	if ((!scope?.functions?.length && !pdaResourcesOnly && !webFrontendOnly) || !Array.isArray(scope.databaseFiles)) throw new Error('范围检查必须明确函数和数据库清单')
	if (new Set(scope.functions).size !== scope.functions.length || new Set(scope.databaseFiles).size !== scope.databaseFiles.length) throw new Error('发布范围存在重复项')
	for (const name of scope.functions) {
		if (!/^[a-zA-Z0-9_-]+$/.test(name) || name === 'common' || !fs.existsSync(path.join(root, 'uniCloud-alipay/cloudfunctions', name, 'index.js'))) throw new Error(`无效云函数范围：${name}`)
	}
	for (const name of scope.databaseFiles) {
		if (!/^[a-zA-Z0-9_-]+\.(schema|index)\.json$/.test(name) || !fs.existsSync(path.join(root, 'uniCloud-alipay/database', name))) throw new Error(`无效数据库范围：${name}`)
	}
	const aclRevisions = scope.aclCanonicalRevisions || {}
	const contractRevisions = scope.contractCanonicalRevisions || {}
	if (!contractRevisions || typeof contractRevisions !== 'object' || Array.isArray(contractRevisions)) throw new Error('领域历史来源必须按副本路径声明')
	const pairs = Object.keys(contractRevisions).length ? (JSON.parse(fs.readFileSync(path.join(root, 'config/domain-contracts.json'), 'utf8')).copies || []) : []
	for (const [target, revision] of Object.entries(contractRevisions)) {
		const pair = pairs.find(pair => pair.source === revision?.source && pair.targets.includes(target))
		if (!pair || !scope.functions.some(name => target.startsWith(`uniCloud-alipay/cloudfunctions/${name}/`)) || !fs.existsSync(path.join(root, target)) || !/^[0-9a-f]{40}$/.test(revision.commit || '') || !/^[0-9a-f]{64}$/.test(revision.sha256 || '')) throw new Error(`领域历史来源无效：${target}`)
	}
	if (typeof aclRevisions !== 'object' || Array.isArray(aclRevisions)) throw new Error('ACL 历史来源必须按函数声明')
	for (const [name, versions] of Object.entries(aclRevisions)) {
		if (!scope.functions.includes(name)) throw new Error(`ACL 兼容版本超出发布函数范围：${name}`)
		if (!versions || typeof versions !== 'object' || Array.isArray(versions) || !Object.keys(versions).length) throw new Error(`ACL 历史来源无效：${name}`)
		for (const [kind, revision] of Object.entries(versions)) {
			if (!revision || !['helper', 'registry'].includes(kind) || !/^[0-9a-f]{40}$/.test(revision.commit || '') || !/^[0-9a-f]{64}$/.test(revision.sha256 || '')) throw new Error(`ACL 历史来源无效：${name}.${kind}`)
		}
	}
	if (scope.baseCommit || scope.sourceFiles) {
		if (!/^[0-9a-f]{40}$/.test(scope.baseCommit || '') || !Array.isArray(scope.sourceFiles) || !scope.sourceFiles.length) throw new Error('独立发布必须同时指定完整基线提交和源码清单')
		if (new Set(scope.sourceFiles).size !== scope.sourceFiles.length || scope.sourceFiles.some((file) => typeof file !== 'string' || file.includes('..') || path.isAbsolute(file))) throw new Error('独立发布源码清单无效')
		const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
		try {
			git(['merge-base', '--is-ancestor', scope.baseCommit, 'HEAD'])
		} catch (error) {
			if (error.status !== 1) throw error
			throw new Error(`${product} 发布基线 ${scope.baseCommit} 不是当前提交 ${git(['rev-parse', '--short', 'HEAD'])} 的祖先，请在包含该基线的候选工作区核验。`)
		}
		if (fs.existsSync(path.join(root, 'package.json'))) {
			const previous = JSON.parse(git(['show', `${scope.baseCommit}:package.json`]))
			const current = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
			const declared = scope.dependencyChanges || {}
			const actualChanges = {}
			for (const key of ['dependencies', 'devDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'engines', 'packageManager']) {
				if (JSON.stringify(previous[key]) === JSON.stringify(current[key])) continue
				if (product === 'tank-gateway' && key === 'dependencies') {
					const change = declared['dependencies.serialport']
					const lock = fs.readFileSync(path.join(root, 'package-lock.json'))
					const packages = JSON.parse(lock).packages
					const expected = { ...previous.dependencies, serialport: '13.0.0' }
					if (previous.dependencies?.serialport !== undefined || change?.from !== null || change.to !== expected.serialport ||
						!require('node:util').isDeepStrictEqual(current.dependencies, expected) ||
						createHash('sha256').update(lock).digest('hex') !== change.lockSha256 ||
						packages?.['']?.dependencies?.serialport !== change.to || packages?.['node_modules/serialport']?.version !== change.to) {
						throw new Error('储罐串口依赖或锁文件与清单不符')
					}
					actualChanges['dependencies.serialport'] = change
					continue
				}
				if (!(product === 'pda' && config.products?.pda?.artifactType === 'apk' && ['dependencies', 'devDependencies'].includes(key))) throw new Error(`独立发布未授权变更依赖：package.json.${key}`)
				for (const name of new Set([...Object.keys(previous[key] || {}), ...Object.keys(current[key] || {})])) {
					if (previous[key]?.[name] === current[key]?.[name]) continue
					const id = `${key}.${name}`, change = declared[id]
					if (!name.startsWith('@dcloudio/') || !change || change.from !== previous[key]?.[name] || change.to !== current[key]?.[name] || !/^3\.0\.0-\d+$/.test(change.to)) throw new Error(`独立发布未授权变更依赖：package.json.${id}`)
					actualChanges[id] = change
				}
			}
			if (Object.keys(declared).length !== Object.keys(actualChanges).length) throw new Error('依赖变更清单存在未变化或无效项')
			if (Object.keys(actualChanges).length && !scope.sourceFiles.includes('package-lock.json')) throw new Error('依赖升级必须列入锁文件')
		}
		const changed = git(['diff', '--name-only', scope.baseCommit, '--', ...RUNTIME_ROOTS]).split('\n').filter(Boolean)
		const untracked = git(['ls-files', '--others', '--exclude-standard', '--', ...RUNTIME_ROOTS]).split('\n').filter(Boolean)
		// An integrated client snapshot must have zero runtime drift from the reviewed main tree.
		// Its source list records the exact client delta from the last published client.
		if (scope.clientSourceCommit !== undefined) {
			const published = scope.clientSourceCommit
			if (!(webFrontendOnly || pdaResourcesOnly) || !/^[0-9a-f]{40}$/.test(published) ||
				published !== config.products[product].publishedSourceCommit) throw new Error('客户端发布来源无效')
			git(['merge-base', '--is-ancestor', published, scope.baseCommit])
			if (changed.length || untracked.length) throw new Error('整合基线存在清单外改动：' + [...changed, ...untracked].join('、'))
			const roots = product === 'web' ? ['src', 'index.html', 'vite.config.js'] : ['src', 'nativeplugins']
			changed.push(...git(['diff', '--name-only', published, scope.baseCommit, '--', ...roots]).split('\n').filter(Boolean))
		}
		const actual = [...new Set([...changed, ...untracked])].sort()
		const expected = [...scope.sourceFiles].sort()
		if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error(`发布源码范围不匹配；清单外：${actual.filter((f) => !expected.includes(f)).join('、')}；清单中未变化：${expected.filter((f) => !actual.includes(f)).join('、')}`)
		const databaseChanges = actual.filter((f) => f.startsWith('uniCloud-alipay/database/')).map((f) => f.slice('uniCloud-alipay/database/'.length))
		for (const file of databaseChanges) {
			const canonical = file.startsWith('schema/') ? file.slice(7) : file
			if (!scope.databaseFiles.includes(canonical)) throw new Error('数据库源码变化未列入发布范围')
			if (canonical !== file) {
				const read = name => JSON.parse(fs.readFileSync(path.join(root, 'uniCloud-alipay/database', name), 'utf8'))
				if (JSON.stringify(read(file)) !== JSON.stringify(read(canonical))) throw new Error('数据库生成副本与根源不一致：' + file)
			}
		}
	}
	return { functions: [...scope.functions], databaseFiles: [...scope.databaseFiles], ...(scope.dependencyChanges ? { dependencyChanges: scope.dependencyChanges } : {}), ...(scope.baseCommit ? { baseCommit: scope.baseCommit, sourceFiles: [...scope.sourceFiles], ...(scope.clientSourceCommit ? { clientSourceCommit: scope.clientSourceCommit } : {}) } : {}), ...(Object.keys(aclRevisions).length ? { aclCanonicalRevisions: aclRevisions } : {}), ...(Object.keys(contractRevisions).length ? { contractCanonicalRevisions: contractRevisions } : {}) }
}
module.exports = { resolveReleaseScope }
