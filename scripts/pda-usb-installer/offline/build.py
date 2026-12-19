"""Build with a signed full APK and the official WGT as the resource reference."""
from pathlib import Path
from hashlib import sha256
from zipfile import ZipFile, ZIP_DEFLATED
import json, re, subprocess, sys

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
OUT = ROOT / 'release/pda-usb-installer'
APP = json.loads((ROOT/'config/pda-apk-baseline.json').read_text())['app']
ADB = OUT/'1.0.90/Xintuo-PDA-USB-Installer-1.0.90/tools/platform-tools'
TOOLS = {
    'adb.exe':'bae5ce98846b19caa74a34900850caa8b21d01976932b2ad83baeb5de5651aee',
    'AdbWinApi.dll':'ed20abfb8b423029a2278d3947c1a1235774afd1b0e0e08405591e6f1d237a49',
    'AdbWinUsbApi.dll':'ac658211ac7991ce581f4f2efff86358abdca8eb1bc0f38d7686cbf4215f7c1f'
}

def require(ok, message):
    if not ok:
        raise ValueError(message)

def digest(data):
    return sha256(data).hexdigest()

def verify(apk, wgt, expected):
    require(digest(wgt.read_bytes()) == expected, 'WGT digest mismatch')
    cert = subprocess.check_output(['apksigner','verify','--print-certs',apk],text=True)
    require(re.findall(r'certificate SHA-256 digest: (\w+)',cert)==[APP['signingCertSha256']], 'Unexpected signing certificate')
    info = subprocess.check_output(['aapt','dump','badging',apk],text=True)
    package,code,version = re.search(r"package: name='([^']+)' versionCode='(\d+)' versionName='(\d+\.\d+\.\d+)'",info).groups()
    require(package == APP['packageName'] and "native-code: 'arm64-v8a'" in info, 'Package or ABI mismatch')
    sdk = re.search(r"sdkVersion:'(\d+)'",info)[1]
    prefix = 'assets/apps/'+APP['appid']+'/www/'
    with ZipFile(apk) as a, ZipFile(wgt) as w:
        require(not a.testzip() and not w.testzip(), 'Corrupt input')
        for m in [json.loads(a.read(prefix+'manifest.json')),json.loads(w.read('manifest.json'))]:
            require(m['id']==APP['appid'] and m['version']['name']==version and int(m['version']['code'])==int(code), 'Resource version mismatch')
        require(('appver="'+version+'"').encode() in a.read('assets/data/dcloud_control.xml'), 'Native control version mismatch')
        for name in w.namelist():
            if not name.endswith('/') and name!='manifest.json':
                require(a.read(prefix+name)==w.read(name), 'Resource mismatch: '+name)
        dex = b''.join(a.read(i) for i in a.namelist() if i.endswith('.dex'))
        for c in ['com/amap/api/location/AMapLocationClient','com/uni/blePrintSDK/PlatformBLESDKModule','com/uni/platformSDK/PlatformSDKModule','com/xintuo/scale/FloorScaleGatt']:
            require(c.encode() in dex,'Missing '+c)
    return version,code,sdk

def render(name,version,code,sdk,hashes,auto=False):
    if auto and name=='README.txt':
        name='AUTO.txt'
    text = (HERE/name).read_text().replace('@VERSION@',version).replace('@CODE@',code).replace('@SDK@',sdk)
    text = text.replace('@HASHES@','\n'.join(f"    '{k}' = '{v}'" for k,v in hashes.items()))
    if auto:
        text = text.replace('# OPTIONAL_AUTO_UPDATE',(HERE/'auto.ps1').read_text())
        text = text.replace('Offline USB Update','USB Auto Update')
    return text.replace('\n','\r\n').encode('ascii' if name.endswith('.bat') else 'utf-8-sig')

def build(apk,wgt,expected,auto=False):
    version,code,sdk = verify(apk,wgt,expected)
    mode = 'Auto' if auto else 'Offline'
    folder = 'Xintuo-PDA-USB-'+mode+'-'+version
    dest = OUT/version
    dest.mkdir(parents=True,exist_ok=True)
    archive = dest/(folder+'.zip')
    hashes = {'Xintuo.apk':digest(apk.read_bytes())}
    for name,sha in TOOLS.items():
        require(digest((ADB/name).read_bytes())==sha,name+' hash mismatch')
        hashes['tools/platform-tools/'+name] = sha
    with ZipFile(archive,'w',ZIP_DEFLATED) as z:
        z.write(apk,folder+'/Xintuo.apk')
        for name in TOOLS:
            z.write(ADB/name,folder+'/tools/platform-tools/'+name)
        for src,out in [('install.bat','离线更新.bat'),('README.txt','使用说明.txt'),('update.ps1','tools/update.ps1')]:
            if auto and src=='install.bat': out='自动更新.bat'
            z.writestr(folder+'/'+out,render(src,version,code,sdk,hashes,auto))
    with ZipFile(archive) as z:
        require(not z.testzip() and len(z.namelist())==7,'Bad output')
        for name,sha in hashes.items():
            require(digest(z.read(folder+'/'+name))==sha,'Output hash mismatch')
    report = dict(version=version,code=code,minSdk=sdk,package=APP['packageName'],certificate=APP['signingCertSha256'],
                  wgt=expected,files=hashes,zip=digest(archive.read_bytes()))
    (dest/f'{mode.lower()}-report.json').write_text(json.dumps(report,indent=2)+'\n')
    (dest/f'{mode.lower()}-SHA256.txt').write_text(report['zip']+'  '+archive.name+'\n')
    print(archive,report['zip'])

if __name__=='__main__':
    build(Path(sys.argv[1]),Path(sys.argv[2]),sys.argv[3],'--auto' in sys.argv)
