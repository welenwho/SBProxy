#!/usr/bin/env python3
"""Exercise the update entry point using only temporary config and service fixtures."""
import base64
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest


SCRIPTS = Path(__file__).resolve().parents[1] / 'root/etc/sbproxy/scripts'
UCODE = os.environ.get('UCODE') or shutil.which('ucode')
SOURCE_A = 'https://a.example/feed?token=private-token-a'
SOURCE_B = 'https://b.example/feed?token=private-token-b'


def executable(path, text):
    path.write_text(text)
    path.chmod(0o755)


def md5(value):
    return hashlib.md5(value.encode()).hexdigest()


def node_id(url, label, occurrence=1):
    suffix = '' if occurrence == 1 else ':' + str(occurrence)
    return md5(f'{md5(url)}:{label}{suffix}')


def mihomo(label, server=None):
    return {'name': label, 'type': 'http', 'server': server or label + '.example', 'port': 443}


def proxy_list(*nodes):
    return ('proxies: # providers\n' + ''.join('  - ' + json.dumps(node) + '\n' for node in nodes)
            + 'mixed-port: 7890\n')


class UpdateFixture(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.bin = self.root / 'bin'
        self.bin.mkdir()
        self.run_dir = self.root / 'run'
        self.events = self.root / 'events'
        self.log = self.run_dir / 'sbproxy.log'
        self.wrapper = self.root / 'update_subscriptions.sh'
        self.wrapper.write_text((SCRIPTS / self.wrapper.name).read_text()
                                .replace('/etc/sbproxy/scripts', str(self.root))
                                .replace('/etc/init.d/sbproxy', str(self.bin / 'service'))
                                .replace('/var/run/sbproxy', str(self.run_dir)))
        self.env = {**os.environ, 'PATH': str(self.bin) + ':' + os.environ['PATH'],
                    'TEST_ROOT': str(self.root), 'SBPROXY_RESOURCES_UPDATED': '0'}
        (self.root / 'running').touch()
        executable(self.bin / 'service', '''#!/bin/sh
case "$1" in
running) test -f "$TEST_ROOT/running" ;;
restart)
    if kill -0 "$(cat "$TEST_ROOT/parser-pid")" 2>/dev/null; then
        echo parser-still-running >> "$TEST_ROOT/events"
        exit 1
    fi
    echo restart-after-parser-exit >> "$TEST_ROOT/events"
    while [ -f "$TEST_ROOT/hold-restart" ]; do sleep 0.01; done
    test ! -f "$TEST_ROOT/restart-fails"
    ;;
esac
''')
        if not shutil.which('flock'):
            executable(self.bin / 'flock', '''#!/usr/bin/env python3
import fcntl
import sys
try:
    fcntl.flock(int(sys.argv[2]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
''')

    def update(self, **settings):
        return subprocess.run(['sh', self.wrapper], env={**self.env, **settings},
                              capture_output=True, text=True, timeout=30)

    def assert_restart(self, expected):
        events = self.events.read_text().splitlines()
        self.assertEqual(events, ['parse'] + (['restart-after-parser-exit'] if expected else []))
        self.events.unlink()


class WrapperTests(UpdateFixture):
    def setUp(self):
        super().setUp()
        executable(self.bin / 'ucode', '''#!/bin/sh
echo "$$" > "$TEST_ROOT/parser-pid"
echo parse >> "$TEST_ROOT/events"
if [ "${STOP_DURING_PARSE:-0}" = 1 ]; then rm "$TEST_ROOT/running"; fi
if [ "${WARN:-0}" = 1 ]; then echo partial-mihomo; fi
exit "${PARSER_STATUS:-0}"
''')

    def test_status_and_restart_matrix(self):
        for parsed, resources, expected, restart in [
            ('0', '0', 0, False), ('3', '0', 0, True), ('1', '0', 1, False),
            ('0', '1', 0, True), ('3', '1', 0, True), ('1', '1', 1, True),
            ('4', '1', 0, False), ('127', '1', 127, False),
        ]:
            with self.subTest(parsed=parsed, resources=resources):
                result = self.update(PARSER_STATUS=parsed, SBPROXY_RESOURCES_UPDATED=resources,
                                     WARN='1')
                self.assertEqual(result.returncode, expected)
                self.assertEqual(result.stdout, 'partial-mihomo\n')
                self.assert_restart(restart)

    def test_restart_failure_and_stop_during_update(self):
        (self.root / 'restart-fails').touch()
        self.assertEqual(self.update(PARSER_STATUS='3').returncode, 1)
        self.assert_restart(True)
        self.assertIn('Failed to restart SBProxy', self.log.read_text())
        self.assertEqual(self.update(PARSER_STATUS='3', STOP_DURING_PARSE='1').returncode, 0)
        self.assert_restart(False)
        self.assertEqual(self.update(PARSER_STATUS='1', SBPROXY_RESOURCES_UPDATED='1').returncode, 1)
        self.assert_restart(False)

    def test_lock_covers_application_after_parser_exit(self):
        hold = self.root / 'hold-restart'
        hold.touch()
        with subprocess.Popen(['sh', self.wrapper], env={**self.env, 'PARSER_STATUS': '3'}) as job:
            try:
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    if self.events.exists() and 'restart-after-parser-exit' in self.events.read_text():
                        break
                    time.sleep(0.02)
                else:
                    self.fail('The first update did not reach application')
                self.assertEqual(self.update().returncode, 2)
                self.assert_restart(True)
            finally:
                hold.unlink()
            self.assertEqual(job.wait(timeout=5), 0)


@unittest.skipUnless(UCODE, 'set UCODE to a host ucode binary with fs and digest modules')
class ParserTests(UpdateFixture):
    def setUp(self):
        super().setUp()
        self.config = self.root / 'config.json'
        self.env['TEST_UCODE'] = UCODE
        self.modules = Path(__file__).resolve().parent / 'fixtures/subscription-update'
        executable(self.bin / 'ucode', '''#!/bin/sh
echo "$$" > "$TEST_ROOT/parser-pid"
echo parse >> "$TEST_ROOT/events"
exec "$TEST_UCODE" -L "$TEST_ROOT" -L "$TEST_MODULES" "$@"
''')
        self.env['TEST_MODULES'] = str(self.modules)
        (self.root / 'sbproxy.uc').write_text((SCRIPTS / 'sbproxy.uc').read_text()
                                             .replace('/var/run/sbproxy', str(self.run_dir))
                                             .replace('/usr/bin/curl', str(self.bin / 'curl'))
                                             .replace('/sbin/validate_data', str(self.bin / 'validate_data')))
        (self.root / 'update_subscriptions.uc').write_text((SCRIPTS / 'update_subscriptions.uc').read_text())
        executable(self.bin / 'curl', '''#!/bin/sh
for url do :; done
case "$url" in
    https://a.example/*) cat "$TEST_ROOT/response-a" ;;
    https://b.example/*) cat "$TEST_ROOT/response-b" ;;
    *) exit 1 ;;
esac
''')
        executable(self.bin / 'validate_data', '#!/bin/sh\ntest -n "$2"\n')

    def prepare(self, *urls):
        self.config.write_text(json.dumps({
            'subscription': {'.type': 'sbproxy', 'subscription_url': list(urls)},
            'config': {'.type': 'sbproxy', 'main_node': 'nil'},
        }))

    def response(self, content, source='a'):
        (self.root / f'response-{source}').write_text(content)

    def state(self):
        return json.loads(self.config.read_text())

    def assert_updated(self, code=0, stdout=''):
        result = self.update()
        log = self.log.read_text()
        self.assertEqual(result.returncode, code, log)
        self.assertEqual(result.stdout, stdout)
        for secret in ('private-token-a', 'private-token-b', 'private-proxy-credential'):
            self.assertNotIn(secret, log + result.stdout + result.stderr)

    def test_partial_source_keeps_nodes_references_and_duplicate_ids(self):
        self.prepare(SOURCE_A + '#old-alias', SOURCE_A + '#duplicate', SOURCE_B)
        self.response(proxy_list(mihomo('shared', 'old-one.example'), mihomo('shared', 'old-two.example'),
                                 mihomo('gone')))
        self.response(proxy_list(mihomo('other'), mihomo('other-gone')), 'b')
        self.assert_updated()
        self.assert_restart(True)
        state = self.state()
        first, second = node_id(SOURCE_A, 'shared'), node_id(SOURCE_A, 'shared', 2)
        missing = node_id(SOURCE_A, 'gone')
        other = node_id(SOURCE_B, 'other')
        state['subscription']['subscription_url'][0] = SOURCE_A + '#new-alias'
        state['config'].update(main_node=second, main_urltest_nodes=[first, missing])
        state['routing'] = {'.type': 'routing_node', 'enabled': '1', 'node': 'urltest', 'urltest_nodes': [missing]}
        state['diversion'] = {'.type': 'domain_route', 'enabled': '1', 'node': missing}
        state[second]['bind_interface'] = 'wan'
        self.config.write_text(json.dumps(state))
        self.response('proxies:\n  - name: shared\n    password: private-proxy-credential\n'
                      '    nested:\n      - ' + json.dumps(mihomo('not-a-proxy')) + '\n'
                      '  - ' + json.dumps(mihomo('shared', 'old-two.example')) + '\n'
                      '  - {invalid: private-proxy-credential}\n'
                      '  - ' + json.dumps(mihomo('new')) + '\nproxy-groups: []\n')
        self.response(proxy_list(mihomo('other', 'changed.example')), 'b')
        self.assert_updated(stdout='partial-mihomo\n')
        self.assert_restart(True)
        partial = self.state()
        for key in (first, second, missing, 'config', 'routing', 'diversion'):
            self.assertEqual(partial[key], state[key])
        self.assertIn(node_id(SOURCE_A, 'new'), partial)
        self.assertNotIn(node_id(SOURCE_A, 'not-a-proxy'), partial)
        self.assertEqual(partial[other]['address'], 'changed.example')
        self.assertNotIn(node_id(SOURCE_B, 'other-gone'), partial)
        self.assertIn('subscription #1 was only partially parsed', self.log.read_text())

        self.response(proxy_list(mihomo('shared', 'fresh.example'), mihomo('shared', 'old-two.example'),
                                 mihomo('shared', 'old-two.example'), mihomo('new')))
        self.assert_updated()
        self.assert_restart(True)
        complete = self.state()
        self.assertNotIn(missing, complete)
        self.assertNotIn(node_id(SOURCE_A, 'shared', 3), complete)
        self.assertEqual(complete[first]['address'], 'fresh.example')
        self.assertEqual(complete[second]['bind_interface'], 'wan')
        self.assertEqual(complete['config']['main_node'], second)
        self.assertEqual(complete['config']['main_urltest_nodes'], [first])
        self.assert_updated()
        self.assert_restart(False)

    def test_empty_failed_and_wholly_unreadable_sources(self):
        self.prepare(SOURCE_A, SOURCE_B)
        self.response(proxy_list(mihomo('retained')))
        self.response(proxy_list(mihomo('other')), 'b')
        self.assert_updated()
        self.assert_restart(True)
        old = self.state()
        for content, warning in [('', ''), ('[]', ''), ('[{', ''), ('proxies: []\n', ''),
                                 ('proxies:\n- name: unread\n  type: http\n', 'partial-mihomo\n')]:
            with self.subTest(content=content):
                self.response(content)
                self.assert_updated(stdout=warning)
                self.assert_restart(False)
                self.assertEqual(self.state(), old)
        (self.root / 'response-a').unlink()
        self.response('[]', 'b')
        self.assert_updated(code=1)
        self.assert_restart(False)
        self.assertEqual(self.state(), old)

    def test_legacy_formats_and_near_limit_bodies(self):
        self.prepare(SOURCE_A)
        config = self.state()
        config['subscription']['subscription_url'] = SOURCE_A
        self.config.write_text(json.dumps(config))
        sip008 = {'remarks': 'sip008', 'server': 'legacy.example', 'server_port': 443,
                  'method': 'aes-128-gcm', 'password': 'fixture-secret'}
        document = json.dumps({'servers': [{**sip008, 'padding': 'x' * 16300}] * 250})
        self.assertTrue(3.9 * 1024**2 < len(document) < 4 * 1024**2)
        self.response(document)
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'sip008'), self.state())
        self.assertEqual(len(self.state()), 3)

        share_link = 'http://legacy.example:443?padding=' + 'x' * 12000 + '#share\n'
        encoded = base64.b64encode((share_link * 260).encode()).decode()
        self.assertTrue(3.9 * 1024**2 < len(encoded) < 4 * 1024**2)
        self.response(encoded)
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'share'), self.state())
        self.assertEqual(len(self.state()), 3)

        self.response(base64.b64encode(proxy_list(mihomo('encoded-yaml')).encode()).decode())
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'encoded-yaml'), self.state())
        self.response(json.dumps(['http://legacy.example:443#json-link']))
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'json-link'), self.state())

        self.response('proxies:\n- ' + json.dumps(mihomo('indentless')) + '\nproxy-groups: []\n')
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'indentless'), self.state())


if __name__ == '__main__':
    unittest.main()
