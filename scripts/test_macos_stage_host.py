"""CI-PERF-18: test the join before signing using only synthetic processes and files."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest

SCRIPT = Path(__file__).resolve().with_name('macos-stage-host.sh')


class MacHostStageTests(unittest.TestCase):
    def check_stage(self, tests=0, package=0):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            for path in ('bin', 'build/Orbis Host.app/Contents/Resources', 'packages/windows-host/licenses'):
                (root / path).mkdir(parents=True)
            for file in ('LICENSE', 'packages/windows-host/README.md', 'packages/windows-host/THIRD-PARTY-NOTICES.md'):
                (root / file).touch()

            # Each child needs its peer's marker: a serial implementation must fail.
            def stub(name, body):
                path = root / 'bin' / name
                path.write_text('#!/bin/bash\nset -eu\n' + body)
                path.chmod(0o755)

            barrier = '''
            touch "$self"
            for i in {1..150}; do
              if [[ -e "$peer" ]]; then break; fi
              sleep .02
            done
            [[ -e "$peer" ]]
            '''
            stub('ctest', 'self=tests peer=staging\n' + barrier + '''
            echo "CTest diagnostics"
            sleep .1
            touch joined
            exit "$TEST_STATUS"
            ''')
            stub('macdeployqt', 'self=staging peer=tests\n' + barrier + '''
            [[ "$1" == .artifacts/host/OrbisHost.app && -d "$1" ]]
            exit "$PACKAGE_STATUS"
            ''')
            stub('node', '''
            if [[ "$1" == "scripts/prune-deployed-qt.mjs" ]]; then
              [[ "$2" == .artifacts/host/OrbisHost.app && -d "$2" ]]
              touch "$2/Contents/Resources/.qt-pruned"
              exit 0
            fi
            mkdir -p "$2/node"
            touch "$2/node/node"
            ''')
            result = subprocess.run(['bash', SCRIPT, 'build'], cwd=root, timeout=12, capture_output=True,
                                    text=True, env=dict(os.environ, PATH=f'{root}/bin:/usr/bin:/bin',
                                    QT_ROOT_DIR=temp, GITHUB_WORKSPACE=temp, TEST_STATUS=str(tests),
                                    PACKAGE_STATUS=str(package)))
            self.assertEqual(result.returncode, package or tests, result.stderr)
            self.assertIn('CTest diagnostics', result.stdout)
            self.assertTrue((root / 'joined').exists())
            if not package:
                self.assertTrue((root / '.artifacts/host/OrbisHost.app/Contents/Resources/.qt-pruned').is_file())
                self.assertTrue((root / '.artifacts/host/OrbisHost.app/Contents/Resources/LICENSE').is_file())
                self.assertFalse((root / 'build/Orbis Host.app/Contents/Resources/LICENSE').exists())

    def test_success_waits_for_both(self):
        self.check_stage()

    def test_ctest_failure_blocks_signing(self):
        self.check_stage(tests=8)

    def test_packaging_failure_still_joins_tests(self):
        self.check_stage(package=9)
