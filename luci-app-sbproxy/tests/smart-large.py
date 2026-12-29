"""Run with OpenWrt ucode, LuCI's luci.http module, and curl installed."""
import collections
import http.server
import json
import pathlib
import subprocess
import tempfile
import threading
import time
import urllib.parse


SCRIPTS = pathlib.Path(__file__).resolve().parents[1] / 'root/etc/sbproxy/scripts'
SECRET = "test'secret"
FAILURE = b'ERROR [123 965ms] connection: connection download closed: remote: network is unreachable\n'
GROUPS = 6
NODES = 512


def wait_for(callback, proc, seconds=8):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline and proc.poll() is None:
        value = callback()
        if value:
            return value
        time.sleep(0.02)
    raise AssertionError(f'timed out waiting for daemon (exit={proc.poll()})')


def main(directory):
    directory = pathlib.Path(directory)
    log = directory / 'sing-box-c.log'
    plan = directory / 'plan.json'
    status = directory / 'plan.json.status'
    groups = [dict(tag=f'group {i}', fallback=f'fallback {i}', bandwidth=False,
                   nodes=[f'{i}-node-{j:04d}-long-display-name' for j in range(NODES)])
              for i in range(GROUPS)]
    selectors = {g['tag']: dict(now=g['nodes'][0], all=g['nodes']) for g in groups}
    selectors[groups[-1]['tag']]['now'] = groups[-1]['fallback']
    selectors[groups[-1]['fallback']] = dict(now=groups[-1]['nodes'][0], all=groups[-1]['nodes'])
    nodes = {name: dict(type='Shadowsocks', udp=True, name=name,
                        history=[dict(time='2026-12-29T03:37:04Z', delay=250)])
             for group in groups for name in group['nodes']}
    inventory = dict(proxies={**nodes, **selectors})
    inventory_size = len(json.dumps(inventory).encode())
    checked = collections.defaultdict(collections.Counter)
    selector_reads = collections.defaultdict(list)
    bytes_read = collections.Counter()
    premature_writes = []
    switches = []
    cycle = 0
    snapshots = {}

    class Clash(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def reply(self, payload=None, code=200):
            body = json.dumps(payload).encode() if payload is not None else b''
            self.send_response(code)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return len(body)

        def do_GET(self):
            nonlocal cycle
            if self.headers.get('Authorization') != f'Bearer {SECRET}':
                self.reply(code=401)
                return
            path = urllib.parse.unquote(urllib.parse.urlsplit(self.path).path)
            if path == '/proxies':
                self.reply(inventory)
                premature_writes.append('full inventory requested')
                return
            tag = path.removeprefix('/proxies/')
            if tag == groups[0]['tag']:
                cycle += 1
                snapshots[cycle] = status.stat().st_ino if status.exists() else None
            current = status.stat().st_ino if status.exists() else None
            if current != snapshots.get(cycle):
                premature_writes.append(path)
            if tag.endswith('/delay'):
                node = tag.removesuffix('/delay')
                checked[cycle][node] += 1
                self.reply(dict(delay=50 if '-0000-' in node else 250))
            else:
                selector_reads[cycle].append(tag)
                code = 200 if tag in selectors else 404
                bytes_read[cycle] += self.reply(selectors.get(tag), code)

        def do_PUT(self):
            tag = urllib.parse.unquote(self.path.removeprefix('/proxies/'))
            if self.headers.get('Authorization') != f'Bearer {SECRET}' or tag not in selectors:
                self.reply(code=401)
                return
            node = json.loads(self.rfile.read(int(self.headers['Content-Length'])))['name']
            switches.append((cycle, tag, node))
            selectors[tag]['now'] = node
            self.reply(code=204)

    log.write_bytes(b'DEBUG before failure\n' * 3000 + FAILURE)
    server = http.server.HTTPServer(('127.0.0.1', 0), Clash)
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    plan.write_text(json.dumps(dict(api_port=server.server_port, api_secret=SECRET, log_path=str(log),
                                   node_types={group['nodes'][0]: 'anytls' if i == 0 else 'socks'
                                               for i, group in enumerate(groups)},
                                   groups=groups + [dict(tag='missing', fallback='none', nodes=[])])))
    proc = subprocess.Popen(['ucode', '-L', str(SCRIPTS), str(SCRIPTS / 'smart_select.uc'), str(plan)])
    try:
        wait_for(status.exists, proc)
        first = json.loads(status.read_text())
        target = groups[0]['nodes'][0]
        assert len(first) == GROUPS and first[groups[0]['tag']]['samples'][target]['session_failures'] == 1
        assert [entry for entry in switches if entry[1] == groups[0]['tag']] == []
        with log.open('ab') as writer:
            writer.write(FAILURE.replace(b'[123 ', b'[124 '))
            writer.flush()
            log_inode = log.stat().st_ino
            subprocess.run([str(SCRIPTS / 'clean_log.sh'), str(directory), '--once'], check=True)
            assert log.stat().st_ino == log_inode and log.stat().st_size <= 32864
        status_inode = status.stat().st_ino
        wait_for(lambda: status.stat().st_ino != status_inode, proc, 13)
        second = json.loads(status.read_text())
        assert snapshots == {1: None, 2: status_inode}
        assert not premature_writes, premature_writes
        assert [entry[:2] for entry in switches if entry[1] == groups[0]['tag']] == [(2, groups[0]['tag'])]
        for group in groups:
            assert second[group['tag']]['cursor'] == 8
            for cycle_number, offset in ((1, 0), (2, 4)):
                for node in group['nodes'][offset:offset + 4]:
                    assert checked[cycle_number][node] == 3, (cycle_number, node)
        assert len(selector_reads[1]) == GROUPS + 2
        assert len(selector_reads[2]) == GROUPS + 1
        assert max(bytes_read.values()) < inventory_size
        print(f'{GROUPS} groups × {NODES} nodes: {inventory_size} bytes full inventory versus '
              f'{bytes_read[1]}/{bytes_read[2]} bytes from selector endpoints, '
              f'{GROUPS} versus 1 full status write per cycle, missing selector skipped, '
              'rotating probes covered eight nodes per group and a fresh error after compaction triggered failover')
    except AssertionError:
        print(f'daemon fixture requests: {dict(selector_reads)}, status boundary violations: {premature_writes}', flush=True)
        raise
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        server.shutdown()
        worker.join()
        server.server_close()


if __name__ == '__main__':
    with tempfile.TemporaryDirectory() as tmp:
        main(tmp)
