#!/usr/bin/env python3
"""Exercise the update entry point using only temporary config and service fixtures."""
import base64
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest
from zipfile import ZipFile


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
        self.install_script(SCRIPTS / 'update_jobs.sh')
        self.wrapper = self.install_script(SCRIPTS / 'update_subscriptions.sh')
        self.env = {**os.environ, 'PATH': str(self.bin) + ':' + os.environ['PATH'],
                    'TEST_ROOT': str(self.root)}
        self.install_script(SCRIPTS.parents[2] / 'usr/libexec/sbproxy-subscription-update')
        self.install_job_supervisor()
        (self.root / 'running').touch()
        executable(self.bin / 'service', '''#!/bin/sh
case "$1" in
running) test -f "$TEST_ROOT/running" ;;
restart|reload)
    if [ -f "$TEST_ROOT/parser-pid" ] && kill -0 "$(cat "$TEST_ROOT/parser-pid")" 2>/dev/null; then
        echo parser-still-running >> "$TEST_ROOT/events"
        exit 1
    fi
    echo "$1-after-parser-exit" >> "$TEST_ROOT/events"
    while [ -f "$TEST_ROOT/hold-restart" ]; do sleep 1; done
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

    def install_script(self, source):
        target = self.root / source.name
        executable(target, source.read_text()
                   .replace('/etc/sbproxy/scripts', str(self.root))
                   .replace('/etc/init.d/sbproxy', str(self.bin / 'service'))
                   .replace('/usr/libexec/sbproxy-subscription-update', str(self.root / 'sbproxy-subscription-update'))
                   .replace('/var/run/sbproxy-subscription-update', str(self.root / 'subscription-result'))
                   .replace('/var/run/sbproxy-resource-update', str(self.root / 'manual-result'))
                   .replace('/var/run/sbproxy', str(self.run_dir))
                   .replace('/usr/bin/curl', str(self.bin / 'curl')))
        return target


    def install_job_supervisor(self):
        executable(self.bin / 'ubus', '''#!/usr/bin/env python3
import json
import os
from pathlib import Path
import subprocess
import sys

root = Path(os.environ['TEST_ROOT'])
active = root / 'job-command'
args = sys.argv[3:] if sys.argv[1] == '-t' else sys.argv[1:]
if args[:3] == ['call', 'service', 'add']:
    command = json.loads(args[3])['instances']['worker']['command']
    active.write_text(json.dumps(command))
    subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, start_new_session=True)
elif args[:3] == ['call', 'service', 'list']:
    command = json.loads(active.read_text()) if active.is_file() else []
    status = root / f'subscription-result/ticket.{command[-1]}' if command else None
    state = status.read_text().splitlines() if status and status.exists() else []
    running = bool(state and state[0] == 'pending')
    worker = {'running': running, 'command': command}
    print(json.dumps({'sbproxy-subscription-update': {'instances': {'worker': worker}}}))
else:
    sys.exit(1)
''')
        executable(self.bin / 'jsonfilter', '''#!/usr/bin/env python3
import json
import sys
worker = json.load(sys.stdin)['sbproxy-subscription-update']['instances']['worker']
selector = sys.argv[2]
if selector.endswith('.running'):
    print(str(worker['running']).lower())
elif selector.endswith('.command[1]') and len(worker['command']) > 1:
    print(worker['command'][1])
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
        for parsed, expected, restart in [
            ('0', 0, False), ('3', 0, True), ('1', 1, False),
            ('4', 0, False), ('127', 127, False),
        ]:
            with self.subTest(parsed=parsed):
                result = self.update(PARSER_STATUS=parsed, WARN='1')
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
        self.assertEqual(self.update(PARSER_STATUS='1').returncode, 1)
        self.assert_restart(False)

    def test_result_store_prunes_expired_and_oldest_tickets(self):
        store = self.root / 'subscription-result'
        store.mkdir()
        now = time.time()
        for i in range(32):
            ticket = store / f'ticket.{i:012d}'
            ticket.write_text('0\npartial-mihomo\n')
            os.utime(ticket, (now - 32 + i, now - 32 + i))
        expired = store / 'ticket.EXPIRED00001'
        expired.write_text('0\n\n')
        os.utime(expired, (now - 1000, now - 1000))
        (store / 'ticket.PENDING00001').write_text('pending\n\n')
        self.assertEqual(self.update().returncode, 0)
        self.assert_restart(False)
        self.assertEqual(len(list(store.glob('ticket.*'))), 32)
        self.assertFalse(expired.exists())
        self.assertFalse((store / 'ticket.PENDING00001').exists())
        self.assertFalse((store / 'ticket.000000000000').exists())
        recent = subprocess.run(['sh', self.wrapper, '--status', '000000000031'], env=self.env,
                                capture_output=True, text=True, timeout=5)
        self.assertEqual((recent.returncode, recent.stdout), (0, 'partial-mihomo\n'))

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
        common = (SCRIPTS / 'sbproxy.uc').read_text().replace('/var/run/sbproxy', str(self.run_dir))
        common = common.replace('/usr/bin/curl', str(self.bin / 'curl'))
        if not os.access('/sbin/validate_data', os.X_OK):
            common = common.replace('/sbin/validate_data', str(self.bin / 'validate_data'))
        (self.root / 'sbproxy.uc').write_text(common)
        (self.root / 'update_subscriptions.uc').write_text((SCRIPTS / 'update_subscriptions.uc').read_text())
        executable(self.bin / 'curl', '''#!/bin/sh
for url do :; done
case "$url" in
    https://a.example/*)
        if [ -f "$TEST_ROOT/hold-download" ]; then
            touch "$TEST_ROOT/downloading"
            while [ -f "$TEST_ROOT/hold-download" ]; do sleep 1; done
        fi
        cat "$TEST_ROOT/response-a"
        ;;
    https://b.example/*) cat "$TEST_ROOT/response-b" ;;
    */releases/latest) echo "https://resource.example/releases/tag/$(cat "$TEST_ROOT/version")" ;;
    */commits/*.atom) echo '<updated>2026-11-18T01:02:03Z</updated>' ;;
    *.srs\\?*|*/zip/*)
        while [ "$1" != -o ]; do shift; done
        case "$url" in
            *geoip-cn.srs*)
                case "${SERVICE_DURING_DOWNLOAD:-}" in
                    start) touch "$TEST_ROOT/running" ;;
                    stop) rm -f "$TEST_ROOT/running" ;;
                esac
                ;;
        esac
        case "$url" in
            *.srs\\?*) cp "$TEST_ROOT/rule.srs" "$2" ;;
            *) cp "$TEST_ROOT/dashboard.zip" "$2" ;;
        esac
        ;;
    *) exit 1 ;;
esac
''')
        executable(self.bin / 'validate_data', '''#!/bin/sh
case "$1:$2" in host:*' '*|host:*/*|host:*.) exit 1 ;; esac
test -n "$2"
''')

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

    def prepare_cron(self, *urls):
        self.prepare(*urls)
        self.cron = self.install_script(SCRIPTS / 'update_crond.sh')
        self.install_script(SCRIPTS / 'update_resources.sh')
        self.manual_resources = self.install_script(SCRIPTS.parents[2] / 'usr/libexec/sbproxy-resource-update')
        self.resource_dir = self.root / 'resources'
        self.resource_result = self.run_dir / 'update_resources.result'
        self.env.update(RUN_DIR=str(self.run_dir), RESOURCES_DIR=str(self.resource_dir),
                        DASHBOARD_DIR=str(self.root / 'active'),
                        SINGBOX_DASHBOARD_DIR=str(self.root / 'dashboard'),
                        YACD_DASHBOARD_DIR=str(self.root / 'yacd'),
                        METACUBEXD_DASHBOARD_DIR=str(self.root / 'metacubexd'),
                        SING_BOX=str(self.bin / 'sing-box'), DASHBOARD_SELECT='/bin/false')
        executable(self.bin / 'uci', '#!/bin/sh\nexit 1\n')
        executable(self.bin / 'sing-box', '#!/bin/sh\n[ "$(cat "$3")" = rules ]\n')
        (self.root / 'rule.srs').write_text('rules\n')
        self.resource_version('20261118')
        with ZipFile(self.root / 'dashboard.zip', 'w') as archive:
            archive.writestr('upstream/index.html', '<html>fixture</html>')

    def resource_version(self, value):
        (self.root / 'version').write_text(value + '\n')

    def scheduled_update(self):
        return subprocess.run(['sh', self.cron], env=self.env, capture_output=True,
                              text=True, timeout=30)

    def test_scheduled_partial_resources_and_subscription_reconcile_once(self):
        self.prepare_cron(SOURCE_A)
        self.response(proxy_list(mihomo('old')))
        self.assert_updated()
        self.assert_restart(True)
        old_id = node_id(SOURCE_A, 'old')
        state = self.state()
        state['config']['main_node'] = old_id
        self.config.write_text(json.dumps(state))
        (self.root / 'dashboard.zip').unlink()
        self.response('proxies:\n  - name: unread\n  - ' + json.dumps(mihomo('new')) + '\n')
        result = self.scheduled_update()
        self.assertEqual(result.stdout, 'partial-mihomo\n', result.stderr)
        self.assertIn('status=4\n', self.resource_result.read_text())
        self.assertIn('failed=dashboard,yacd,metacubexd\n', self.resource_result.read_text())
        self.assertEqual(self.state()['config']['main_node'], old_id)
        self.assertEqual(self.state()[old_id], state[old_id])
        self.assert_restart(True)
        self.assertEqual(list(self.run_dir.glob('resources-update.*')), [])

        self.response(proxy_list(mihomo('new')))
        self.scheduled_update()
        self.assertNotIn(old_id, self.state())
        self.assertEqual(self.state()['config']['main_node'], node_id(SOURCE_A, 'new'))
        self.assert_restart(True)

    def test_scheduled_updates_apply_resources_with_failed_or_unchanged_subscriptions(self):
        self.prepare_cron(SOURCE_A)
        self.response(proxy_list(mihomo('unchanged')))
        self.assert_updated()
        self.assert_restart(True)
        old = self.state()
        self.scheduled_update()
        self.assertIn('status=0\n', self.resource_result.read_text())
        self.assert_restart(True)
        self.assertEqual(self.state(), old)
        self.scheduled_update()
        self.assertIn('status=3\n', self.resource_result.read_text())
        self.assert_restart(False)

        self.resource_version('20261119')
        self.response('[]')
        self.assertEqual(self.scheduled_update().returncode, 1)
        self.assertIn('status=0\n', self.resource_result.read_text())
        self.assertIn('Subscription update failed with exit code 1.', self.log.read_text())
        self.assert_restart(True)
        self.assertEqual(self.state(), old)

        (self.root / 'running').unlink()
        self.resource_version('20261120')
        self.response(proxy_list(mihomo('changed')))
        self.scheduled_update()
        self.assertIn('status=0\n', self.resource_result.read_text())
        self.assert_restart(False)
        self.assertIn(node_id(SOURCE_A, 'changed'), self.state())


    def test_resources_apply_to_service_started_during_download(self):
        self.prepare_cron(SOURCE_A)
        self.response(proxy_list(mihomo('new')))
        running = self.root / 'running'
        running.unlink()
        self.env['SERVICE_DURING_DOWNLOAD'] = 'start'
        self.assertEqual(self.scheduled_update().returncode, 0)
        self.assert_restart(True)

        running.unlink()
        self.resource_version('20261119')
        manual = subprocess.run(['sh', self.manual_resources, 'geoip_cn', 'job-id'],
                                env=self.env, capture_output=True, text=True, timeout=30)
        self.assertEqual(manual.returncode, 0, manual.stderr)
        self.assertIn('status=0\napply_failed=0\n', (self.root / 'manual-result/result').read_text())
        self.assertEqual(self.events.read_text(), 'reload-after-parser-exit\n')
        self.events.unlink()

        self.env['SERVICE_DURING_DOWNLOAD'] = 'stop'
        self.resource_version('20261120')
        self.assertEqual(self.scheduled_update().returncode, 0)
        self.assert_restart(False)
        self.assertFalse(running.exists())

    def test_scheduled_resource_lock_ignores_stale_result(self):
        self.prepare_cron(SOURCE_A)
        self.response(proxy_list(mihomo('current')))
        self.assert_updated()
        self.assert_restart(True)
        self.resource_result.write_text('status=0\ncore_updated=1\n')
        with (self.run_dir / 'update_resources.lock').open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.scheduled_update()
        self.assert_restart(False)
        self.assertFalse(self.resource_dir.exists())

    def test_resource_jobs_do_not_apply_while_manual_subscription_parses(self):
        self.prepare_cron(SOURCE_A)
        self.response(proxy_list(mihomo('new')))
        hold = self.root / 'hold-download'
        hold.touch()
        with subprocess.Popen(['sh', self.wrapper], env=self.env) as job:
            try:
                for _ in range(250):
                    if (self.root / 'downloading').exists():
                        break
                    time.sleep(0.02)
                else:
                    self.fail('The subscription download did not start')
                result = self.scheduled_update()
                self.assertEqual(self.events.read_text(), 'parse\n', self.log.read_text())
                self.assertEqual(result.returncode, 2)
                self.assertFalse(self.resource_dir.exists())
                manual = subprocess.run(['sh', self.manual_resources, 'geoip_cn', 'job-id'],
                                        env=self.env, capture_output=True, text=True, timeout=30)
                self.assertEqual(manual.returncode, 0, manual.stderr)
                self.assertIn('status=2\n', (self.root / 'manual-result/result').read_text())
                self.assertFalse(self.resource_dir.exists())
            finally:
                hold.unlink()
            self.assertEqual(job.wait(timeout=5), 0)
        self.assert_restart(True)

    def test_scheduled_resources_reload_once_when_no_subscriptions(self):
        self.prepare_cron()
        (self.root / 'running').unlink()
        self.env['SERVICE_DURING_DOWNLOAD'] = 'start'
        self.scheduled_update()
        self.assertEqual(self.events.read_text(), 'parse\nreload-after-parser-exit\n')
        self.scheduled_update()
        self.assertEqual(self.events.read_text(), 'parse\nreload-after-parser-exit\nparse\n')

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

    def test_mihomo_objects_without_usable_endpoints_preserve_nodes(self):
        self.prepare(SOURCE_A)
        self.response(proxy_list(mihomo('retained'), mihomo('old-other')))
        self.assert_updated()
        self.assert_restart(True)
        old = self.state()
        self.response(proxy_list({'name': 'retained', 'type': 'http', 'port': 443},
                                 {'name': 'old-other', 'type': 'fixture-unsupported'},
                                 mihomo('new')))
        self.assert_updated(stdout='partial-mihomo\n')
        self.assert_restart(True)
        state = self.state()
        for label in ('retained', 'old-other'):
            key = node_id(SOURCE_A, label)
            self.assertEqual(state[key], old[key])
        self.assertIn(node_id(SOURCE_A, 'new'), state)

    def test_partial_mihomo_updates_only_confirmed_existing_nodes(self):
        self.prepare(SOURCE_A, SOURCE_B)
        self.response(proxy_list(mihomo('working', 'old.example'), mihomo('keep'),
                                 mihomo('address'), mihomo('port'), mihomo('protocol'),
                                 mihomo('shared', 'first.example'), mihomo('shared', 'second.example'),
                                 mihomo('duplicate')))
        self.response(proxy_list(mihomo('other'), mihomo('remove-from-b')), 'b')
        self.assert_updated()
        self.assert_restart(True)
        old = self.state()
        working, keep = (node_id(SOURCE_A, label) for label in ('working', 'keep'))
        old['config'].update(main_node=working, main_urltest_nodes=[working, keep])
        old['routing'] = {'.type': 'routing_node', 'enabled': '1', 'node': 'urltest', 'urltest_nodes': [keep]}
        old['diversion'] = {'.type': 'domain_route', 'enabled': '1', 'node': keep}
        old[working]['domain_strategy'] = 'ipv4_only'
        old[working]['label'] = 'Working local display'
        self.config.write_text(json.dumps(old))

        self.response(proxy_list(mihomo('working', 'new.example'), {'name': 'keep', 'type': 'direct'},
                                 mihomo('address', 'bad host'), {**mihomo('port'), 'port': 65536},
                                 {'name': 'protocol', 'type': 'fixture-unsupported'},
                                 mihomo('shared', 'second-new.example'),
                                 mihomo('shared:2', 'wrong.example'),
                                 mihomo('duplicate', 'duplicate-new.example'),
                                 {'name': 'duplicate', 'type': 'direct'}))
        self.response(proxy_list(mihomo('other', 'other-new.example')), 'b')
        self.assert_updated(stdout='partial-mihomo\n')
        self.assert_restart(True)
        partial = self.state()
        self.assertEqual(partial[working], {**old[working], 'address': 'new.example'})
        for label in ('keep', 'address', 'port', 'protocol', 'shared', 'duplicate'):
            sid = node_id(SOURCE_A, label)
            self.assertEqual(partial[sid], old[sid])
        second = node_id(SOURCE_A, 'shared', 2)
        self.assertEqual(partial[second], old[second])
        for ref in ('config', 'routing', 'diversion'):
            self.assertEqual(partial[ref], old[ref])
        self.assertNotIn(node_id(SOURCE_B, 'remove-from-b'), partial)
        self.assertEqual(partial[node_id(SOURCE_B, 'other')]['address'], 'other-new.example')

        for unknown in ({'type': 'direct'}, {'type': 'http', 'server': 'unnamed.example', 'port': 443}):
            with self.subTest(unknown=unknown):
                self.response(proxy_list(mihomo('working', 'unsafe.example'), unknown))
                self.assert_updated(stdout='partial-mihomo\n')
                self.assert_restart(False)
                self.assertEqual(self.state(), partial)

        self.response(proxy_list(mihomo('working', 'final.example')))
        self.assert_updated()
        self.assert_restart(True)
        complete = self.state()
        self.assertEqual(complete[working]['address'], 'final.example')
        self.assertEqual(complete['config']['main_node'], working)
        self.assertEqual(complete['config']['main_urltest_nodes'], [working])
        self.assertNotIn(keep, complete)

    def test_absolute_dns_address_survives_mihomo_import_and_rendering(self):
        self.prepare(SOURCE_A)
        self.response(proxy_list(mihomo('working', 'working.example.'), mihomo('retained')))
        self.assert_updated()
        self.assert_restart(True)
        working, retained = (node_id(SOURCE_A, label) for label in ('working', 'retained'))
        old = self.state()
        self.assertEqual(old[working]['address'], 'working.example.')
        old['config']['main_node'] = working
        self.config.write_text(json.dumps(old))

        invalid = ['broken.example..', 'broken..example.', '.', '-broken.example.',
                   '192.0.2.1.', '2001:db8::1.', 'broken example.', 'broken.example/.']
        self.response(proxy_list(mihomo('working', 'updated.example.'),
                                 mihomo('retained', invalid[0]),
                                 *(mihomo(f'invalid-{i}', address) for i, address in enumerate(invalid))))
        self.assert_updated(stdout='partial-mihomo\n')
        self.assert_restart(True)
        state = self.state()
        self.assertEqual(state[working]['address'], 'updated.example.')
        self.assertEqual(state[retained], old[retained])
        self.assertEqual(state['config']['main_node'], working)
        self.assertEqual(state.keys(), old.keys())

        node_json = json.dumps({**state[working], '.name': working})
        rendered = subprocess.run([UCODE, '-L', str(self.root), '-e',
                                   "import { renderOutbound } from 'sbproxy';"
                                   "print(renderOutbound(json(ARGV[0])).server);", '--', node_json],
                                  check=True, capture_output=True, text=True)
        self.assertEqual(rendered.stdout, 'updated.example.')

    def test_mihomo_root_indentation_and_same_level_sequence(self):
        self.prepare(SOURCE_A)
        self.response('# provider comment\n  proxies:\n    - ' + json.dumps(mihomo('root'))
                      + '\n  proxy-groups: []\n')
        self.assert_updated()
        self.assert_restart(True)
        self.assertIn(node_id(SOURCE_A, 'root'), self.state())

        self.response('  metadata:\n    proxies:\n      - ' + json.dumps(mihomo('nested-before'))
                      + '\n  proxies: # provider list\n  - ' + json.dumps(mihomo('same-level'))
                      + '\n  "proxy-groups":\n    proxies:\n      - ' + json.dumps(mihomo('nested-after')) + '\n')
        self.assert_updated()
        self.assert_restart(True)
        self.assertEqual(len(self.state()), 3)
        self.assertIn(node_id(SOURCE_A, 'same-level'), self.state())

        self.response('# provider comment\n  metadata:\n    proxies:\n      - ' + json.dumps(mihomo('only-nested')) + '\n')
        self.assert_updated(code=1)
        self.assert_restart(False)
        self.assertNotIn(node_id(SOURCE_A, 'only-nested'), self.state())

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
