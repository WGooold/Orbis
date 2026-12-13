"""CI-PERF-14: only complete prior reports may affect the shared timing snapshot."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('timings', Path(__file__).with_name('ci-windows-timings.py'))
TIMINGS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TIMINGS)


class WindowsTimingsTests(unittest.TestCase):
    def test_complete_reports_normalize_paths_and_reject_duplicates(self):
        with tempfile.TemporaryDirectory() as root:
            def report(index, name):
                path = Path(root) / f'core-tests-windows-{index}-attempt-1' / f'windows-{index}.xml'
                path.parent.mkdir(exist_ok=True)
                path.write_text(f'<testsuites><testsuite name="{name}" time="2.25"/></testsuites>')
            report(1, r'scripts\a.test.mjs')
            with self.assertRaises(FileNotFoundError):
                TIMINGS.read_reports(Path(root), 2)
            report(2, 'scripts/a.test.mjs')
            with self.assertRaises(ValueError):
                TIMINGS.read_reports(Path(root), 2)
            report(2, 'new.test.ts')
            self.assertEqual(TIMINGS.read_reports(Path(root), 2), {'scripts/a.test.mjs': 2250, 'new.test.ts': 2250})

    def test_median_rejects_one_slow_outlier_and_retains_new_files(self):
        self.assertEqual(TIMINGS.weights([{'a': 7000, 'b': 12}, {'a': 2500}, {'a': 1910, 'c': 5000}]),
                         {'a': 2500, 'c': 5000})

    def test_missing_history_selects_default_partition_for_every_runner(self):
        with patch.object(TIMINGS.subprocess, 'check_output', side_effect=OSError):
            self.assertEqual(TIMINGS.collect('example/repo', 4), {})
