import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      // Unmodified third-party GSAP runtime; license retained alongside it.
      "packages/relay/src/web/vendor/gsap.min.js",
      // Design previews and exported visual assets are authored/bundled artifacts, not product code.
      "docs/design/**",
      // Bundled upstream Three.js runtime for local design previews; license retained alongside it.
      "docs/design/*/three-runtime.js",
      // Pinned KaTeX distributions, with upstream license and integrity manifest.
      "shared/math/katex.min.js",
      "docs/assets/promo2/source/assets/math/katex.min.js",
      "node_modules/**",
      "agent/**",
      "android/**",
      "ios/**/.build/**",
      "ios/**/build/**",
      // 本地草稿：一次性探测脚本，没有跟踪进 Git，clean checkout 里也不存在。
      // 不忽略的话本地 lint 会长期挂着几十个只有本机才看得见的错误，等于把这道门禁作废。
      ".scratch/**",
      ".artifacts/**",
      // Local worktrees and Claude CLI-generated declarations are not repository sources.
      ".claude/worktrees/**",
      "packages/claude-mod/.claude-plugin/types/**",
      // Claude Code compatibility spike contains generated upstream declarations.
      "spikes/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["shared/math/view.js"],
    languageOptions: { globals: {
      window: "readonly", document: "readonly", katex: "readonly", ResizeObserver: "readonly",
    } },
    rules: { "@typescript-eslint/no-unused-vars": ["error", { caughtErrorsIgnorePattern: "^_" }] },
  },
  {
    files: ["packages/windows-host/src/qml/**/*.js"],
    // Qt library scripts export their top-level variables to QML. Blank the
    // Qt-only directives (preserving line/column offsets) and stub .import aliases.
    processor: {
      preprocess(source) {
        return [
          source
            .replace(/^[\t ]*\.pragma[\t ]+library[\t ]*\r?$/gm,
              directive => directive.replace(/[^\r\n]/g, " "))
            .replace(/^([\t ]*)\.import[\t ]+(?:"[^"\r\n]+"|[A-Za-z0-9_.]+(?:[\t ]+[0-9]+\.[0-9]+)?)[\t ]+as[\t ]+([A-Za-z_$][\w$]*)([\t ]*\r?)$/gm,
              (directive, indent, alias, tail) => {
                const stub = `${indent}var ${alias}`;
                return stub + " ".repeat(Math.max(0, directive.length - tail.length - stub.length)) + tail;
              }),
        ];
      },
      postprocess(messages) {
        return messages.flat();
      },
      supportsAutofix: true,
    },
    languageOptions: { sourceType: "script" },
    rules: {
      "no-var": "off",
      "@typescript-eslint/no-unused-vars": ["error", { vars: "local" }],
    },
  },
  {
    files: ["packages/relay/src/web/**/*.js"],
    languageOptions: { globals: {
      document: "readonly", window: "readonly", location: "readonly", navigator: "readonly", fetch: "readonly",
      URL: "readonly", URLSearchParams: "readonly", AbortController: "readonly", setTimeout: "readonly",
      clearTimeout: "readonly", setInterval: "readonly", clearInterval: "readonly", FormData: "readonly",
      ResizeObserver: "readonly", IntersectionObserver: "readonly", MutationObserver: "readonly",
      matchMedia: "readonly", performance: "readonly", requestAnimationFrame: "readonly",
      cancelAnimationFrame: "readonly", innerHeight: "readonly", Image: "readonly", Path2D: "readonly",
    } },
  },
  {
    files: ["scripts/**/*.mjs", "ios/Orbis/Tests/Fixtures/*.mjs", "packages/host/src/*.fixture.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        clearTimeout: "readonly",
        clearInterval: "readonly",
        console: "readonly",
        fetch: "readonly",
        process: "readonly",
        setTimeout: "readonly",
        setInterval: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        WebSocket: "readonly",
      },
    },
  },
  {
    files: ["docs/assets/promo2/source/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        document: "readonly",
        Image: "readonly",
        katex: "readonly",
        Node: "readonly",
        process: "readonly",
        requestAnimationFrame: "readonly",
      },
    },
  },
  {
    files: ["packages/claude-mod/scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        AbortSignal: "readonly",
        Buffer: "readonly",
        fetch: "readonly",
        process: "readonly",
      },
    },
  },
  {
    // 「先声明、只赋值一次、但在赋值之前就已经被闭包读」是回调式构造里的常见写法：
    // 回调必须先注册（构造时），真实对象才在之后造出来。这不是 prefer-const 指的情形；
    // 默认配置会把这种写法判成错误，而 relay 的部署 CI 把 lint 错误当门禁，会直接卡住发版。
    rules: {
      "prefer-const": ["error", { ignoreReadBeforeAssign: true }],
    },
  },
  {
    files: ["packages/**/*.ts", "*.ts"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-non-null-assertion": "off",
    },
  },
);
