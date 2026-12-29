#!/usr/bin/env python3
"""Exercise resource staging, the cron lock and update results with local fixtures."""
import fcntl
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1] / 'root'
UPDATER = ROOT / 'etc/sbproxy/scripts/update_resources.sh'
WORKER = ROOT / 'usr/libexec/sbproxy-resource-update'


class ResourceUpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.run_dir = self.base / 'run'
        self.run_dir.mkdir()
        self.state_dir = self.base / 'state'
        self.resources = self.base / 'resources'
        self.curl_log = self.base / 'curl.log'
        self.stage_log = self.base / 'stage.log'
        for resource in ('geoip_cn', 'geosite_cn'):
            (self.base / f'{resource}.srs').write_bytes(b'SRS fixture')
        self.env = dict(os.environ,
                        PATH=f"{self.base}:{os.environ['PATH']}",
                        RUN_DIR=str(self.run_dir),
                        RESOURCES_DIR=str(self.resources),
                        DASHBOARD_DIR=str(self.base / 'active'),
                        SINGBOX_DASHBOARD_DIR=str(self.base / 'dashboard'),
                        YACD_DASHBOARD_DIR=str(self.base / 'yacd'),
                        METACUBEXD_DASHBOARD_DIR=str(self.base / 'metacubexd'),
                        SING_BOX=str(self.executable('sing-box', '#!/bin/sh\n[ "$(head -c 3 "$3")" = SRS ]\n')),
                        DASHBOARD_SELECT='/usr/bin/true',
                        CURL_LOG=str(self.curl_log), ROOT=str(self.base))
        self.executable('flock', f'''#!{sys.executable}
import fcntl
import sys
try:
    fcntl.flock(int(sys.argv[-1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
''')
        self.executable('sample-stage', f'''#!{sys.executable}
import os
from pathlib import Path
import sys

base = Path(os.environ['ROOT'])
runtime = (base / 'run').glob('resources-update.*')
installation = list(base.glob('*.new.*')) + list((base / 'resources').glob('.update.*'))

def logical_bytes(directories):
    return sum(path.stat().st_size for directory in directories
               for path in directory.rglob('*') if path.is_file())

with (base / 'stage.log').open('a') as log:
    print(sys.argv[1], logical_bytes(runtime), logical_bytes(installation), file=log)
''')
        unzip = shutil.which('unzip')
        self.executable('unzip', f'''#!/bin/sh
"{unzip}" "$@"
status="$?"
sample-stage unzip
exit "$status"
''')
        self.executable('mv', '''#!/bin/sh
sample-stage mv
exec /bin/mv "$@"
''')
        curl = self.executable('curl', r'''#!/bin/sh
for arg do url="$arg"; done
printf '%s\n' "$url" >> "$CURL_LOG"
sample-stage curl
case "$url" in
    */releases/latest) printf '%s\n' 'https://example.com/releases/tag/20261118'; exit ;;
    */commits/*.atom) printf '%s\n' '<updated>2026-11-18T01:02:03Z</updated>'; exit ;;
    */geoip-cn.srs\?*) file=geoip_cn.srs ;;
    */geosite-cn.srs\?*) file=geosite_cn.srs ;;
    */sing-box-dashboard/*/gh-pages\?*) file=dashboard.zip ;;
    */Yacd-meta/*/gh-pages\?*) file=yacd.zip ;;
    */metacubexd/*/gh-pages\?*) file=metacubexd.zip ;;
    *) exit 1 ;;
esac
while [ "$1" != -o ]; do shift; done
/bin/cp "$ROOT/$file" "$2"
status="$?"
sample-stage download
exit "$status"
''')
        self.updater = self.executable('update', UPDATER.read_text().replace('/usr/bin/curl', str(curl)))
        self.executable('uci', '#!/bin/sh\nexit 1\n')
        init = self.executable('service', '''#!/bin/sh
case "$1" in
    running) exit 0 ;;
    reload) touch "$ROOT/reloaded"; exit "${RELOAD_STATUS:-0}" ;;
esac
''')
        common = self.executable('update-jobs', UPDATER.with_name('update_jobs.sh').read_text()
                                 .replace('/etc/sbproxy/scripts', str(self.base))
                                 .replace('/etc/init.d/sbproxy', str(init))
                                 .replace('/var/run/sbproxy', str(self.run_dir)))
        self.worker = self.executable('worker', WORKER.read_text()
                                     .replace('/etc/sbproxy/scripts/update_jobs.sh', str(common))
                                     .replace('/etc/sbproxy/scripts/update_resources.sh', str(self.updater))
                                     .replace('/etc/init.d/sbproxy', str(init))
                                     .replace('/var/run/sbproxy-resource-update', str(self.state_dir))
                                     .replace('/var/run/sbproxy/sbproxy.log', str(self.run_dir / 'sbproxy.log')))

    def executable(self, name, script):
        target = self.base / name
        target.write_text(script)
        target.chmod(0o755)
        return target

    def run_script(self, script, *args):
        return subprocess.run([str(script), *args], env=self.env, capture_output=True, text=True)

    def results(self, filename):
        return dict(line.split('=', 1) for line in filename.read_text().splitlines())

    def create_dashboard_archives(self):
        sizes = {}
        for i, name in enumerate(('dashboard', 'yacd', 'metacubexd'), start=1):
            archive = self.base / f'{name}.zip'
            files = {'index.html': name.encode(), 'asset.js': b'x' * (4096 * i)}
            with ZipFile(archive, 'w', ZIP_DEFLATED) as zipped:
                for filename, contents in files.items():
                    zipped.writestr(f'upstream/{filename}', contents)
            sizes[name] = archive.stat().st_size + sum(map(len, files.values()))
        return sizes

    def stage_samples(self):
        return [(phase, int(runtime), int(installation))
                for phase, runtime, installation in
                (line.split() for line in self.stage_log.read_text().splitlines())]

    def assert_no_staging(self):
        self.assertEqual(list(self.run_dir.glob('resources-update.*')), [])
        self.assertEqual(list(self.resources.glob('.update.*')), [])
        self.assertEqual(list(self.base.glob('*.new.*')), [])

    def test_single_resource_only_fetches_selected_urls_and_keeps_cron_result(self):
        cron_result = self.run_dir / 'update_resources.result'
        cron_result.write_text('status=3\n')
        self.env['RELOAD_STATUS'] = '1'
        operation = self.run_script(self.worker, 'geoip_cn', 'sample-id')
        self.assertEqual(operation.returncode, 0, operation.stderr)
        self.assertEqual(self.results(self.state_dir / 'result'),
                         dict(id='sample-id', status='0', apply_failed='1', failed=''))
        self.assertEqual(cron_result.read_text(), 'status=3\n')
        self.assertEqual(len(self.curl_log.read_text().splitlines()), 2)
        self.assertTrue(all('sing-geoip' in url for url in self.curl_log.read_text().splitlines()))
        self.assertEqual((self.resources / 'geoip_cn.ver').read_text().strip(), '20261118')
        self.assertFalse((self.resources / 'geosite_cn.ver').exists())
        self.assertTrue((self.base / 'reloaded').exists())
        current = self.run_script(self.worker, 'geoip_cn', 'next-id')
        self.assertEqual(current.returncode, 0, current.stderr)
        self.assertEqual(self.results(self.state_dir / 'result')['status'], '3')

    def test_no_arguments_updates_all_and_keeps_partial_success(self):
        result = self.run_script(self.updater)
        self.assertEqual(result.returncode, 4, result.stderr)
        self.assertEqual(self.results(self.run_dir / 'update_resources.result'), dict(
            status='4', core_updated='1', dashboard_updated='0', updated='geoip_cn,geosite_cn',
            failed='dashboard,yacd,metacubexd'))
        self.assert_no_staging()

    def test_full_update_releases_each_resource_before_starting_the_next(self):
        sizes = self.create_dashboard_archives()
        result = self.run_script(self.updater, 'all')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.results(self.run_dir / 'update_resources.result'), dict(
            status='0', core_updated='1', dashboard_updated='1',
            updated='geoip_cn,geosite_cn,dashboard,yacd,metacubexd', failed=''))
        for name in sizes:
            self.assertEqual((self.base / name / 'index.html').read_text(), name)
            self.assertEqual((self.base / name / 'dashboard.ver').read_text().strip(), '20261118010203')
        samples = self.stage_samples()
        self.assertEqual(max(runtime for _, runtime, _ in samples), max(sizes.values()))
        self.assertTrue(all(runtime == installation == 0 for phase, runtime, installation in samples
                            if phase == 'curl'), samples)
        self.assert_no_staging()

    def test_same_version_only_fetches_versions(self):
        self.create_dashboard_archives()
        first = self.run_script(self.updater)
        self.assertEqual(first.returncode, 0, first.stderr)
        self.curl_log.write_text('')
        self.stage_log.write_text('')

        current = self.run_script(self.updater)
        self.assertEqual(current.returncode, 3, current.stderr)
        self.assertEqual(self.results(self.run_dir / 'update_resources.result'), dict(
            status='3', core_updated='0', dashboard_updated='0', updated='', failed=''))
        self.assertEqual(len(self.curl_log.read_text().splitlines()), 5)
        self.assertEqual(self.stage_samples(), [('curl', 0, 0)] * 5)
        self.assert_no_staging()

    def test_corrupt_srs_preserves_installed_rule_set(self):
        self.resources.mkdir()
        (self.resources / 'geoip_cn.srs').write_bytes(b'SRS previous')
        (self.resources / 'geoip_cn.ver').write_text('previous\n')
        (self.base / 'geoip_cn.srs').write_bytes(b'invalid rule set')

        result = self.run_script(self.updater, 'geoip_cn')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(self.results(self.run_dir / 'update_resources.result'), dict(
            status='1', core_updated='0', dashboard_updated='0', updated='', failed='geoip_cn'))
        self.assertEqual((self.resources / 'geoip_cn.srs').read_bytes(), b'SRS previous')
        self.assertEqual((self.resources / 'geoip_cn.ver').read_text(), 'previous\n')
        self.assert_no_staging()

    def test_corrupt_dashboard_is_cleaned_before_next_resource(self):
        self.create_dashboard_archives()
        (self.base / 'yacd.zip').write_bytes(b'invalid archive')
        old_dashboard = self.base / 'yacd'
        old_dashboard.mkdir()
        (old_dashboard / 'index.html').write_text('previous')
        (old_dashboard / 'dashboard.ver').write_text('previous\n')

        result = self.run_script(self.updater)
        self.assertEqual(result.returncode, 4, result.stderr)
        self.assertEqual(self.results(self.run_dir / 'update_resources.result'), dict(
            status='4', core_updated='1', dashboard_updated='1',
            updated='geoip_cn,geosite_cn,dashboard,metacubexd', failed='yacd'))
        self.assertEqual((old_dashboard / 'index.html').read_text(), 'previous')
        self.assertEqual((old_dashboard / 'dashboard.ver').read_text(), 'previous\n')
        self.assertTrue(all(runtime == installation == 0 for phase, runtime, installation in self.stage_samples()
                            if phase == 'curl'))
        self.assert_no_staging()

    def test_term_removes_only_this_jobs_staging(self):
        self.create_dashboard_archives()
        old_dashboard = self.base / 'dashboard'
        old_dashboard.mkdir()
        (old_dashboard / 'index.html').write_text('previous')
        foreign = (self.run_dir / 'resources-update.foreign', self.base / 'dashboard.new.foreign',
                   self.resources / '.update.foreign')
        for directory in foreign:
            directory.mkdir(parents=True)
            (directory / 'marker').write_text('foreign')
        self.executable('cp', '''#!/bin/sh
/bin/cp "$@" || exit "$?"
sample-stage staged
kill -TERM "$PPID"
''')

        result = self.run_script(self.updater, 'dashboard')
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn('staged', [phase for phase, _, _ in self.stage_samples()])
        self.assertEqual((old_dashboard / 'index.html').read_text(), 'previous')
        self.assertEqual(list(self.run_dir.glob('resources-update.*')), [foreign[0]])
        self.assertEqual(list(self.base.glob('*.new.*')), [foreign[1]])
        self.assertEqual(list(self.resources.glob('.update.*')), [foreign[2]])
        for directory in foreign:
            self.assertEqual((directory / 'marker').read_text(), 'foreign')

    def test_term_during_rule_replacement_keeps_rollback_files_until_restored(self):
        self.resources.mkdir()
        (self.resources / 'geoip_cn.srs').write_bytes(b'SRS previous')
        (self.resources / 'geoip_cn.ver').write_text('previous\n')
        self.executable('mv', '''#!/bin/sh
case "$2" in
    */geoip_cn.ver)
        kill -TERM 0
        exit 1
        ;;
esac
exec /bin/mv "$@"
''')

        result = subprocess.run([str(self.updater), 'geoip_cn'], env=self.env, capture_output=True,
                                text=True, start_new_session=True, timeout=15)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual((self.resources / 'geoip_cn.srs').read_bytes(), b'SRS previous')
        self.assertEqual((self.resources / 'geoip_cn.ver').read_text(), 'previous\n')
        self.assert_no_staging()

    def test_single_dashboard_failure_checks_only_that_dashboard(self):
        result = self.run_script(self.worker, 'yacd', 'sample-id')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.results(self.state_dir / 'result'),
                         dict(id='sample-id', status='1', apply_failed='0', failed='yacd'))
        self.assertTrue(all('Yacd-meta' in url for url in self.curl_log.read_text().splitlines()))
        self.assertFalse((self.base / 'reloaded').exists())

    def test_cron_lock_reports_busy_without_downloading_or_reloading(self):
        with (self.run_dir / 'update_resources.lock').open('w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            result = self.run_script(self.worker, 'geosite_cn', 'sample-id')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.results(self.state_dir / 'result'),
                         dict(id='sample-id', status='2', apply_failed='0'))
        self.assertFalse(self.curl_log.exists())
        self.assertFalse((self.base / 'reloaded').exists())


if __name__ == '__main__':
    unittest.main()
