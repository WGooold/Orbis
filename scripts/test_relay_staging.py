"""CI-PERF-12: verify the release DAG with an isolated fake transfer and Docker engine."""
import os
from pathlib import Path
import shlex
import subprocess
import tarfile
import tempfile
import unittest

ROOT = Path(__file__).resolve().parent.parent
IMAGE = 'sha256:' + 'a' * 64


class RelayStagingTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.env = dict(os.environ, PATH=f'{self.tmp}:/usr/bin:/bin', TMPDIR=tmp.name,
                        RELEASE='abcd1234abcd', SSH_KEY_FILE='unused', TARGET='unused', PORT='22',
                        APP_DIR=tmp.name, GITHUB_ENV=str(self.tmp / 'env'), WINDOWS_BUILD_RUN='1',
                        LINUX_BUILD_RUN='2', MACOS_BUILD_RUN='', IMAGE=IMAGE)

    def stub(self, name, body):
        file = self.tmp / name
        file.write_text('#!/bin/bash\nset -eu\n' + body)
        file.chmod(0o755)

    def invoke(self, script, *args, **env):
        return subprocess.run(['bash', 'deploy/' + script, *args], cwd=ROOT, text=True,
                              capture_output=True, env={**self.env, **env}, timeout=20)

    def test_source_projection_covers_dockerfile_and_remote_helpers(self):
        archive = self.tmp / 'source.tar.gz'
        self.invoke('archive-relay.sh', archive).check_returncode()
        with tarfile.open(archive) as tar:
            names = set(tar.getnames())
            self.assertIn('deploy/prepare-host-downloads.py', names)
            self.assertIn('.dockerignore', names)
            # Every workspace manifest must still participate in lockfile resolution.
            dockerfile = (ROOT / 'Dockerfile').read_text()
            for manifest in (ROOT / 'packages').glob('*/package.json'):
                path = manifest.relative_to(ROOT).as_posix()
                self.assertIn(path, names)
                self.assertIn(f'COPY {path} ', dockerfile)
            self.assertIn('packages/relay/src/web/styles.css', names)
            self.assertIn('packages/protocol/src/index.ts', names)
            self.assertFalse(any(n.startswith(('packages/host/src/', 'packages/windows-host/'))
                                 or n.endswith('.test.ts') for n in names))
            for line in dockerfile.splitlines():
                if line.startswith('COPY ') and '--from=' not in line:
                    for item in shlex.split(line)[1:-1]:
                        self.assertIn(item, names, line)
            self.assertFalse(any(n.startswith(('docs/', 'android/', 'ios/')) for n in names))

    def test_staging_waits_for_both_children_and_propagates_either_failure(self):
        # Rendezvous instead of a speed threshold: serial execution cannot reach both markers.
        self.stub('scp', 'exit "${SCP_RC:-0}"')
        barrier = '''touch "$TMPDIR/$self"
for i in {1..100}; do
  if [[ -f "$TMPDIR/$peer" ]]; then break; fi
  sleep 0.02
done
[[ -f "$TMPDIR/$peer" ]]
'''
        self.stub('ssh', '[[ "$*" == *--prepare-image* ]]\nself=build peer=upload\n' + barrier +
                  'echo "$IMAGE"\nexit "${BUILD_RC:-0}"')
        self.stub('python3', '[[ "$*" == *--windows-selected* && "$*" == *--linux-selected* && "$*" != *--macos-selected* ]]\n'
                  'self=upload peer=build\n' + barrier + 'touch "$TMPDIR/done"\nexit "${UPLOAD_RC:-0}"')
        result = self.invoke('stage-relay.sh')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((self.tmp / 'env').read_text().strip(), 'PREPARED_RELAY_IMAGE=' + IMAGE)
        for options in [dict(BUILD_RC='7'), dict(UPLOAD_RC='8'), dict(SCP_RC='9'), dict(IMAGE='invalid')]:
            (self.tmp / 'done').unlink()
            self.assertNotEqual(self.invoke('stage-relay.sh', **options).returncode, 0, options)
            self.assertTrue((self.tmp / 'done').exists())

    def test_relay_only_does_not_prepare_twice(self):
        self.stub('scp', 'echo transfer >> "$TMPDIR/log"')
        self.stub('ssh', 'exit 17')
        self.stub('python3', 'exit 18')
        self.invoke('stage-relay.sh', WINDOWS_BUILD_RUN='', LINUX_BUILD_RUN='').check_returncode()
        self.assertEqual((self.tmp / 'log').read_text().splitlines(), ['transfer', 'transfer'])
        self.assertFalse((self.tmp / 'env').exists())

    def test_prepare_is_isolated_and_wrong_image_stops_before_rollout(self):
        archive = self.tmp / 'source.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(ROOT / 'Dockerfile', arcname='Dockerfile')
        self.stub('docker', '''echo "$*" >> "$TMPDIR/log"
if [[ $1 == build ]]; then
  [[ -f Dockerfile && "$*" == *ORBIS_RELEASE_COMMIT=abcd1234abcd* ]]
  while [[ $1 != --iidfile ]]; do shift; done
  echo "$IMAGE" > "$2"
  echo build-output
elif [[ "$1 $2" == 'image inspect' ]]; then
  echo "$IMAGE"
else exit 77; fi
''')
        args = [self.env['RELEASE'], archive, self.tmp]
        result = self.invoke('remote-deploy.sh', '--prepare-image', *args)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), IMAGE)
        self.assertFalse((self.tmp / 'releases').exists())
        for receipt in ['', 'sha256:' + 'b' * 64]:
            result = self.invoke('remote-deploy.sh', *args, 'unused', 'downloads.tar', receipt)
            self.assertNotEqual(result.returncode, 0)
        self.assertEqual([line.split()[0] for line in (self.tmp / 'log').read_text().splitlines()], ['build', 'image'])

    def test_staged_image_runs_both_probes_without_rebuilding_and_rolls_back(self):
        # Stop at a simulated public health failure; no real engine, network or server data.
        archive = self.tmp / 'source.tar.gz'
        with tarfile.open(archive, 'w:gz') as tar:
            tar.add(ROOT / 'Dockerfile', arcname='Dockerfile')
        shared = self.tmp / 'shared'
        shared.mkdir()
        (shared / 'relay.env').touch()
        (shared / 'deployed-commit').write_text('previous')
        self.stub('chown', 'exit 0')
        self.stub('python3', 'echo "$TMPDIR/test-downloads"')
        self.stub('curl', '''case "$*" in
  *127.0.0.1*) echo '{"status":"ok"}' ;;
  *) exit 19 ;;
esac''')
        self.stub('docker', '''echo "$*" >> "$TMPDIR/log"
case "$1" in
  image) echo "$IMAGE" ;;
  build) exit 29 ;;
  run) test "${!#}" = "$IMAGE" ;;
esac''')
        result = self.invoke('remote-deploy.sh', self.env['RELEASE'], archive, self.tmp,
                             'synthetic-health', 'downloads.tar', IMAGE)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('Public health check failed', result.stderr)
        log = (self.tmp / 'log').read_text().splitlines()
        self.assertFalse(any(line.startswith('build ') for line in log))
        self.assertEqual(len([line for line in log if line.startswith('run ') and line.endswith(IMAGE)]), 2)
        self.assertTrue(any('protocol-smoke.js' in line for line in log))
        self.assertIn('start orbis-relay', log)
        self.assertEqual((shared / 'deployed-commit').read_text(), 'previous')
