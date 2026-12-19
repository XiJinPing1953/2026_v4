'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const RELEASE_TREE = path.resolve(__dirname, '..')
const { resolveReleaseScope } = require(path.join(RELEASE_TREE, 'scripts/lib/releaseScope.cjs'))
const { sync } = require('./syncDomainContracts.cjs')

test('historical domain copies require a registered canonical source, exact commit and hash, and an existing matching copy', t => {
 const { root, write, git } = fixture(t)
 const source = 'uniCloud-alipay/cloudfunctions/common/rule.js', target = 'uniCloud-alipay/cloudfunctions/crm-target/ruleLocal.js'
 write(source, 'module.exports = 1\n'); write(target, 'module.exports = 1\n')
 write('config/domain-contracts.json', JSON.stringify({ copies: [{ source, targets: [target] }], promotedSchemas: [] }))
 git('add', '.'); git('-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', 'commit', '-m', 'canonical rule')
 const revision = { source, commit: git('rev-parse', 'HEAD'), sha256: crypto.createHash('sha256').update('module.exports = 1\n').digest('hex') }
 write(source, 'module.exports = 2\n')
 const scope = { functions: ['crm-target'], databaseFiles: [], contractCanonicalRevisions: { [target]: revision } }
 const configure = () => write('config/release-products.json', JSON.stringify({products:{cloud:{integrityScope:'deployment',deploymentScope:scope}}}))
 configure(); assert.deepEqual(sync(root, false, resolveReleaseScope(root, 'cloud')), [])
 assert.throws(() => sync(root), /不一致/)
 revision.sha256 = '0'.repeat(64); configure(); assert.throws(() => sync(root, false, resolveReleaseScope(root, 'cloud')), /哈希不匹配/)
 revision.source = 'uniCloud-alipay/cloudfunctions/common/unregistered.js'; configure(); assert.throws(() => resolveReleaseScope(root, 'cloud'), /来源无效/)
 revision.source = source; configure(); fs.rmSync(path.join(root,target)); assert.throws(() => resolveReleaseScope(root, 'cloud'), /来源无效/)
})

function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-scope-counterexample-'))
	t.after(() => fs.rmSync(root, { recursive: true, force: true }))
	const write = (file, content) => {
		const target = path.join(root, file)
		fs.mkdirSync(path.dirname(target), { recursive: true })
		fs.writeFileSync(target, content)
	}
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
	git('init')
	write('.gitignore', 'release\ndist\n')
	write('package.json', '{"dependencies":{"example":"1"}}\n')
	write('package-lock.json', '{}\n')
	write('src/accounting.js', 'export const version = 1\n')
	write('uniCloud-alipay/cloudfunctions/crm-target/index.js', "require('./retained')\n")
	write('uniCloud-alipay/cloudfunctions/crm-target/retained.js', 'module.exports = true\n')
	write('uniCloud-alipay/cloudfunctions/crm-other/index.js', 'exports.main = () => {}\n')
	write('uniCloud-alipay/database/unchanged.schema.json', '{}\n')
	git('add', '.')
	git('-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', 'commit', '-m', 'baseline')
	return { root, write, git, baseCommit: git('rev-parse', 'HEAD') }
}

function writeScope(write, { baseCommit, sourceFiles }) {
	write('config/release-products.json', JSON.stringify({
		products: {
			cloud: {
				integrityScope: 'deployment',
				deploymentScope: {
					functions: ['crm-target'],
					databaseFiles: [],
					baseCommit,
					sourceFiles
				}
			}
		}
	}))
}

test('PDA WGT-only scope requires an exact frontend allowlist and never admits cloud changes', t => {
 const {root,write,baseCommit}=fixture(t)
 const scope={functions:[],databaseFiles:[],baseCommit,sourceFiles:['src/accounting.js']}
 const configure=product=>write('config/release-products.json',JSON.stringify({products:{[product]:{integrityScope:'deployment',deploymentScope:scope}}}))
 write('src/accounting.js','export const version = 2\n');configure('pda')
 assert.deepEqual(resolveReleaseScope(root,'pda'),scope)
 write('uniCloud-alipay/cloudfunctions/crm-other/index.js','exports.main = () => 1\n')
 assert.throws(()=>resolveReleaseScope(root,'pda'),/清单外/)
 scope.sourceFiles.push('uniCloud-alipay/cloudfunctions/crm-other/index.js');configure('pda')
 assert.throws(()=>resolveReleaseScope(root,'pda'),/必须明确/)
 scope.sourceFiles=['src/accounting.js'];configure('cloud')
 assert.throws(()=>resolveReleaseScope(root,'cloud'),/必须明确/)
 delete scope.baseCommit;configure('pda')
 assert.throws(()=>resolveReleaseScope(root,'pda'),/必须明确/)
})

test('exact deployment source scope rejects smuggling, omissions, retained-package edits and a wrong base', (t) => {
	const { root, write, git, baseCommit } = fixture(t)
	write('src/accounting.js', 'export const version = 2\n')
	writeScope(write, { baseCommit, sourceFiles: ['src/accounting.js'] })
	assert.deepEqual(resolveReleaseScope(root, 'cloud'), { functions: ['crm-target'], databaseFiles: [], baseCommit, sourceFiles: ['src/accounting.js'] })
	write('package.json', '{"dependencies":{"example":"2"}}\n')
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /未授权变更依赖/)
	write('package.json', '{"dependencies":{"example":"1"},"scripts":{"build":"node build"}}\n')
	assert.doesNotThrow(() => resolveReleaseScope(root, 'cloud'))
	write('package-lock.json', '{"changed":true}\n')
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /清单外.*package-lock/)
	write('package-lock.json', '{}\n')

	write('src/smuggled.js', 'export const smuggled = true\n')
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /清单外.*src\/smuggled\.js/)
	fs.rmSync(path.join(root, 'src/smuggled.js'))

	write('uniCloud-alipay/cloudfunctions/crm-target/retained.js', 'module.exports = false\n')
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /清单外.*retained\.js/)
	write('uniCloud-alipay/cloudfunctions/crm-target/retained.js', 'module.exports = true\n')

	write('src/accounting.js', 'export const version = 1\n')
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /清单中未变化.*src\/accounting\.js/)
	write('src/accounting.js', 'export const version = 2\n')

	const tree = git('write-tree')
	const wrongBase = execFileSync('git', ['commit-tree', tree, '-m', 'unrelated root'], {
		cwd: root,
		encoding: 'utf8',
		env: {
			...process.env,
			GIT_AUTHOR_NAME: 'Release Test',
			GIT_AUTHOR_EMAIL: 'release-test@example.invalid',
			GIT_COMMITTER_NAME: 'Release Test',
			GIT_COMMITTER_EMAIL: 'release-test@example.invalid'
		}
	}).trim()
	assert.match(wrongBase, /^[0-9a-f]{40}$/)
	writeScope(write, { baseCommit: wrongBase, sourceFiles: ['src/accounting.js'] })
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /cloud 发布基线 .*不是当前提交 .* 的祖先/)
})

test('web release uses its own source scope without changing the cloud release scope', (t) => {
	const { root, write, baseCommit } = fixture(t)
	write('src/accounting.js', 'export const version = 2\n')
	write('config/release-products.json', JSON.stringify({ products: {
		web: { integrityScope: 'deployment', deploymentScope: { functions: ['crm-target'], databaseFiles: [], baseCommit, sourceFiles: ['src/accounting.js'] } },
		cloud: { integrityScope: 'deployment', deploymentScope: { functions: ['crm-other'], databaseFiles: [] } }
	} }))
	assert.deepEqual(resolveReleaseScope(root, 'web'), { functions: ['crm-target'], databaseFiles: [], baseCommit, sourceFiles: ['src/accounting.js'] })
	assert.deepEqual(resolveReleaseScope(root, 'cloud'), { functions: ['crm-other'], databaseFiles: [] })
})

test('real ACL scope rejects selected drift, ignores unselected drift locally, and preserves full-repo failure', (t) => {
	const { root, write } = fixture(t)
	const aclScript = fs.readFileSync(path.join(RELEASE_TREE, 'scripts/syncPageAclRegistry.cjs'))
	write('scripts/syncPageAclRegistry.cjs', aclScript)
	write('uniCloud-alipay/cloudfunctions/common/pageAcl.js', 'module.exports = { acl: true }\n')
	write('uniCloud-alipay/cloudfunctions/common/pageAclRegistry.js', 'module.exports = { registry: true }\n')
	for (const name of ['crm-target', 'crm-other']) {
		write(`uniCloud-alipay/cloudfunctions/${name}/pageAclLocal.js`, 'module.exports = { acl: true }\n')
		write(`uniCloud-alipay/cloudfunctions/${name}/pageAclRegistry.js`, 'module.exports = { registry: true }\n')
		write(`uniCloud-alipay/cloudfunctions/${name}/pageAclRegistryLocal.js`, 'module.exports = { registry: true }\n')
	}
	const run = (args = []) => execFileSync(process.execPath, [path.join(root, 'scripts/syncPageAclRegistry.cjs'), ...args], {
		cwd: root,
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe']
	})
	assert.doesNotThrow(() => run(['--functions=crm-target']))

	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', 'selected drift\n')
	assert.throws(() => run(['--functions=crm-target']), /Command failed/)
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', 'module.exports = { registry: true }\n')

	write('uniCloud-alipay/cloudfunctions/crm-other/pageAclRegistryLocal.js', 'unselected drift\n')
	assert.doesNotThrow(() => run(['--functions=crm-target']))
	assert.throws(() => run(), /Command failed/)
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', 'selected drift\n')
	assert.doesNotThrow(() => run(['--functions=crm-target', '--write']))
	assert.doesNotThrow(() => run(['--functions=crm-target']))
	assert.throws(() => run(), /Command failed/, 'scoped generation must preserve other packages')
})

test('production ACL compatibility pins historical canonical bytes without weakening the default check', (t) => {
	const { root, write, git } = fixture(t)
	for (const file of ['scripts/syncPageAclRegistry.cjs', 'scripts/lib/releaseScope.cjs']) write(file, fs.readFileSync(path.join(RELEASE_TREE, file)))
	const helper = 'module.exports = { acl: "production" }\n'
	const registry = 'module.exports = { registry: "production" }\n'
	write('uniCloud-alipay/cloudfunctions/common/pageAcl.js', helper)
	write('uniCloud-alipay/cloudfunctions/common/pageAclRegistry.js', registry)
	git('add', '.')
	git('-c', 'user.name=Release Test', '-c', 'user.email=release-test@example.invalid', 'commit', '-m', 'production ACL canonical source')
	const commit = git('rev-parse', 'HEAD')
	const pin = (content) => ({ commit, sha256: crypto.createHash('sha256').update(content).digest('hex') })
	const revisions = { 'crm-target': { helper: pin(helper), registry: pin(registry) } }
	const config = (aclCanonicalRevisions = revisions) => write('config/release-products.json', JSON.stringify({ products: { cloud: {
		integrityScope: 'deployment', deploymentScope: { functions: ['crm-target'], databaseFiles: [], aclCanonicalRevisions }
	} } }))
	config()
	write('uniCloud-alipay/cloudfunctions/common/pageAcl.js', 'module.exports = { acl: "new" }\n')
	write('uniCloud-alipay/cloudfunctions/common/pageAclRegistry.js', 'module.exports = { registry: "new" }\n')
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclLocal.js', helper)
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistry.js', registry)
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', registry)
	const args = ['--functions=crm-target', '--release-compatibility']
	const run = (options = args) => execFileSync(process.execPath, [path.join(root, 'scripts/syncPageAclRegistry.cjs'), ...options], {
		cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe']
	})
	assert.doesNotThrow(() => run())
	assert.throws(() => run([]), /Command failed/)
	assert.throws(() => run(['--functions=crm-target']), /Command failed/)
	assert.throws(() => run(['--release-compatibility']), /仅允许/)
	assert.throws(() => run([...args, '--write']), /只读/)
	assert.throws(() => run(['--functions=crm-other', '--release-compatibility']), /范围不一致/)
	for (const [file, content] of [['pageAclLocal.js', helper], ['pageAclRegistry.js', registry], ['pageAclRegistryLocal.js', registry]]) {
		fs.rmSync(path.join(root, 'uniCloud-alipay/cloudfunctions/crm-target', file))
		assert.throws(() => run(), /Command failed/, `missing pinned file: ${file}`)
		write(`uniCloud-alipay/cloudfunctions/crm-target/${file}`, content)
	}

	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', 'unexpected content\n')
	assert.throws(() => run(), /Command failed/)
	write('uniCloud-alipay/cloudfunctions/crm-target/pageAclRegistryLocal.js', registry)
	config({ 'crm-target': { helper: pin(helper), registry: { ...pin(registry), sha256: '0'.repeat(64) } } })
	assert.throws(() => run(), /哈希不匹配/)
	config({ 'crm-target': { registry: { ...pin(registry), commit: '0'.repeat(40) } } })
	assert.throws(() => run(), /Command failed/)
	config({ 'crm-other': revisions['crm-target'] })
	assert.throws(() => run(), /超出发布函数范围/)
	config({ 'crm-target': { registry: null } })
	assert.throws(() => run(), /历史来源无效/)
	config()
	assert.doesNotThrow(() => run())
})

test('declared database schema includes only an identical generated legacy copy', t => {
 const {root,write,baseCommit}=fixture(t)
 const sourceFiles=['uniCloud-alipay/database/unchanged.schema.json','uniCloud-alipay/database/schema/unchanged.schema.json']
 write(sourceFiles[0],'{"indexes":[]}');write(sourceFiles[1],'{"indexes":[]}')
 writeScope(write,{baseCommit,sourceFiles})
 const configPath=path.join(root,'config/release-products.json'),config=JSON.parse(fs.readFileSync(configPath))
 config.products.cloud.deploymentScope.databaseFiles=['unchanged.schema.json'];fs.writeFileSync(configPath,JSON.stringify(config))
 assert.doesNotThrow(()=>resolveReleaseScope(root,'cloud'))
 write(sourceFiles[1],'{"indexes":["unapproved"]}')
 assert.throws(()=>resolveReleaseScope(root,'cloud'),/生成副本与根源不一致/)
})


test('PDA APK admits exactly listed native plugins without admitting cloud changes or WGT native changes', t => {
 const {root,write,baseCommit}=fixture(t)
 const scope={functions:[],databaseFiles:[],baseCommit,sourceFiles:['src/accounting.js','nativeplugins/Scale/android/Scale.aar']}
 const configure=(artifactType)=>write('config/release-products.json',JSON.stringify({products:{pda:{artifactType,integrityScope:'deployment',deploymentScope:scope}}}))
 write('src/accounting.js','export const version = 2\n')
 write('nativeplugins/Scale/android/Scale.aar','native fixture')
 configure('apk'); assert.deepEqual(resolveReleaseScope(root,'pda'),scope)
 configure('wgt'); assert.throws(()=>resolveReleaseScope(root,'pda'),/必须明确/)
 configure('apk'); write('nativeplugins/Other/android/Other.aar','unexpected')
 assert.throws(()=>resolveReleaseScope(root,'pda'),/清单外/)
 scope.sourceFiles.push('uniCloud-alipay/cloudfunctions/crm-other/index.js');configure('apk')
 assert.throws(()=>resolveReleaseScope(root,'pda'),/必须明确/)
})


test('PDA APK compiler upgrade requires exact DCloud dependency changes and the lockfile', t => {
 const {root,write,git}=fixture(t)
 const from='3.0.0-5000620260331001', to='3.0.0-5000720260410001'
 write('package.json',JSON.stringify({dependencies:{'@dcloudio/uni-app':from,example:'1'}}))
 git('add','.');git('-c','user.name=Release Test','-c','user.email=release-test@example.invalid','commit','-m','compiler baseline')
 const scope={functions:[],databaseFiles:[],baseCommit:git('rev-parse','HEAD'),sourceFiles:['package-lock.json'],dependencyChanges:{'dependencies.@dcloudio/uni-app':{from,to}}}
 const configure=()=>write('config/release-products.json',JSON.stringify({products:{pda:{artifactType:'apk',integrityScope:'deployment',deploymentScope:scope}}}))
 write('package.json',JSON.stringify({dependencies:{'@dcloudio/uni-app':to,example:'1'}}));write('package-lock.json','{"updated":true}');configure()
 assert.deepEqual(resolveReleaseScope(root,'pda'),scope)
 write('package.json',JSON.stringify({dependencies:{'@dcloudio/uni-app':to,example:'2'}}))
 assert.throws(()=>resolveReleaseScope(root,'pda'),/未授权变更依赖/)
 write('package.json',JSON.stringify({dependencies:{'@dcloudio/uni-app':to,example:'1'}}))
 scope.dependencyChanges['dependencies.@dcloudio/uni-app'].from='wrong';configure()
 assert.throws(()=>resolveReleaseScope(root,'pda'),/未授权变更依赖/)
 scope.dependencyChanges['dependencies.@dcloudio/uni-app'].from=from
 scope.dependencyChanges['dependencies.@dcloudio/not-changed']={from,to};configure()
 assert.throws(()=>resolveReleaseScope(root,'pda'),/无效项/)
})

test('frontend-only H5 scope must declare its exact changed source and excludes cloud changes', t => {
	const { root, write, git } = fixture(t)
	const scope = { baseCommit: git('rev-parse', 'HEAD'), functions: [], databaseFiles: [], sourceFiles: ['src/accounting.js'] }
	const product = { integrityScope: 'deployment', deploymentScope: scope }
	write('config/release-products.json', JSON.stringify({ products: { web: product, cloud: product } }))
	write('src/accounting.js', 'export const version = 2\n')
	assert.deepEqual(resolveReleaseScope(root, 'web'), scope)
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /必须明确函数/)
	write('uniCloud-alipay/cloudfunctions/crm-other/index.js', 'exports.main = () => 3\n')
	assert.throws(() => resolveReleaseScope(root, 'web'), /清单外/)
})

test('retained ACL copies must exist and match the pinned canonical source; unlisted modules still use current rules', t => {
	const { root, write, git } = fixture(t)
	const cloud = 'uniCloud-alipay/cloudfunctions/'
	const source = cloud + 'common/pageAclRegistry.js'
	const legacy = 'module.exports = { version: 1 }\n'
	const current = 'module.exports = { version: 2 }\n'
	write(source, legacy)
	write(cloud + 'common/pageAcl.js', 'module.exports = {}\n')
	git('add', '.')
	git('-c', 'user.name=ACL Test', '-c', 'user.email=acl@example.invalid', 'commit', '-m', 'canonical ACL')
	const revision = { source: 'pageAclRegistry.js', commit: git('rev-parse', 'HEAD'),
		sha256: crypto.createHash('sha256').update(legacy).digest('hex'), copies: ['crm-old/pageAclRegistry.js'] }
	write(source, current)
	write('config/retained-acl-copies.json', JSON.stringify([revision]))
	write('scripts/syncPageAclRegistry.cjs', fs.readFileSync(path.join(RELEASE_TREE, 'scripts/syncPageAclRegistry.cjs')))
	const copy = cloud + revision.copies[0]
	write(copy, legacy)
	write(cloud + 'crm-new/pageAclRegistry.js', current)
	const run = (...args) => execFileSync(process.execPath, ['scripts/syncPageAclRegistry.cjs', '--check-retained', ...args], { cwd: root, stdio: 'pipe' })
	assert.doesNotThrow(() => run())
	assert.throws(() => run('--write'), /只读/)
	write(copy, current)
	assert.throws(() => run(), /crm-old/)
	write(copy, legacy)
	write(cloud + 'crm-new/pageAclRegistry.js', legacy)
	assert.throws(() => run(), /crm-new/)
	write(cloud + 'crm-new/pageAclRegistry.js', current)
	fs.unlinkSync(path.join(root, copy))
	assert.throws(() => run(), /缺少历史 ACL 副本/)
})

test('整合版客户端必须匹配已发布源码差异，拒绝基线外改动', t => {
	const { root, write, git, baseCommit: published } = fixture(t)
	write('src/accounting.js', 'export const version = 2\n')
	git('add', 'src')
	git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'integrated')
	const scope = { functions: [], databaseFiles: [], baseCommit: git('rev-parse', 'HEAD'),
		clientSourceCommit: published, sourceFiles: ['src/accounting.js'] }
	const configure = () => write('config/release-products.json', JSON.stringify({ products: {
		web: { integrityScope: 'deployment', publishedSourceCommit: published, deploymentScope: scope },
		pda: { integrityScope: 'deployment', publishedSourceCommit: published, deploymentScope: scope }
	} }))
	configure()
	for (const product of ['web','pda']) assert.deepEqual(resolveReleaseScope(root, product), scope)
	scope.sourceFiles = ['src/other.js']; configure()
	assert.throws(() => resolveReleaseScope(root, 'web'), /范围不匹配/)
	scope.sourceFiles = ['src/accounting.js']; configure()
	write('src/accounting.js', 'export const version = 3\n')
	assert.throws(() => resolveReleaseScope(root, 'pda'), /整合基线/)
	write('src/accounting.js', 'export const version = 2\n')
	write('uniCloud-alipay/cloudfunctions/crm-other/index.js', 'unexpected')
	assert.throws(() => resolveReleaseScope(root, 'web'), /整合基线/)
})

test('只有储罐可按精确版本和锁文件增加串口依赖', t => {
	const { root, write, baseCommit } = fixture(t)
	const version = '13.0.0'
	const dependencies = { example: '1', serialport: version }
	const lock = JSON.stringify({ packages: { '': { dependencies }, 'node_modules/serialport': { version } } })
	const change = { from: null, to: version, lockSha256: crypto.createHash('sha256').update(lock).digest('hex') }
	const scope = { functions: ['crm-target'], databaseFiles: [], baseCommit, sourceFiles: ['package-lock.json'],
		dependencyChanges: { 'dependencies.serialport': change } }
	const product = { integrityScope: 'deployment', deploymentScope: scope }
	write('config/release-products.json', JSON.stringify({ products: { 'tank-gateway': product, cloud: product } }))
	write('package.json', JSON.stringify({ dependencies }))
	write('package-lock.json', lock)
	assert.deepEqual(resolveReleaseScope(root, 'tank-gateway'), scope)
	assert.throws(() => resolveReleaseScope(root, 'cloud'), /未授权变更依赖/)
	write('package-lock.json', lock + '\n')
	assert.throws(() => resolveReleaseScope(root, 'tank-gateway'), /锁文件/)
	write('package-lock.json', lock)
	write('package.json', JSON.stringify({ dependencies: { ...dependencies, extra: '1' } }))
	assert.throws(() => resolveReleaseScope(root, 'tank-gateway'), /串口依赖/)
})
