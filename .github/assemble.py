import base64
import json
import pathlib
import zlib

root = pathlib.Path('.')
manifest = json.loads((root / 'chunks' / 'manifest.json').read_text())
for name, count in manifest.items():
    if (root / 'chunks' / (name + '.z__00.txt')).exists():
        parts = []
        i = 0
        while True:
            p = root / 'chunks' / ('%s.z__%02d.txt' % (name, i))
            if not p.exists():
                break
            parts.append(p.read_text().strip())
            i += 1
        data = zlib.decompress(base64.b64decode(''.join(parts), validate=True))
        (root / 'screenshots' / name).write_bytes(data)
        print('wrote', name, len(data), '(zlib)')
        continue
    parts = []
    for i in range(count):
        p = root / 'chunks' / ('%s__%02d.txt' % (name, i))
        if not p.exists():
            print('incomplete', name, 'missing', i)
            parts = None
            break
        parts.append(p.read_text().strip())
    if parts is None:
        continue
    data = base64.b64decode(''.join(parts), validate=True)
    (root / 'screenshots' / name).write_bytes(data)
    print('wrote', name, len(data))
