// CI-PERF-01: documentation still reports the CI gate without renting test runners.
// CI-PERF-07: native Qt/QML Host changes run a fast CMake/CTest gate in PR and main CI.
export function classifyChanges(files) {
  const paths = files.flatMap(file => typeof file === "string" ? [file] : [file.filename, file.previous_filename].filter(Boolean));
  // Relay ships its notices and all static assets, even Markdown. A Host source
  // edit still runs core CI but no longer changes the production image.
  const code = paths.filter(path => path === "THIRD-PARTY-NOTICES.md" || path.startsWith("packages/relay/src/web/") ||
    (!path.startsWith("docs/") && !/\.md$/iu.test(path)));
  return {
    core: code.length > 0,
    ios: code.some(path => /^(ios\/|shared\/|scripts\/check-ios|\.github\/workflows\/(?:ci|ci-pipeline|core-checks|ios-build)\.yml$)/u.test(path)),
    hostNative: code.some(path => /^(packages\/windows-host\/|scripts\/windows\/windows-host-build\.ps1$|\.github\/workflows\/(?:ci|ci-pipeline|macos-host-build|windows-host-build)\.yml$)/u.test(path)),
    relay: code.some(path => /^(Dockerfile$|\.dockerignore$|LICENSE$|THIRD-PARTY-NOTICES\.md$|package(?:-lock)?\.json$|tsconfig\.base\.json$|deploy\/|scripts\/build-relay-web\.mjs$)/u.test(path) ||
      (/^packages\/(?:[^/]+\/package\.json$|(?:protocol|relay)\/(?:src\/|tsconfig\.json$))/u.test(path) && !path.endsWith(".test.ts")) ||
      /^\.github\/workflows\/(?:ci|ci-pipeline|core-checks|relay-deploy)\.yml$/u.test(path)),
  };
}
