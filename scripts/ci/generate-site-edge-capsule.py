#!/usr/bin/env python3
"""Embed the canonical capsule in an already signed/extracted worker path.

This avoids a second source download or a new required layout member for N-1.
Review actual source files, not these generated base64 literals.
"""
import argparse
import base64
from pathlib import Path
import textwrap

ROOT = Path(__file__).resolve().parents[2]
WORKER = ROOT / 'deploy/user/update-worker.py'
FILES = ('deploy/site-edge/maintenance_contract.py', 'deploy/site-edge/maintenance.html',
         'deploy/site-edge/maintenance.json', 'deploy/site-edge/maintenance-admin.html')
START = '# BEGIN GENERATED SITE EDGE CAPSULE\n'
END = '# END GENERATED SITE EDGE CAPSULE\n'


def generated():
    lines = [START.rstrip(), 'SITE_EDGE_EMBEDDED_B64 = {']
    for key in FILES:
        encoded = base64.b64encode((ROOT / key).read_bytes()).decode('ascii')
        lines.append('    ' + repr(key) + ': (')
        lines.extend('        ' + repr(part) for part in textwrap.wrap(encoded, 88))
        lines.append('    ),')
    return '\n'.join([*lines, '}', END])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--write', action='store_true', help='regenerate the known worker block')
    args = parser.parse_args()
    current = WORKER.read_text(encoding='utf-8')
    if current.count(START) != 1 or current.count(END) != 1:
        raise SystemExit('Missing or ambiguous generated capsule markers')
    before, _, suffix = current.partition(START)
    _, _, after = suffix.partition(END)
    candidate = before + generated() + after
    if current != candidate:
        if not args.write:
            raise SystemExit('Site edge capsule is stale; run with --write')
        WORKER.write_text(candidate, encoding='utf-8')
    print('SITE_EDGE_CAPSULE_EXACT')


if __name__ == '__main__':
    main()
