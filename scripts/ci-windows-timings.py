"""CI-PERF-14: snapshot recent main JUnit timings once, never per Windows worker."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
from pathlib import Path
import statistics
import subprocess
import tempfile
import xml.etree.ElementTree as ET


def read_reports(directory: Path, count: int) -> dict[str, int]:
    # Partial reruns and duplicate suites cannot be used as a complete training run.
    result = {}
    for index in range(1, count + 1):
        report = directory / f'core-tests-windows-{index}-attempt-1' / f'windows-{index}.xml'
        suites = ET.parse(report).findall('testsuite')
        if not suites:
            raise ValueError('empty JUnit report')
        for suite in suites:
            name = suite.attrib['name'].replace('\\', '/')
            elapsed = float(suite.attrib['time'])
            if not math.isfinite(elapsed) or elapsed < 0 or name in result:
                raise ValueError('invalid or duplicate JUnit timing')
            result[name] = round(elapsed * 1000)
    return result


def weights(history: list[dict[str, int]]) -> dict[str, int]:
    # Ignore noise below 1s; a slow outlier in one run should not own an entire shard.
    paths = {path for run in history for path in run}
    medians = {path: statistics.median(run[path] for run in history if path in run) for path in paths}
    return {path: round(ms / 100) * 100 for path, ms in medians.items() if ms >= 1000}


def collect(repo: str, count: int) -> dict[str, int]:
    def download(run_id):
        try:
            with tempfile.TemporaryDirectory() as folder:
                subprocess.run(['gh', 'run', 'download', str(run_id), '--repo', repo, '--dir', folder,
                                '--pattern', 'core-tests-windows-*-attempt-1'],
                               check=True, timeout=12, capture_output=True)
                return read_reports(Path(folder), count)
        except (OSError, subprocess.SubprocessError, ET.ParseError, KeyError, ValueError):
            return {}

    endpoint = f'repos/{repo}/actions/workflows/ci.yml/runs?event=push&branch=main&status=completed&per_page=10'
    try:
        payload = json.loads(subprocess.check_output(['gh', 'api', endpoint], timeout=6))
        ids = [run['id'] for run in payload['workflow_runs'] if run['run_attempt'] == 1
               and run['conclusion'] in ('success', 'failure')][:3]
    except (OSError, subprocess.SubprocessError, KeyError, ValueError):
        ids = []
    with ThreadPoolExecutor(max_workers=3) as pool:
        history = [run for run in pool.map(download, ids) if run]
    print(f'Windows shard timings: {len(history)} complete main run(s); empty history uses Vitest defaults')
    return weights(history)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', required=True)
    parser.add_argument('--count', type=int, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(json.dumps(collect(args.repo, args.count), sort_keys=True) + '\n')
