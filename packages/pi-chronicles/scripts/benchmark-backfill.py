#!/usr/bin/env python3
"""Benchmark guarded scans over synthetic sessions (Python 3.11+, Node 22.19+).

From the repo root, with a built service and release helper:
  p=packages/pi-chronicles
  python3 "$p/scripts/benchmark-backfill.py" --package "$p" \\
    --binary "$p/native/target/release/pi-chronicles"

Use the same script and case with --package and --binary from each build. Pilot
is the default; moderate and scale are opt-in. Scale requires 55 GiB free up
front. Run comparisons serially. Scratch is disposable and uses physical
/private/tmp on macOS.

Cold means an empty index, not cold OS caches. One search every 150 ms measures
when the first root's marker is observed, not when it committed. Scan timings
are socket request to complete reply, excluding generation and daemon startup.
The unchanged pass repeats the scan without writes to the corpus. This is not
the loaded probe: no live appends, read/status polling, or process telemetry.
"""

import argparse
import asyncio
import base64
import contextlib
import hashlib
import json
import os
from pathlib import Path
import random
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time

GIB = 1024**3
SEED = 116
# Small/large file counts, small/mean large entries, opaque and indexed-text
# bytes every fourth large entry. Same seed and distribution as the load probe.
CASES = {
    'pilot': (96, 6, 40, 400, 32768, 2048),
    'moderate': (960, 12, 70, 1800, 98304, 4096),
    'scale': (5868, 30, 72, 5887, 262144, 4096),
}


def line(obj):
    return json.dumps(obj, separators=(',', ':'), ensure_ascii=True).encode() + b'\n'


def message(entry, text, parent=None, opaque=None):
    blocks = [{'type': 'text', 'text': text}]
    if opaque is not None:
        blocks.append({'type': 'image', 'mimeType': 'image/png', 'data': opaque})
    return line({'type': 'message', 'id': entry, 'parentId': parent,
                 'timestamp': '2025-01-01T00:00:01Z',
                 'message': {'role': 'user' if opaque is not None or not parent else 'assistant',
                             'content': blocks, 'provider': 'synthetic', 'model': 'synthetic'}})


def generate(sessions, project, scenario, reserve):
    n_small, n_large, n_each, n_big, opaque_bytes, text_bytes = CASES[scenario]
    rng = random.Random(SEED)
    opaque_pool = base64.b64encode(rng.randbytes(12 * 1024**2)) if opaque_bytes else b''
    text_pool = ''.join(f'worker {i % 421} observed {rng.choice(("cache", "socket", "merge", "query", "write"))} '
                        f'progress at chunk {rng.randrange(100000)} for source path package/routes; '
                        for i in range(2600))
    bulk = sessions / 'bulk'
    bulk.mkdir()

    def header(name, cwd=project):
        return line({'type': 'session', 'version': 3, 'id': name, 'timestamp': '2025-01-01T00:00:00Z',
                     'cwd': str(cwd)})

    total = count = 0
    for i in range(n_small + n_large):
        reserve(1)
        group = bulk / f'{i // 80:03d}'
        group.mkdir(exist_ok=True)
        path = group / f'{i:05d}.jsonl'
        large = i >= n_small
        n = n_big * ((i - n_small) % 5 + 1) // 3 if large else n_each
        with path.open('wb') as stream:
            stream.write(header(f'synthetic{i:06d}'))
            for j in range(n):
                opaque = None
                if large and opaque_bytes and j % 4 == 0:
                    start = 4 * rng.randrange((len(opaque_pool) - opaque_bytes) // 4)
                    opaque = opaque_pool[start:start + opaque_bytes].decode('ascii')
                length = 300 + (text_bytes if large and j % 4 == 0 else 0)
                start = rng.randrange(len(text_pool) - length)
                text = f'zbulk{i:06d} topic{i % 17} step{j % 23} debugging chunk\n{text_pool[start:start + length]}'
                stream.write(message(f'm{j}', text, f'm{j-1}' if j else None, opaque))
                if large and j % 64 == 0:
                    reserve(1)
        total += path.stat().st_size
        count += n + 1
    early, late, excluded = (sessions / f'{name}.jsonl' for name in ('early', 'late', 'excluded'))
    for path in (early, late):
        path.write_bytes(header(path.stem) + message('seed', f'zseed{path.stem}'))
    rejected = project.parent / 'excluded-project'
    (rejected / '.pi').mkdir(parents=True)
    (rejected / '.pi/settings.json').write_text('{"pi-chronicles":{"history":{"enabled":false}}}')
    excluded.write_bytes(header('excluded', rejected) + message('excluded', 'zneverindexed'))
    return [early, bulk, late, excluded], {
        'files': n_small + n_large + 3, 'records': count + 6,
        'bytes': total + sum(p.stat().st_size for p in (early, late, excluded)),
    }


def expect(result, **expected):
    wrong = {key: (value, result.get(key)) for key, value in expected.items()
             if result.get(key) != value}
    if wrong:
        raise RuntimeError(f'Unexpected reply (expected, actual): {wrong}')


async def measure(daemon, sock, scan_args, corpus, reserve):
    # Use the shipped daemon's JSONL socket, without CLI autostart. Match the
    # stock client's scan/read time limits; never retry a lost scan reply.
    async def rpc(op, **fields):
        async with asyncio.timeout(900 if op == 'scan_history' else 30):
            reader, writer = await asyncio.open_unix_connection(str(sock), limit=2 * 1024**2)
            try:
                writer.write(line({'id': op, 'op': op, 'args': fields}))
                await writer.drain()
                reply = json.loads(await reader.readline())
                if reply.get('id') != op or reply.get('ok') is not True:
                    raise RuntimeError(f'{op}: {reply}')
                return reply['result']
            finally:
                writer.close()

    async with asyncio.timeout(12):
        while not sock.is_socket():
            reserve(1)
            if daemon.poll() is not None:
                raise RuntimeError(f'Daemon exited at startup: {daemon.returncode}')
            await asyncio.sleep(.02)
    expect(await rpc('ping'), pid=daemon.pid)
    expect(await rpc('status'), entryCount=0, sourceCount=0)
    files, entries = corpus['files'] - 1, corpus['records'] - 2
    scan_expected = dict(scanned=files + 1, excluded=1, errors=0, deferred=0,
                         malformed=0, busy=False, missingRoots=[])

    async def watch_disk():
        while True:
            reserve(1)
            await asyncio.sleep(.2)

    async def scan():
        result = await rpc('scan_history', **scan_args)
        return time.monotonic(), result

    async def first_searchable():
        while True:
            scan_already_replied = cold.done()
            hit = await rpc('search', query='zseedearly', limit=1)
            seen = time.monotonic()
            if hit['total']:
                expect(hit, total=1)
                expect(hit['hits'][0], entryId='seed', sessionId='early')
                return seen
            if scan_already_replied:
                raise RuntimeError('Early marker not searchable after a completed scan')
            await asyncio.sleep(.15)

    async with asyncio.TaskGroup() as tasks:
        guard = tasks.create_task(watch_disk())
        try:
            start = time.monotonic()
            cold = tasks.create_task(scan())
            probe = tasks.create_task(first_searchable())
            finished, result = await cold
            expect(result, **scan_expected, indexed=files, unchanged=0, added=entries)
            first = await probe
            expect(await rpc('status'), entryCount=entries, sourceCount=files)
            expect(await rpc('search', query='zneverindexed', limit=1), total=0)
            warm_start = time.monotonic()
            warm_end, result = await scan()
            expect(result, **scan_expected, indexed=0, unchanged=files, added=0)
            expect(await rpc('status'), entryCount=entries, sourceCount=files)
        finally:
            guard.cancel()
    expect(await rpc('shutdown'), stopped=True, pid=daemon.pid)
    return {'coldSeconds': round(finished - start, 3), 'unchangedSeconds': round(warm_end - warm_start, 3),
            'firstSearchableSeconds': round(first - start, 3), 'firstSearchableBeforeReply': first < finished,
            'entries': entries, 'indexedSources': files, 'unchangedSources': files, 'excludedSources': 1}


def run(args, scratch, reserve):
    home, agent, index, tmp, project = (scratch / name for name in ('home', 'agent', 'index', 'tmp', 'project'))
    sessions = agent / 'sessions'
    for directory in (home, agent, index, tmp, project, sessions):
        directory.mkdir(mode=0o700)
    env = {
        'PATH': os.defpath, 'HOME': str(home), 'TMPDIR': str(tmp), 'TMP': str(tmp), 'TEMP': str(tmp),
        'PI_CODING_AGENT_DIR': str(agent), 'PI_CHRONICLES_DIR': str(index),
        'PI_CHRONICLES_SESSION_ROOTS': str(sessions), 'PI_CHRONICLES_BIN': str(args.binary),
    }

    # Confirm the selected build maps this private index to a fresh stock socket
    # before it can contact or replace anything. Do not change its socket code.
    key = hashlib.sha256(os.fsencode(index)).hexdigest()[:24]
    sock = Path('/tmp') / f'pi-chronicles-{os.getuid()}' / f'{key}.sock'
    try:
        parent = sock.parent.lstat()
    except FileNotFoundError:
        pass  # The daemon can create the standard socket directory on first use.
    else:
        if not stat.S_ISDIR(parent.st_mode) or stat.S_IMODE(parent.st_mode) != 0o700 or parent.st_uid != os.getuid():
            raise RuntimeError(f'Unsafe socket directory: {sock.parent}')
    client = args.package / 'dist/extensions/chronicles/daemon-client.js'
    socket_path = subprocess.check_output([args.node, '--input-type=module', '-e',
        'const { daemonSocket } = await import(process.argv[1]); console.log(daemonSocket(process.argv[2]));',
        client.as_uri(), str(index)], cwd=scratch, env=env, text=True, timeout=12).strip()
    if socket_path != str(sock):
        raise RuntimeError('Selected package did not resolve to the expected disposable socket')

    roots, corpus = generate(sessions, project, args.case, reserve)
    reserve(max(2, 2 * corpus['bytes'] / GIB))
    if os.path.lexists(sock):
        raise RuntimeError(f'Socket path already exists: {sock}')
    request = {'roots': [str(root) for root in roots],
               'historyPolicy': {'agentDir': str(agent), 'cwd': str(project), 'projectTrusted': True}}
    daemon, stopped = None, False
    with (scratch / 'daemon.log').open('w+b') as log:
        try:
            daemon = subprocess.Popen([args.node, args.package / 'scripts/daemon.mjs', '--index-dir', index],
                                      cwd=scratch, env=env, stdin=subprocess.DEVNULL,
                                      stdout=log, stderr=log, start_new_session=True)
            report = asyncio.run(measure(daemon, sock, request, corpus, reserve))
            if daemon.wait(timeout=8) != 0 or os.path.lexists(sock):
                raise RuntimeError('Daemon did not shut down cleanly')
            reserve()
            stopped = True
            return {'case': args.case, 'seed': SEED, 'corpus': corpus, **report}
        finally:
            if daemon is not None and not stopped:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(daemon.pid, signal.SIGKILL)
                daemon.wait()
                # On forced exit Node may leave its socket. Never remove the shared directory.
                with contextlib.suppress(FileNotFoundError):
                    info = sock.lstat()
                    if stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid():
                        sock.unlink()
                log.seek(max(0, log.seek(0, os.SEEK_END) - 4096))
                sys.stderr.write(log.read().decode(errors='replace'))


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('--package', required=True, type=Path, help='Built pi-chronicles package directory')
    parser.add_argument('--binary', required=True, type=Path, help='Release helper from that build')
    parser.add_argument('--node', default=shutil.which('node'), type=Path, help='Node executable (default: from PATH)')
    parser.add_argument('--case', choices=CASES, default='pilot')
    args = parser.parse_args()
    for name in ('package', 'binary', 'node'):
        path = getattr(args, name)
        if path is None or not path.exists():
            parser.error(f'--{name} not found: {path}')
        setattr(args, name, path.resolve())
    for executable in (args.node, args.binary):
        if not executable.is_file() or not os.access(executable, os.X_OK):
            parser.error(f'Not executable: {executable}')
    for file in ('scripts/daemon.mjs', 'dist/extensions/chronicles/daemon-client.js',
                 'dist/extensions/chronicles/service/server.js'):
        if not (args.package / file).is_file():
            parser.error(f'Build the service first: missing {args.package / file}')
    root = Path('/private/tmp' if sys.platform == 'darwin' else '/tmp')
    if sys.platform not in ('darwin', 'linux') or Path('/tmp').resolve() != root or root.resolve() != root:
        parser.error(f'Expected /tmp to resolve to physical {root} on macOS or Linux')

    interrupted = None

    def interrupt(number, _frame):
        nonlocal interrupted
        interrupted = signal.Signals(number).name

    def reserve(extra_gib=0):
        if interrupted:
            raise RuntimeError(f'Interrupted by {interrupted}')
        available = shutil.disk_usage(root).free / GIB
        if available < 20 + extra_gib:
            raise RuntimeError(f'Disk guard: {available:.1f} GiB free, need {20 + extra_gib:.1f} GiB')

    os.umask(0o077)
    for signum in (signal.SIGINT, signal.SIGTERM):
        signal.signal(signum, interrupt)
    reserve(35 if args.case == 'scale' else 2)
    with tempfile.TemporaryDirectory(dir=root, prefix='chronicles-backfill-') as scratch:
        report = run(args, Path(scratch), reserve)
    print(json.dumps(report, indent=2))


if __name__ == '__main__':
    main()
