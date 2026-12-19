"""Exercise the generated installer using a mock USB device. --live reads official HTTPS files."""
from pathlib import Path
from build import render, digest, ROOT
from test_offline import FAKE
import tempfile,os,sys,subprocess,json

def run(p,mode,expected,origin,live=False):
    script=p/'tools/update.ps1'
    adb=p/'tools/platform-tools/adb.exe'
    apk=p/'Xintuo.apk'
    files={str(f.relative_to(p)):digest(f.read_bytes()) for f in (apk,adb)}
    ps=render('update.ps1','1.0.90','191','21',files,True).decode('utf-8-sig')
    if not live:
        ps=ps.replace('function Get-OfficialFile','function Unused-Download')
        ps=ps.replace('function Read-Manifest',"""function Get-OfficialFile($url,$dest,$limit) {
    if ($env:MODE -eq 'offline') { throw 'offline' }
    if ($env:MODE -eq 'mirror' -and $url.Contains('cloudstatic')) { throw 'primary unavailable' }
    if (!$dest) { return $env:MANIFEST }
    if ($env:MODE -eq 'broken') { [IO.File]::WriteAllText($dest,'bad'); return }
    [IO.File]::WriteAllText($dest,'sample apk')
}
function Read-Manifest""")
    script.write_text(ps,encoding='utf-8-sig')
    n=107 if mode in ['broken','invalid'] else 106
    meta=dict(schema=1,appid='__UNI__756A841',platform='android',packageName='uni.app.UNI756A841',abi='arm64-v8a',
              signingCertSha256='ba03517b257135aa6195a6d0011b307c4b69fe05871220e7ab2cc2fbcd386bb0',
              versionName=f'1.0.{n}',versionCode=n+101,file=f'Xintuo-CRM-1.0.{n}-{n+101}.apk',size=10,sha256=digest(b'sample apk'),minSdk=21)
    if mode=='invalid': meta['file']='../x.apk'
    r=subprocess.run(['pwsh','-NoProfile','-File',script],env={**os.environ,'CASE':'upgrade','MODE':mode,'MANIFEST':json.dumps(meta)},
                     text=True,input='Y\n',capture_output=True,timeout=360)
    print(mode,r.stdout[:350],flush=True)
    assert r.returncode==0,(r.stdout,r.stderr)
    log=json.loads(sorted((p/'logs').glob('*.json'))[-1].read_text(encoding='utf-8-sig'))
    assert log['target']==expected and log['origin']==origin and log['result']=='apk_verified',log
    assert not list((p/'cache').glob('partial-*'))

if __name__=='__main__':
    with tempfile.TemporaryDirectory(prefix='USB 更新测试 ') as d:
        p=Path(d)
        adb=p/'tools/platform-tools/adb.exe'
        adb.parent.mkdir(parents=True)
        adb.write_text(FAKE.replace("Path('installed')","Path(__file__).parent.joinpath('installed')"))
        adb.chmod(0o755)
        (p/'Xintuo.apk').write_bytes(b'local test package')
        live='--live' in sys.argv
        run(p,'live' if live else 'mirror','1.0.106','已下载并缓存',live)
        for mode in (['offline'] if live else ['offline','broken','invalid','mirror']):
            (adb.parent/'installed').unlink()
            run(p,mode,'1.0.106','本地缓存')
        assert len(list((p/'cache').glob('apk-*')))==1
