#!/usr/bin/env python3
"""Compare real CLI processes on one loopback server. No user config.
The optional old/compatibility clients require a local Node executable."""
import argparse
import hashlib
import json
import math
from pathlib import Path
import platform
import shutil
import statistics
import subprocess as sp
import tempfile
import time

from standalone import Fixture, Device


def main():
    repo = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--app', type=Path, default=repo/'bin/standalone/darwin-arm64/teamlink')
    parser.add_argument('--other-app', type=Path)
    parser.add_argument('--original', type=Path, help='checkout of the older teamlink repository')
    parser.add_argument('--compat', action='store_true')
    parser.add_argument('--runs', type=int, default=21)
    args = parser.parse_args()
    assert 3 <= args.runs <= 301
    commands = {'native': [args.app.resolve()]}
    if args.other_app:
        commands['previous_native'] = [args.other_app.resolve()]
    if args.compat:
        commands['compat'] = [shutil.which('node'), repo/'bin/teamlink.js']
    if args.original:
        commands['original'] = [shutil.which('node'), args.original.resolve()/'bin/teamlink.js']
    results = {}
    with tempfile.TemporaryDirectory(prefix='tl-measure-') as tmp:
        f = Fixture(args.app.resolve(), Path(tmp))
        invite = f.admin('init', '--repo', 'https://example.org/team/demo.git')['invite']
        with f.server():
            a = Device(f, 'alice')
            a.setup(invite)
            target = Device(f, 'bo')
            target.setup(f.admin('invite')[0])
            a.cli('fact','限额','每分钟一百笔','--basis','checked')
            state = a.path/'.git/teamlink'
            state.mkdir(exist_ok=True)
            backoff = state/'backoff.json'
            # A first-ever tool call includes the roster. Prime a real session
            # up front rather than treating its bootstrap text as stale mail.
            assert 'bo' in a.cli('hook','session-start','--tool','codex',
                                 input=json.dumps(dict(cwd=str(a.path),session_id='latency')))
            cases = [
                ('facts',['facts','限额'],'','每分钟一百笔'),
                ('inbox',['inbox'],'','没有'),
                ('hook',['hook','post-tool','--tool','codex'],
                 json.dumps(dict(cwd=str(a.path),session_id='latency')),''),
                ('backoff',['hook','post-tool','--tool','codex'],
                 json.dumps(dict(cwd=str(a.path),session_id='latency')),''),
                ('queue',['notify','--to',target.name,'--summary','通知测试'],'','已暂存'),
            ]
            for label, argv, stdin, wanted in cases:
                values = {name: [] for name in commands}
                for i in range(-3, args.runs):
                    order = list(commands)
                    offset = i % len(order)
                    for name in order[offset:]+order[:offset]:
                        if label in ('backoff','queue'):
                            backoff.write_text(json.dumps({'until':int(time.time()*1000)+55000}))
                        start = time.perf_counter_ns()
                        p = sp.run(commands[name]+argv, input=stdin, cwd=a.path, env=a.env,
                                   encoding='utf-8', capture_output=True, timeout=15)
                        ms = (time.perf_counter_ns()-start)/1e6
                        assert p.returncode == 0 and not p.stderr, (label,name,p.returncode,p.stderr[:200])
                        assert (wanted in p.stdout if wanted else not p.stdout), (label,name,p.stdout[:200])
                        if label == 'hook':
                            assert not backoff.exists()
                        if i >= 0:
                            values[name].append(ms)
                results[label] = {name:{'median_ms':round(statistics.median(v),3),
                    'p95_ms':round(sorted(v)[math.ceil(len(v)*.95)-1],3)} for name,v in values.items()}
            queued = list((a.path/'.team/outbox').glob('*.json'))
            assert len(queued)==(args.runs+3)*len(commands)
            assert f.query('SELECT COUNT(*) FROM sessions WHERE member_id=?',(a.key['memberId'],))[0][0]>=1
    print(json.dumps(dict(runs=args.runs,warmup=3,machine=platform.machine(),system=platform.mac_ver()[0],
            cli_sha256={k:hashlib.sha256(Path(v[-1]).read_bytes()).hexdigest() for k,v in commands.items()},
            results=results),indent=2))


if __name__ == '__main__':
    main()
