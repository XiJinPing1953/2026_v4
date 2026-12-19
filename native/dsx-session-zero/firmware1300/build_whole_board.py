"""Link the whole-bottle filter into the exact bench08 application, offline."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import tempfile

from build import BASE, branch

HERE = Path(__file__).resolve().parent
WHOLE = HERE.parent / 'filter-candidate/whole-bottle-v2'
BASE_HASH = 'fdbcbf1b45941f597740fb1d7e4998059c3b307746903c44545838029795419b'
RAM_START = 0x20000D58
FLASH_LIMIT = 0x0801F000
# ARM EABI soft-float routines in this exact image, also used by its original
# Kalman and weight conversion functions. Calls below use Thumb symbol values.
EABI = {
    'fadd': 0x08005B88, 'fsub': 0x08005B84, 'fmul': 0x08005D98,
    'fdiv': 0x08005F00, 'i2f': 0x08005CF0, 'ui2f': 0x08005CE8,
    'fcmpeq': 0x080060C0, 'fcmplt': 0x080060D4, 'fcmple': 0x080060E8,
    'fcmpge': 0x080060FC, 'fcmpgt': 0x08006110,
}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def linker_command():
    direct = os.environ.get('ARM_LD_LLD') or shutil.which('ld.lld')
    if direct:
        return [direct] if Path(direct).name.startswith('ld.lld') else [direct, '-flavor', 'gnu']
    sdk = Path(os.environ.get('ANDROID_HOME', Path.home() / 'Library/Android/sdk'))
    for path in sorted((sdk / 'build-tools').glob('*/lld'), reverse=True):
        return [str(path), '-flavor', 'gnu']
    raise RuntimeError('Set ARM_LD_LLD to an ELF-capable LLVM linker')


def linked_parts(elf):
    assert elf[:6] == b'\x7fELF\x01\x01' and struct.unpack_from('<H', elf, 18)[0] == 40
    offset = struct.unpack_from('<I', elf, 32)[0]
    stride, count, strings_idx = struct.unpack_from('<HHH', elf, 46)
    sections = [struct.unpack_from('<10I', elf, offset + stride*i) for i in range(count)]

    def content(section):
        return elf[section[4]:section[4]+section[5]]

    def string(table, pos):
        return table[pos:].split(b'\0', 1)[0].decode()

    names = content(sections[strings_idx])
    by_name = {string(names, section[0]): section for section in sections}
    for name, section in by_name.items():
        assert not (section[2] & 2 and section[5]) or name in ('.text', '.bss'), name
        assert section[1] not in (4, 9) or not section[5], name
    text, bss = by_name['.text'], by_name['.bss']
    assert text[1] == 1 and text[2] & 4 and bss[1] == 8 and bss[3] == RAM_START
    symbols = {}
    symtab = by_name['.symtab']
    strings = content(sections[symtab[6]])
    for name, value, size, info, other, index in struct.iter_unpack('<IIIBBH', content(symtab)):
        if name:
            label = string(strings, name)
            assert index, f'unresolved symbol {label}'
            symbols[label] = value
    return text[3], content(text), bss[3]+bss[5], symbols


def build_whole_board(source):
    if sha(source) != BASE_HASH:
        raise ValueError('exact bench08 source image required')
    image = bytearray(source)
    image.extend(b'\xff' * (-len(image) % 4))
    start = BASE + len(image)
    script = f'''ENTRY(whole_board_measure)
        SECTIONS {{
            .text {start:#x} : {{ *(.text*) *(.rodata*) }}
            .bss {RAM_START:#x} (NOLOAD) : {{ *(.bss*) *(COMMON) . = ALIGN(8); }}
            /DISCARD/ : {{ *(.ARM.exidx*) *(.ARM.extab*) *(.comment) *(.note*) }}
        }}
    '''
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory)
        (tmp/'layout.ld').write_text(script)
        objects = []
        for cfile in [HERE/'whole_board.c', WHOLE/'whole.c']:
            obj = tmp / (cfile.stem + '.o')
            subprocess.run(['clang', '--target=arm-none-eabi', '-mcpu=cortex-m3', '-mthumb',
                            '-mfloat-abi=soft', '-std=c11', '-Oz', '-ffreestanding', '-fno-builtin',
                            '-fno-unwind-tables', '-fno-asynchronous-unwind-tables',
                            '-ffp-contract=off', '-Wall', '-Wextra', '-Werror', '-I', str(WHOLE),
                            '-c', str(cfile), '-o', str(obj)], check=True)
            objects.append(str(obj))
        extern = [f'--defsym=__aeabi_{name}={addr | 1:#x}' for name, addr in EABI.items()]
        subprocess.run([*linker_command(), '-T', str(tmp/'layout.ld'), '--no-undefined',
                        '--fatal-warnings', *extern, *objects, '-o', str(tmp/'patch.elf')], check=True)
        addr, blob, ram_end, symbols = linked_parts((tmp/'patch.elf').read_bytes())
    assert addr == start and start + len(blob) < FLASH_LIMIT
    assert RAM_START < ram_end < RAM_START + 512 and ram_end % 8 == 0
    image.extend(blob)
    changes = []
    for site, old_target, name in [(0x080066E0, 0x080179E8, 'whole_board_measure'),
                                   (0x08006720, 0x0801796C, 'whole_board_publish')]:
        at = site-BASE
        target = symbols[name] & ~1
        assert symbols[name] & 1 and addr <= target < addr+len(blob)
        old = branch(site, old_target)
        assert image[at:at+4] == old
        replacement = branch(site, target)
        image[at:at+4] = replacement
        changes.append(dict(site=hex(site), target=hex(target), name=name,
                            before=old.hex(), after=replacement.hex()))
    for site in (0x08007268, 0x08006ACC):
        at = site-BASE
        assert struct.unpack_from('<I', image, at)[0] == RAM_START
        struct.pack_into('<I', image, at, ram_end)
    allowed = {s-BASE+i for s in (0x080066E0, 0x08006720, 0x08007268, 0x08006ACC) for i in range(4)}
    assert all(a == b or i in allowed for i, (a,b) in enumerate(zip(image, source)))
    assert struct.unpack_from('<I', image)[0] == struct.unpack_from('<I', source)[0]
    inputs = {str(p.relative_to(HERE.parent)):sha(p.read_bytes()) for p in
              [HERE/'whole_board.c', HERE/'build_whole_board.py', HERE/'build.py', WHOLE/'whole.c', WHOLE/'whole.h']}
    return bytes(image), dict(base_sha256=BASE_HASH, sha256=sha(image), bytes=len(image),
           pages=(len(image)+127)//128, hooks=changes, inputs_sha256=inputs,
           flash_addition={'start':hex(start),'size':len(blob),'parameter_boundary':hex(FLASH_LIMIT)},
           ram={'start':hex(RAM_START),'end':hex(ram_end),'size':ram_end-RAM_START,
                'reset_end_and_heap_start_sites':['0x08007268','0x08006acc']},
           filter={'input':'new physical ADC sequence', 'reference_ms':160, 'K_Q':100,'K_R':10,
                   'lag_limit_g':25,'stale_after_ms':500,'stale_ttl_status':'E4',
                   'oem_configuration_writes':0})


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    if args.source.resolve() == args.output.resolve():
        parser.error('output must be separate from the base image')
    image, manifest = build_whole_board(args.source.read_bytes())
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(image)
    args.output.with_suffix('.json').write_text(json.dumps(manifest, indent=2)+'\n')
    print(json.dumps(manifest, indent=2))
