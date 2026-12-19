'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { parseArgs } = require('node:util')
const { isDeepStrictEqual: equal } = require('node:util')
const { uploadDirectory, verifyDualDomainFile, fetchBuffer, HBUILDER_CLI } = require('./publishPdaBaselineApk.cjs')
const { buildPublicManifest } = require('./buildPdaWindowsInstaller.cjs')
const cfg = require('../config/pda-apk-baseline.json')
const { provider, spaceId, remoteDir, domains, manifestFile } = cfg.environment
const root = path.resolve(__dirname,'..')
const hash = (buf,alg='sha256') => createHash(alg).update(buf).digest('hex')
function check(ok,msg) { if (!ok) throw Error(msg) }
function compare(a,b) {
  const parse = s => {
    check(/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(s),'Invalid version')
    return s.split('.').map(Number)
  }
  const x=parse(a), y=parse(b)
  return x[0]-y[0] || x[1]-y[1] || x[2]-y[2]
}
function validateWgt(m,b) {
  check(m.schema===1 && m.appid===cfg.app.appid && m.platform==='android' && m.source,'Wrong WGT identity/source')
  check(compare(m.version,m.minNativeVersion)>=0 && compare(m.version,m.maxNativeVersion)<=0,'APK outside WGT range')
  check(m.file==='crm-pda-'+m.version+'-'+hash(b).slice(0,12)+'.wgt' && m.size===b.length && b.length<=50*1024*1024 &&
    m.sha256===hash(b) && m.sha1===hash(b,'sha1'),'Wrong WGT file or digest')
}
function advance(old,next) {
  check(old.appid===next.appid && old.platform===next.platform && old.schema===1,'Unexpected live app')
  const d=compare(next.versionName||next.version,old.versionName||old.version)
  check(d>=0,'Refusing rollback')
  if (next.versionName) {
    check(old.packageName===next.packageName && old.signingCertSha256===next.signingCertSha256,'Unexpected live APK')
    check(d ? next.versionCode>old.versionCode : next.versionCode===old.versionCode,'APK code conflict')
  }
  check(d || equal(old,next),'Conflicting same-version manifest')
  return d>0
}
function pack(project) {
  const dir=path.join(project,'dist/release/apk')
  const started=Date.now()
  const args=['pack','--project',project,'--platform','android','--android.packagename',cfg.app.packageName,
    '--android.androidpacktype','3','--safemode','true','--iscustom','false','--splashads','false','--rpads','false','--unimpads','false']
  execFileSync(HBUILDER_CLI,args,{stdio:'inherit'})
  const fresh=fs.readdirSync(dir).filter(f=>f.endsWith('.apk')).map(f=>path.join(dir,f)).filter(f=>fs.statSync(f).mtimeMs>=started)
  check(fresh.length===1,'No unique fresh Android APK')
  return fresh[0]
}
async function live(name,fetchBuffer) {
  const pair=await Promise.all(domains.map(async d=>{
    const r=await fetchBuffer(d+'/'+remoteDir+'/'+name+'?read='+Date.now())
    check(r.statusCode===200,'Cannot read '+name)
    return JSON.parse(r.body)
  }))
  check(equal(pair[0],pair[1]),'Domain mismatch: '+name)
  return pair[0]
}
async function main() {
  const {values:o}=parseArgs({options:{dir:{type:'string'},project:{type:'string'},apk:{type:'string'},publish:{type:'boolean'}}})
  check(o.dir && (!!o.project !== !!o.apk),'--dir <WGT directory> and either --project <HBuilder project> or --apk <signed APK> required')
  const dir=path.resolve(o.dir)
  const m=JSON.parse(fs.readFileSync(path.join(dir,'latest.json')))
  check(/^crm-pda-\d+\.\d+\.\d+-[a-f0-9]{12}\.wgt$/.test(m.file),'Invalid WGT filename')
  const wgt=path.join(dir,m.file), wb=fs.readFileSync(wgt)
  validateWgt(m,wb)
  execFileSync('python3',[path.join(__dirname,'verifyPdaWgtCloud.py'),wgt,'--version',m.version],{stdio:'inherit'})
  const apk=o.apk?path.resolve(o.apk):pack(path.resolve(o.project))
  const verify='from build import verify,Path,sys;print(*verify(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3]))'
  const [v,c,sdk]=execFileSync('python3',['-B','-c',verify,apk,wgt,m.sha256],
    {cwd:path.join(__dirname,'pda-usb-installer/offline'),encoding:'utf8'}).trim().split(' ')
  check(v===m.version && Number(sdk)>0,'Unexpected APK')
  const ab=fs.readFileSync(apk)
  const ap={...buildPublicManifest({...cfg,baseline:{versionName:v,versionCode:Number(c),localApkPath:apk,
    remoteFile:'Xintuo-CRM-'+v+'-'+c+'.apk',size:ab.length,sha256:hash(ab),sourceCommit:m.source,
    minHotUpdateNativeVersion:m.minNativeVersion,notes:m.notes}}),minSdk:Number(sdk),abi:'arm64-v8a',wgtSha256:m.sha256}
  const audit=path.join(root,'outputs/trust-audit','pda-full-'+v+'-'+Date.now())
  fs.mkdirSync(audit,{recursive:true})
  const json=obj=>Buffer.from(JSON.stringify(obj,null,2)+'\n')
  const files=new Map([[ap.file,ab],[m.file,wb],[manifestFile,json(ap)],['latest.json',json(m)]])
  for (const [name,buf] of files) {
    const stage=path.join(audit,'stage-'+name)
    fs.mkdirSync(stage)
    fs.writeFileSync(path.join(stage,name),buf)
  }
  console.log(audit,ap.file,ap.sha256)
  if (!o.publish) return
  await publishPair({audit,ap,m,files},{fetchBuffer,uploadDirectory,verifyDualDomainFile})
}

async function publishPair({audit,ap,m,files},{fetchBuffer,uploadDirectory,verifyDualDomainFile}) {
  const json=obj=>Buffer.from(JSON.stringify(obj,null,2)+'\n')
  const liveFile=name=>live(name,fetchBuffer)
  check(ap.versionName===m.version && ap.wgtSha256===m.sha256,'APK and WGT must match')
  check(equal([...files.keys()],[ap.file,m.file,manifestFile,'latest.json']),'Missing or unordered release files')
  const old={ [manifestFile]:await liveFile(manifestFile), 'latest.json':await liveFile('latest.json') }
  fs.writeFileSync(path.join(audit,'before.json'),json(old))
  const change={ [manifestFile]:advance(old[manifestFile],ap),'latest.json':advance(old['latest.json'],m) }
  const evidence={}
  for (const [name,buf] of files) {
    const staged=path.join(audit,'stage-'+name,name)
    check(fs.readFileSync(staged).equals(buf),'Staged artifact changed: '+name)
    let upload=change[name]
    if (upload===undefined) {
      const existing=await fetchBuffer(domains[0]+'/'+remoteDir+'/'+name+'?check='+Date.now())
      upload=existing.statusCode===404
      check(upload || (existing.statusCode===200 && existing.body.equals(buf)),'Immutable file conflict '+name)
    } else {
      check(equal(await liveFile(name),old[name]),'Manifest moved during release: '+name)
      if (name===manifestFile) check(equal(await liveFile('latest.json'),old['latest.json']),'WGT changed during release')
      else check(equal(await liveFile(manifestFile),ap),'APK not current')
    }
    if (upload) uploadDirectory({cliPath:HBUILDER_CLI,projectPath:root,provider,spaceId,
      sourceDir:path.join(audit,'stage-'+name),prefix:remoteDir,requestId:'pda-'+Date.now(),logPath:path.join(audit,name+'.jsonl')})
    if (upload===false && name in old) evidence[name]=await liveFile(name)
    else evidence[name]=await verifyDualDomainFile(domains,remoteDir,name,buf)
    console.log('Verified',name)
  }
  check(equal(await liveFile(manifestFile),ap) && equal(await liveFile('latest.json'),m),'Final readback mismatch')
  fs.writeFileSync(path.join(audit,'release-readback.json'),json({provider,spaceId,ap,m,evidence}))
}
if (require.main===module) main().catch(e=>{console.error(e.message);process.exitCode=1})
module.exports={advance,validateWgt,publishPair}
