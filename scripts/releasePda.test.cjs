const test=require('node:test')
const assert=require('node:assert/strict')
const {createHash}=require('node:crypto')
const {advance,validateWgt}=require('./releasePda.cjs')
const base={appid:'__UNI__756A841',platform:'android',schema:1}
const apk={...base,versionName:'1.0.106',versionCode:207,packageName:'uni.app.UNI756A841',signingCertSha256:'official',sha256:'original'}
test('APK 同版本仅允许相同文件重试，版本号和编号都要递增',()=>{
  assert.equal(advance(apk,{...apk}),false)
  const next={...apk,versionName:'1.0.107',versionCode:208}
  assert.equal(advance(apk,next),true)
  for(const bad of [{...apk,sha256:'X'},{...next,versionCode:207},{...next,versionName:'1.0.99'},{...next,signingCertSha256:'other'}])
    assert.throws(()=>advance(apk,bad))
})
test('WGT 需覆盖同版底包并核对文件名、大小及两种摘要',()=>{
  const b=Buffer.from('WGT'),hash=a=>createHash(a).update(b).digest('hex')
  const m={...base,version:'1.0.107',source:'commit',minNativeVersion:'1.0.90',maxNativeVersion:'1.0.107',
    file:'crm-pda-1.0.107-'+hash('sha256').slice(0,12)+'.wgt',size:b.length,sha1:hash('sha1'),sha256:hash('sha256')}
  validateWgt(m,b)
  assert.equal(advance({...m,version:'1.0.99'},m),true)
  assert.equal(advance(m,{...m}),false)
  for(const change of [{appid:'wrong'},{maxNativeVersion:'1.0.106'},{sha1:''},{size:2},{file:'wrong'},{sha256:''}])
    assert.throws(()=>validateWgt({...m,...change},b))
})

const {publishPair}=require('./releasePda.cjs')
const fs=require('node:fs')
const path=require('node:path')
const os=require('node:os')
function fixture(t,failAt) {
  const audit=fs.mkdtempSync(path.join(os.tmpdir(),'pda-pair-'))
  t.after(()=>fs.rmSync(audit,{recursive:true,force:true}))
  const ap={...apk,file:'full.apk',wgtSha256:'bundle'}
  const m={...base,version:ap.versionName,file:'update.wgt',sha256:'bundle'}
  const json=o=>Buffer.from(JSON.stringify(o))
  const remote=new Map([
    ['apk-latest.json',json({...apk,versionName:'1.0.90',versionCode:191})],
    ['latest.json',json({...m,version:'1.0.105'})]
  ])
  const files=new Map([[ap.file,Buffer.from('APK')],[m.file,Buffer.from('WGT')],
    ['apk-latest.json',json(ap)],['latest.json',json(m)]])
  for (const [name,bytes] of files) {
    const dir=path.join(audit,'stage-'+name)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir,name),bytes)
  }
  const writes=[]
  const io={
    async fetchBuffer(url) {
      const body=remote.get(path.basename(new URL(url).pathname))
      return {statusCode:body?200:404,body}
    },
    uploadDirectory({sourceDir}) {
      const [name]=fs.readdirSync(sourceDir)
      writes.push(name)
      remote.set(name,fs.readFileSync(path.join(sourceDir,name)))
    },
    async verifyDualDomainFile(domains,dir,name,buf) {
      assert.equal(domains.length,2)
      assert.deepEqual(remote.get(name),buf)
      if(name===failAt) throw Error('readback failed')
      return true
    }
  }
  return {writes,files,run:()=>publishPair({audit,ap,m,files},io)}
}
test('先完整包和 WGT，后 APK 清单和 WGT 清单，重复执行不再写入',async t=>{
  const f=fixture(t)
  await f.run()
  await f.run()
  assert.deepEqual(f.writes,['full.apk','update.wgt','apk-latest.json','latest.json'])
})
test('缺少 APK 时禁止单独发布 WGT',async t=>{
  const f=fixture(t)
  f.files.delete('full.apk')
  await assert.rejects(f.run(),/Missing/)
  assert.deepEqual(f.writes,[])
})
for(const name of ['full.apk','update.wgt','apk-latest.json']) {
  test(name+' 回读失败时禁止切换 WGT 清单',async t=>{
    const f=fixture(t,name)
    await assert.rejects(f.run(),/readback failed/)
    assert.equal(f.writes.includes('latest.json'),false)
  })
}
