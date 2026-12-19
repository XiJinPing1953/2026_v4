"""Build offline ordinary-1300 bench image, with address guards on every hook."""
from pathlib import Path
import argparse
import hashlib
import struct
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
BASE = 0x08005000
SOURCE_HASH = 'ace044def029a71d136e735697e9dad960744b355f4fd111428744a5099c9faf'

def branch(src, dst, link=True):
    delta = dst - src - 4
    assert delta % 2 == 0 and -(1<<24) <= delta < 1<<24
    sign = delta >> 24 & 1
    j1 = 1 ^ sign ^ (delta >> 23 & 1)
    j2 = 1 ^ sign ^ (delta >> 22 & 1)
    return struct.pack('<HH', 0xf000 | sign<<10 | (delta>>12 & 1023),
                       (0xd000 if link else 0x9000) | j1<<13 | j2<<11 | (delta>>1 & 2047))

def extract(obj):
    data = obj.read_bytes()
    assert data[:6] == b'\x7fELF\x01\x01' and struct.unpack_from('<H',data,18)[0] == 40
    off = struct.unpack_from('<I', data, 32)[0]
    size, count, str_index = struct.unpack_from('<HHH', data, 46)
    sections = [struct.unpack_from('<10I',data,off+i*size) for i in range(count)]
    def content(s): return data[s[4]:s[4]+s[5]]
    strings = content(sections[str_index])
    names = [strings[s[0]:].split(b'\0',1)[0].decode() for s in sections]
    parts = {}
    for i, (name, s) in enumerate(zip(names, sections)):
        if name.startswith('.patch.'):
            assert s[8] <= 4 and s[2]&4 and not any(r[1] in (4,9) and r[7]==i for r in sections)
            parts[name[7:]] = content(s)
        elif s[2]&2 and s[5] and not name.startswith('.ARM.exidx'):
            raise ValueError('unexpected allocatable section: '+name)
    return parts

def build(source):
    if hashlib.sha256(source).hexdigest() != SOURCE_HASH:
        raise ValueError('source differs from the exact confirmed DSX image')
    with tempfile.TemporaryDirectory() as folder:
        obj = Path(folder)/'patch.o'
        subprocess.run(['clang','--target=arm-none-eabi','-mcpu=cortex-m3','-mthumb','-Oz',
                        '-ffreestanding','-fno-builtin','-mllvm','-enable-machine-outliner=never',
                        '-Wall','-Wextra','-Werror','-c',str(HERE/'boot_patch.c'),'-o',str(obj)],check=True)
        parts = extract(obj)
    hooks = [('boot',0x080066c8,0x0800afc0),('spi',0x0800a916,0x0800b2e4),
             ('live',0x080066e0,0x080114ec)]
    assert set(parts)=={h[0] for h in hooks}
    image=bytearray(source)
    for name, site, orig in hooks:
        image.extend(b'\xff'*(-len(image)%4))
        target=BASE+len(image)
        offset=site-BASE
        assert image[offset:offset+4]==branch(site,orig)
        image[offset:offset+4]=branch(site,target)
        image.extend(parts[name])
    assert BASE+len(image)<0x0801f000
    return bytes(image)

if __name__=='__main__':
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('source',type=Path);p.add_argument('candidate',type=Path)
    args=p.parse_args()
    if args.source.resolve()==args.candidate.resolve(): raise SystemExit('Use a distinct output path')
    data=build(args.source.read_bytes());args.candidate.write_bytes(data)
    print(len(data),hashlib.sha256(data).hexdigest(),args.candidate)
