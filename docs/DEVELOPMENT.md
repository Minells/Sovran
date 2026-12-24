# Development

## Prerequisites

- Node.js 22 LTS (22.13+) for the development toolchain, as used in CI
- VS Code 1.95 or later

## Commands

| Command | Purpose |
|---|---|
| `npm run build` | Bundle the host (esbuild → `dist/extension.js`) and the webview (Vite → `dist/webview`) |
| `npm run watch:host` / `npm run watch:webview` | Rebuild on change |
| `npm run dev:webview` | Webview dev server with a **mocked host** (`webview/src/dev/mockHost.ts`) |
| `npm run typecheck` | Strict TypeScript for host, core and webview |
| `npm run lint` | ESLint. Enforces that `src/core` never imports `vscode` |
| `npm test` | Vitest: core unit tests, provider integration tests, webview component tests |
| `npm run test:coverage` | The same tests with coverage (core target ≥ 85 % lines) |
| `npm run test:extension` | Smoke tests in a real VS Code instance (`@vscode/test-electron`; needs network to download VS Code) |
| `npm run check` | MCP license inventory + typecheck + lint + test (the CI gate) |
| `npm run notices:mcp` / `npm run check:licenses` | Generate/verify optional MCP lock inventory; actual downloaded notices are collected on installation |
| `npm run package` | Build a VSIX with `vsce` into `.artifacts/` |

Press **F5** in VS Code ("Run SOVRAN") to build and launch an Extension Development Host.

The real VS Code smoke tests poll observable state rather than sleeping through settings and file updates. Their
state timeout is 10 seconds locally and 30 seconds in CI, where macOS runner load and cross-process Settings/Secret
Storage calls can delay notifications. A synchronization timeout reports the disposable fixture's current Settings,
file content, and open-document state; it never reads the developer's real `~/.sovran/config.yaml`.

## UI development harness

`npm run dev:webview` serves the React app with a simulated host and VS Code theme variables. The harness lives in
`webview/src/dev/` and is only loaded when `import.meta.env.DEV` is true, so production builds never include it.

Query parameters:

| Parameter | Values |
|---|---|
| `scenario` | `conversation`, `bigdiff` (a proposal taller than the view), `long` (several long exchanges, to scroll), `done` (finished, no pending approval), `auto`, `empty`, `onboarding`, `providers`, `history` (with live chat status), `settings` |
| `surface` | `panel` (a chat in an editor tab: full width, editor background; default: the Activity Bar view) |
| `editor` | `none`, `selection`, `outside` (default: an open file) |
| `approval` | `ask`, `edits`, `auto` |
| `theme` | `dark`, `light` |
| `mode` | `plan`, `act` |
| `width` | Sidebar width in px |

The README screenshots are generated from this harness.

## Testing strategy

| Layer | Where | What is covered |
|---|---|---|
| Core unit | `tests/unit/*.test.ts` | Agent loop (multi-step, approvals, plan-mode enforcement, downgrade to prompted tools, loop guard, iteration cap, cancellation, grants), tools, edit engine, path confinement (POSIX and Windows), policy, command analysis, redaction, SSE parser, tagged-stream parser, context budgeting, session repair |
| Provider integration | `tests/integration/*.test.ts` | A real HTTP server replaying compatibility scenarios: split tool-call deltas, parallel calls, non-streaming JSON, `reasoning_content`, CRLF framing, tool rejection (400), HTTP error mapping, in-stream errors, cancellation, idle timeout, connection refused, custom auth headers, model listing variants |
| Webview | `webview/src/*.test.tsx` | Handshake, onboarding, composer keys, streaming deltas, the approval bar and its Enter/Escape shortcuts (arming delay, typed text, focused controls), rejection flows, diff parsing, live chat status, mode switching, Restricted Mode, stop and cancel, error rendering, markdown sanitization |
| Surfaces | `tests/unit/surfaces.test.ts` | The real controller with the view and editor tabs against a real HTTP model: per-surface chats and replies, parallel runs with approvals routed to their own chat, moving a chat to a tab, one place per chat, lists opened from a tab, approvals nobody sees, deleting a running chat |
| v0.2 features | `tests/unit/wave1.test.ts`, `tests/integration/ripgrep.test.ts` | Checkpoint recording and restore conflicts, compaction planning, auto-compaction and fallback, usage events, protected-path filtering of fast search, slash commands, fuzzy ranking, ripgrep against a real binary (skipped when `rg` is absent) |
| Documents | `tests/unit/documents.test.ts`, `tests/unit/hostAttachments.test.ts`, `tests/integration/documentWorker.test.ts` | Signature sniffing, UTF-16, the XML reader (no entity expansion, no prototype keys), ZIP limits including a size that lies, each converter on documents built in code (`tests/fixtures/documents.ts`), the budget, attaching and sending documents through the real controller (cache, fallback to text, protected files, files from the computer), and the worker bundled as it ships (timeout, cancellation, out of memory) |
| Images and read_file | `tests/unit/images.test.ts`, the *images* tests in `tests/unit/hostAttachments.test.ts` and `tests/unit/surfaces.test.ts` | Image signatures and sizes (`tests/fixtures/images.ts`), request content with and without vision, refusals and limits, what the agent learns and retries, the document cache, read_file on documents, UTF-16 and images (also through the checkpoint recorder), attaching and pasting images through the real controller, and the request a real HTTP server receives |
| Extension | `tests/extension/suite.cjs` | Activation, command registration, secure defaults, opening the view, chats in editor tabs (runs in CI) |

## Architecture rules

- `src/core` is portable. New capabilities reach it through ports in `src/core/ports.ts`.
- The host is authoritative. The webview sends intents and renders `AppState`, and never holds secrets.
- Every webview → host message has a zod schema in `src/shared/protocol.ts`.
- Security-relevant settings must be `application`-scoped and read with `userSetting()` in `src/extension/config.ts`.
- New tools declare a `risk` (`read`/`write`/`execute`). Write and execute tools must implement `prepare()` so the user sees exactly what will happen before approving.

## Dependency install scripts

npm 12 blocks the install scripts of dependencies unless `allowScripts` in `package.json` approves them. Sovran needs
none, so they are denied explicitly (which also silences npm's warning), and CI installs with `npm ci --ignore-scripts`
so it checks the same setup:

| Package | Script | Why it is not needed |
|---|---|---|
| `esbuild` | checks and optimizes the platform binary | the binary comes from esbuild's optional platform package |
| `@vscode/vsce-sign` | copies the signing binary | used only to sign packages (`--sign-tool`), which the release does not do |
| `ttf2woff2` (via fantasticon) | builds a native module with node-gyp | falls back to its WASM build; `npm run build:icons` gives a byte-identical font |
| `es5-ext` (via fantasticon) | prints a message for Russian time zones | no function |

When a new dependency brings an install script, npm lists it after `npm install`. Read the script, check whether the
project works without it (`npm ci --ignore-scripts`, then `npm run check`, `npm run build`, `npx vsce package`), and
record the decision with `npm install-scripts deny <pkg>` or `npm install-scripts approve <pkg>`.

## Dependency overrides

`package.json` sets patched minimum versions for four transitive dependencies with `overrides`.

| Override | Why | Used by | Remove when |
|---|---|---|---|
| `minimatch` → `^11.0.10` | Fixes wildcard compilation and cache advisories, including [GHSA-cf2h-pxjq-68xw](https://github.com/advisories/GHSA-cf2h-pxjq-68xw) and [GHSA-hqmv-qgp3-jx75](https://github.com/advisories/GHSA-hqmv-qgp3-jx75) | ESLint, typescript-eslint, `@vscode/vsce`, `glob` | Upstream ranges require a patched version |
| `glob` → `^14.0.7` | Applies brace expansion limits to ignore patterns ([GHSA-qxr8-q827-836c](https://github.com/advisories/GHSA-qxr8-q827-836c)) | fantasticon, svgicons2svgfont, cacache | Upstream ranges require a patched version |
| `tar` → `^8.0.5` | Fixes extraction advisories, including [GHSA-25mm-r35j-6hgm](https://github.com/advisories/GHSA-25mm-r35j-6hgm) | node-gyp and cacache in the icon toolchain | Upstream ranges require a patched version |
| `cross-spawn` → `^7.1.2` | Fixes a command escaping advisory ([GHSA-ghv9-86vm-4v8m](https://github.com/advisories/GHSA-ghv9-86vm-4v8m)) | MCP client at runtime and ESLint in development | Upstream ranges require a patched version |

`minimatch`, `glob` and `tar` can resolve to a newer major than some development tools declare. Verify them with
`npm audit`, `npm run check`, `npx vsce ls` and a byte-for-byte comparison of the icon font after `npm run build:icons`.
Never use `npm audit fix --force` here: it "fixes" these by downgrading ESLint, typescript-eslint and fantasticon by
several majors.

## Manual compatibility matrix (M5)

Record the results in `docs/IMPLEMENTATION_STATUS.md`:

| Server | Native tools | Prompted tools | Streaming | /models | Cancel |
|---|---|---|---|---|---|
| Ollama | | | | | |
| LM Studio | | | | | |
| vLLM | | | | | |
| LiteLLM | | | | | |
| Enterprise gateway | | | | | |

## Native tools and optional integration verification

`npm run check` includes chat group/policy enforcement in native and prompted modes, per-surface isolation, persistence,
managed install failures, profile filtering and the real HTTP/process fixtures. Browser integration smoke is opt-in:
install reviewed packages through Sovran's explicit installer, then point `SOVRAN_MCP_SMOKE_STORAGE` at that test
installation directory and run `npx vitest run tests/integration/managedBrowsers.test.ts`. This uses existing system
Chrome headless with isolated state and localhost fixture pages; it never installs a browser or attaches to accounts.
The two tests are deliberately skipped in ordinary CI where those optional dependencies are absent.

The Kubernetes smoke test is opt-in too. On a disposable cluster with Metrics Server run
`kubectl apply -f tests/fixtures/kubernetes-smoke.yaml`, wait until the `broken` pod has restarted, then run
`SOVRAN_KUBERNETES_SMOKE=/path/to/kubeconfig npx vitest run tests/integration/managedKubernetes.test.ts`. It installs the
locked server from npm in a temporary folder and only reads the current context.

`npm run test:extension` always uses fresh temporary user-data/extension directories and config.yaml, then removes them.
Use `SOVRAN_TEST_VSCODE_VERSION=1.95.0` for the declared minimum; the default is stable. Explicit versions must actually
be available: never count a failed download or another cached version as a minimum-host pass. TLS/checksum checks stay
on. To test without a download, set `SOVRAN_TEST_VSCODE_PATH` to the executable of an installed VS Code (on macOS
`/Applications/Visual Studio Code.app/Contents/MacOS/Code`); the profile is still temporary. `npm run verify:vsix -- /path/to/sovran.vsix` checks the actual ZIP assets, workers, notices and exact managed locks.

For an installed-artifact smoke, set `SOVRAN_TEST_VSIX=/absolute/path/to/current.vsix`. For a replacement/upgrade test,
also set `SOVRAN_TEST_UPGRADE_VSIX=/absolute/path/to/previous.vsix`: the previous artifact activates and saves disconnected
custom/managed entries and native overrides, then the replacement activates and checks their preservation before
running the full smoke suite. Installed artifacts run in VS Code Test mode to confine config.yaml to the test profile.
No developer profile is modified. PAT/browser authentication and real Secret Storage migration remain manual gates.

Bundled dependency notices are regenerated with `node scripts/third-party-notices.mjs` after production dependency changes. The generator retains separate LICENSE, COPYING, NOTICE and supplied third-party notices. Review license changes rather than treating generated metadata as legal approval.
