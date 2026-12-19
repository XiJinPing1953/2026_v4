"""Run the packaged PowerShell flow against a fake USB device on macOS/Linux."""
import json, os, subprocess, tempfile
from pathlib import Path
from build import render, digest

FAKE = r'''#!/usr/bin/env python3
import sys,os
from pathlib import Path
case=os.environ['CASE']
args=sys.argv[1:]
installed=Path('installed').exists()
if args==['devices']:
    print('List of devices attached')
    if case!='none': print('PDA123\t'+('unauthorized' if case=='auth' else 'device'))
    if case=='multi': print('PDA456\tdevice')
elif args==['-d','get-serialno']:
    print('OTHER' if case=='swap' and Path('checked').exists() else 'PDA123')
    Path('checked').touch()
else:
    assert args[:2]==['-s','PDA123']
    cmd=' '.join(args[2:])
    if cmd=='shell getprop ro.product.model': print('i6310')
    elif cmd=='shell getprop ro.product.cpu.abilist': print('armeabi-v7a' if case=='abi' else 'arm64-v8a,armeabi-v7a')
    elif cmd=='shell getprop ro.build.version.sdk': print(28)
    elif cmd=='shell pm list packages':
        print('package:android')
        if case!='new': print('package:uni.app.UNI756A841\r\r\npackage:other')
    elif cmd=='shell dumpsys package uni.app.UNI756A841':
        if case=='unknown': sys.exit(2)
        n=107 if case=='newer' else 106 if case=='same' or (installed and case!='wrong') else 90
        print('  Package [uni.app.UNI756A841] (abcd):')
        print('    versionCode=%d minSdk=21'%(n+101))
        print('    versionName=1.0.%d'%n)
        print('    firstInstallTime=2026-11-01 10:00:0%d'%int(installed and case=='reset'))
    elif args[2:]==['install','-r','Xintuo.apk']:
        assert Path('Xintuo.apk').is_file()
        Path('installed').touch()
        if case=='signature': sys.exit('INSTALL_FAILED_UPDATE_INCOMPATIBLE')
        print('Success')
    else: sys.exit('unexpected operation')
'''
def run(case):
    with tempfile.TemporaryDirectory(prefix='新拓 test ') as d:
        p=Path(d)
        adb=p/'tools/platform-tools/adb.exe'
        adb.parent.mkdir(parents=True)
        adb.write_text(FAKE)
        adb.chmod(0o755)
        apk=p/'Xintuo.apk'
        apk.write_bytes(b'example')
        files={str(f.relative_to(p)):digest(f.read_bytes()) for f in [apk,adb]}
        script=p/'tools/update.ps1'
        script.write_bytes(render('update.ps1','1.0.106','207','21',files))
        if case=='corrupt': apk.write_bytes(b'bad')
        if case=='missing': adb.unlink()
        result=subprocess.run(['pwsh','-NoProfile','-File',script],env={**os.environ,'CASE':case},
                              capture_output=True,text=True,input='N\n' if case=='cancel' else 'Y\n',timeout=20)
        assert (result.returncode==0)==(case in ('upgrade','new','same')), (case,result.stdout,result.stderr)
        log=json.loads(next((p/'logs').glob('*.json')).read_text(encoding='utf-8-sig'))
        assert log['result']==('apk_verified' if case in ('upgrade','new') else 'already_current' if case=='same' else 'stopped')
        assert (p/'installed').exists()==(case in ('upgrade','new','signature','wrong','reset')), (case,result.stdout)
        if case=='signature': assert '签名' in log['error']
        print('PASS',case)

if __name__=='__main__':
    for case in 'upgrade new same newer cancel multi none auth abi unknown corrupt signature wrong reset swap missing'.split():
        run(case)
