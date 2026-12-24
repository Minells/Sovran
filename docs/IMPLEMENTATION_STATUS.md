# Implementation Status

> Native-tools checkpoint, 2026-11-10: P8a/P8b and P9 code are on sequential unmerged feature branches.
> The current evidence and remaining gates are in [P9 verification](plans/2026-11-10-native-tools-release-hardening-status.md).
> Older sections below describe earlier checkpoints; their MCP catalog/manual lists are superseded by Settings → Tools,
> the Playwright/DevTools/GitHub catalog and the dated verification record.

This is the source of truth for progress. *Verified* means checked by an automated test or a build step that was
actually run. Anything else is labelled.

_Last updated: 2026-12-23 · version 1.3.0 (pre-release)_

## Version 1.3: speed and flow

Item by item, with measures and what is not verified, in the
[status of the plan](plans/2026-12-23-speed-and-flow-status.md) (Italian). In short:

| Area | Status | Evidence |
|---|---|---|
| Long waits, real token counts, cache, reasoning | ✅ Implemented · ⚠️ simulated servers only | Provider tests against local servers, also in VS Code's own Node runtime |
| Summaries before anything is left out | ✅ Implemented | Simulated chats at 131K and 530K tokens: no result left out. Quality of the summaries not measured |
| Tolerant edits, edit results, search context | ✅ Implemented | 2 million random edits, none applied to the wrong lines. Problems after an edit tried in VS Code 1.145 |
| Commands that only read | ✅ Implemented | 80,000 random accepted commands run for real: none wrote a file or showed a secret |
| Messages while it works, questions, task list | ✅ Implemented | Also used by a real model. Host, agent-loop and component tests, looked at in the dev harness |
| Managed browsers | ✅ Implemented | A purchase through Playwright MCP 0.0.84 and Chrome (opt-in integration test) |
| Managed Kubernetes | ✅ Implemented · ⚠️ one test cluster | kubernetes-mcp-server 0.2.0 on Linux with a local k3s 1.37 cluster (opt-in integration test). Not tried on macOS, Windows, a managed cluster or with a sign-in program |
| [Test with a real model](plans/2026-12-23-speed-and-flow-model-test.md) | ✅ Run, two defects fixed | Edits, reads, commands, question, purchase, message while it worked and a long chat (40 of 40 facts kept). The last fix, to summaries, is covered by an automated test only |

## Milestones

| Milestone | Status | Evidence |
|---|---|---|
| M0 Blueprint | ✅ Done | `docs/BLUEPRINT.md` and companion documents |
| M1 Foundation | ✅ Done | `npm run check` and `npm run build` pass. VSIX packages (14 files, ~417 KB) |
| M2 Core engine | ✅ Done | 60 node tests. Core line coverage about 91 % (target 85 %) |
| M3 Host integration | ✅ Implemented · ⚠️ not run inside VS Code here | Typecheck, lint and bundle pass. Smoke tests in `tests/extension` run in CI only (see below) |
| M4 Premium UI | ✅ Done | 13 component tests. Visual QA in dark and light themes through the dev harness |
| M5 Hardening | 🟡 Partial | Security self-review done (spoofing defense added). Manual compatibility matrix pending |
| M6 Release readiness | 🟡 Partial | Icon, README, CHANGELOG, CI and release workflows, third-party notices and MIT LICENSE done. Blocked on D1 (name check), D2 (publisher) and the Marketplace setup |

## v0.2 features (branch `feat/trust-and-productivity`)

| Feature | Status | Evidence |
|---|---|---|
| F1 Checkpoints and Undo changes | ✅ Implemented | Recorder, restore planning and conflict handling unit-tested. UI footer tested |
| F2 Context meter | ✅ Implemented | `context` and `usage` events tested. Meter thresholds tested |
| F3 Retry, edit and rewind | ✅ Implemented | UI flows tested. Host orchestration is on the manual checklist |
| F4 Compaction (auto and `/compact`) | ✅ Implemented | Boundary planning, auto-compaction, fallback on failure tested |
| F5 ripgrep search | ✅ Implemented | Integration test against a real `rg` binary. Protected-path re-filtering tested |
| F6 `@` mentions and `/` commands | ✅ Implemented | Fuzzy ranking, parsing and expansion, custom commands, popup keyboard flows tested |
| F7 Plan-mode model | ✅ Implemented | UI test. Quick Pick behavior is on the manual checklist |

Manual checks for v0.2 (first F5 session):
- [ ] An agent edit followed by **Undo changes** restores the file, and Ctrl+Z in the editor brings the edit back.
- [ ] Undo after manually editing the file shows the conflict prompt.
- [ ] Retry with *Keep changes*, then Undo, returns to the state before the *first* attempt.
- [ ] Edit an older message with *Undo changes*: later responses' files are restored.
- [ ] A long session with a small `contextWindow` auto-compacts, and the divider shows the summary.
- [ ] `@` suggestions appear quickly in a large repository. `/` lists custom commands from `.sovran/commands`.
- [ ] Plan mode with a separate model: the status bar and the composer show the Plan model.

## What was verified in the development environment

- **Provider compatibility** against a real local HTTP server:
  - streaming text
  - split and parallel tool-call deltas
  - plain JSON responses with object arguments
  - `reasoning_content`, CRLF framing and a missing `[DONE]`
  - tool rejection mapped to `tools_unsupported`
  - 401, 404, 429, 503 and context-length errors
  - in-stream errors, cancellation, idle timeout, connection refused
  - custom auth headers
  - three `/models` response shapes
- **Agent loop:**
  - multi-step read → edit with approval
  - Plan mode cannot write even if the model tries
  - rejection feedback, self-correction after validation errors
  - automatic downgrade to prompted tools (persisted)
  - `<think>` splitting, iteration cap, loop guard
  - command allow-list versus shell operators
  - untrusted workspace, cancellation during approval, session edit grant
- **Security units:**
  - path traversal (POSIX and Windows rules), symlink escape
  - protected paths excluded from search
  - redaction
  - invisible and bidi characters in commands
  - markdown sanitization (no raw HTML, no `javascript:` links)
- **Packaging:** `vsce package --pre-release` succeeds, and the VSIX contains only build output, icon and docs.

## What was NOT verified here (and why)

| Item | Reason | How it will be verified |
|---|---|---|
| Running inside a real VS Code instance | The environment's network policy blocks the VS Code download | `npm run test:extension` in CI (`ci.yml`, xvfb on Linux plus Windows and macOS) and a manual F5 session |
| Real model servers (Ollama, LM Studio, vLLM, LiteLLM, gateways) | No model server is available in this environment | Manual matrix in `docs/DEVELOPMENT.md` |
| Native diff editor, terminal mirror, SecretStorage, Quick Picks | Need a running VS Code | Manual QA checklist below, plus the CI smoke tests for activation and commands |
| Windows process-tree kill (`taskkill /T`) | Linux environment | CI matrix and manual test |
| Webview inside VS Code with real theme variables | Visual QA used the harness, which emulates the Dark and Light Modern variables | Manual QA in Dark+, Light+ and High Contrast |

## Review, approvals and settings (branch `feat/review-settings-auto-mode`)

Quality and security review: [reviews/2026-11-03-review-qualita-sicurezza.md](reviews/2026-11-03-review-qualita-sicurezza.md).

| Feature | Status | Evidence |
|---|---|---|
| Approval modes Ask · Auto-edit · Auto | ✅ Implemented | Policy matrix, guardrails (positive and negative cases), live mode switch during a run and the *auto* label unit-tested. Picker, Alt+A and cards UI-tested |
| Always allow on command approvals | ✅ Implemented | Prefix suggestion and validation unit-tested; host re-check is on the manual checklist |
| Settings view (gear in the view title) | ✅ Implemented | UI tests for models, approvals, lists, numbers, toggles and workspace overrides; visual QA in dark and light |
| Guided setup | ✅ Implemented | UI tests for the success and failure paths; visual QA through the dev harness |
| Security fixes S1–S11 from the review | ✅ Implemented (S7 open) | Regression tests, including a real-server redirect test |

Manual checks for this branch (first F5 session):
- [ ] Turning on Auto shows the native confirmation once per window; the status bar shows `auto` with a warning background.
- [ ] In Auto, `npm run build` runs without a card and shows the *auto* badge; `git push` and `cat .env` still ask, with the reason.
- [ ] **Always allow…** on `npm test -- --watch=false` adds `npm test` to the allowed commands, and the next `npm test` in the same run does not ask.
- [ ] Every control in Settings writes the user setting and is reflected after a window reload; `sessions.persist` offers the reload.
- [ ] Guided setup with a bearer-key provider: the key prompt appears, the test runs, the discovered models are offered.
- [ ] Opening `~/.aws/credentials` shows a locked chip, and sending a message does not attach it.
- [ ] A provider that answers with a redirect shows the redirect error and its hint.

## Document attachments (branch `feat/document-attachments`)

| Feature | Status | Evidence |
|---|---|---|
| PDF, Word, Excel, PowerPoint, OpenDocument and ZIP attachments converted to Markdown | ✅ Implemented | 33 core tests, 9 host tests through the real controller on disk, 6 integration tests on the bundled worker. The shipped `dist/documentWorker.js` was run under Electron 32.2.1 (Node 20.18, as in VS Code 1.95) both as Node and in a utility process |
| Recognition by signature, UTF-16 text, specific refusals | ✅ Implemented | Unit tests per family; host tests for the messages |
| Format and detail on chips | ✅ Implemented | Component tests for composer and transcript chips |
| Images for vision models (paste, attach, `vision` option, learned refusals) | ✅ Implemented | 20 core tests (`images.test.ts`), 4 host tests, 2 end-to-end tests against a real HTTP server (the image part it receives; the retry with names after a refusal), 3 component tests |
| `read_file` on documents, UTF-16 and images | ✅ Implemented | Core tests through the real converter, also through the checkpoint recorder; unchanged behaviour without a document reader |

Manual checks for this branch (first F5 session):
- [ ] Attach a real PDF of a few hundred pages: the status bar shows *Reading…* briefly, the chip says *pages 1–N of M*, and the answer cites page numbers.
- [ ] Attach an Excel workbook with dates and several sheets: dates appear as dates, hidden sheets are labelled.
- [ ] Attach a scanned PDF: the notice explains it has no text. Attach a `.png`: the image message appears.
- [ ] Attach a document from outside the workspace with *Upload from computer*, then send: the model receives its text.
- [ ] Paste a screenshot (Ctrl+V) and ask a vision model (for example Qwen2.5-VL on vLLM or Ollama) what it shows.
- [ ] With a text-only model on vLLM, the refusal notice appears once and later messages send only the names.
- [ ] Ask the agent to "read docs/spec.pdf": `read_file` returns Markdown and pages through it.

## Settings tabs, config.yaml and chat titles (branch `feat/settings-yaml-autotitle`)

| Feature | Status | Evidence |
|---|---|---|
| Settings areas as persistent tabs | ✅ Implemented | UI tests for selection, one visible area, keyboard (arrows, Home, End, one tab stop) and reopening the last area; visual QA at 280–420 px in dark and light |
| `~/.sovran/config.yaml` | ✅ Implemented | Unit tests for parsing, shorthands, positions of every problem, spelling hints, rejected secrets, model references, alias bombs and merging; UI tests for the Settings card and file providers; extension smoke test for diagnostics (runs in CI) |
| Model-generated chat titles | ✅ Implemented | Unit tests for the request, first-line cut-off, truncation of long messages, cleanup of model output and errors; UI tests for the toggle and the title model |

Manual checks for this branch:
- [ ] Create config.yaml from Settings, uncomment Ollama and save: the provider appears with the *config.yaml* badge and a "connected" notification.
- [ ] Save a typo (`base_url`): the squiggle and the Problems entry show the hint; Settings shows the problem; chatting still works with the last valid version.
- [ ] A bearer provider in the file asks for the key once; nothing is written to `settings.json`.
- [ ] With titles on, a new chat first shows the first words, then the generated title; renaming during generation keeps the user's title.

## Config sync, gateway auth and titles on by default (branch `feat/config-sync-auth`)

| Feature | Status | Evidence |
|---|---|---|
| Two-way sync Settings ⇄ `config.yaml`, stop (keep/trash), use again | ✅ Implemented | Unit tests for canonical comparison, in-place YAML edits that keep comments, the seeded template and stability; UI tests for every file state; extension smoke test for file → Settings, Settings → file (comment kept), ignored file, and joining on re-enable (runs in CI) |
| Auth diagnostics, key normalization, `/models` 401 fallback | ✅ Implemented | Integration tests against an APISIX-style mock gateway (Bearer only, custom message, `/models` refused) |
| "API key" default label, header badge | ✅ Implemented | UI tests |
| Titles on by default, reasoning-model budget | ✅ Implemented | Unit tests (always-reasoning stream, early stop) |

Manual checks for this branch:
- [ ] Create config.yaml from Settings with providers already configured: the file lists them; add a provider in the panel and it appears in the file with your comments intact.
- [ ] Open the file, make an unsaved edit, change a provider in the panel: Sovran warns and does not touch the file.
- [ ] Stop using config.yaml → Keep the File: Settings keep working; Use config.yaml again joins both sides.
- [ ] A company gateway: a wrong auth type or a missing key shows the matching hint.

## Model limits (branch `feat/model-limits`)

| Feature | Status | Evidence |
|---|---|---|
| Limits from the server (vLLM/SGLang, OpenRouter, Groq-style, LM Studio, LiteLLM `/model/info`) | ✅ Implemented | Unit tests per format and for what is ignored (Ollama, llama.cpp training context); integration tests against mock servers |
| Precedence user > server > default, reserve capping | ✅ Implemented | Unit tests; agentRunner tests for the budget, `max_tokens` and the merged capability record |
| Context window and max output per model in the panel | ✅ Implemented | UI tests (placeholders and sources, typed and cleared values, Settings line); visual QA at 300 and 400 px |

Manual checks for this branch:
- [ ] A vLLM or SGLang server: Test connection, then the provider form shows the server's window as *server*.
- [ ] Ollama: the form shows the 32 768 default, not the model card's window.
- [ ] Clearing a limit in the form and saving removes it from settings and from config.yaml.

## MCP client (branch `feat/mcp-client`)

| Feature | Status | Evidence |
|---|---|---|
| MCP servers: stdio and Streamable HTTP, settings in user scope, tokens in Secret Storage | ✅ Implemented | 33 core tests (`mcp.test.ts`: settings, variables, launch, tool names, results, policy, tool sources, `McpHub` against real SDK servers in memory, the agent loop, README snippets); 4 integration tests against a real child process and a real HTTP server (token, environment, working folder, stderr, missing command, timeout, cancellation, crash, bearer header, cross-origin redirect refused, 401) |
| Tools in the agent loop: Act only, ask in every approval mode until allowed | ✅ Implemented | Policy matrix, Plan mode, untrusted workspace and *auto* label unit-tested; 10 host tests through the real controller (approval card, *Always allow*, tools turned off, tokens never in settings or webview messages, a token echoed by a server masked, hand-written entries kept, Restricted Mode) |
| Settings → MCP (cards, tools Off / Ask / Allow, form, presets, README import) and the MCP approval card | ✅ Implemented | 8 component tests; visual QA in dark and light at 280, 360 and 380 px through the dev harness (`?scenario=settings&area=mcp`, `&mcp=empty`, `&mcp=restricted`, `?scenario=mcp`) |
| `sovran.mcp.servers` is application-scoped | ✅ Implemented · ⚠️ smoke test runs in CI only | Asserted in `tests/extension/suite.cjs` |

Not verified here:
- Inside a real VS Code (the network policy blocks the VS Code download): the smoke tests run in CI.
- On Node 20.18 (Electron 32, VS Code 1.95): the bundle was scanned for newer APIs and none is used unguarded, and the
  SDK requires Node 20; the tests ran on Node 22, as CI does.
- Real third-party servers (GitHub, Filesystem, Git, Fetch): covered by the manual checks below.

Manual checks for this branch (first F5 session):
- [ ] Add **Filesystem** from the presets: it shows *Starting…*, then *Connected* with its tools; ask the agent to list a folder through it and approve the call.
- [ ] **Always allow** on a call: the next call of that tool runs with the *auto* badge; Settings shows it as *Allow*.
- [ ] Turn a tool **Off**: the model no longer sees it (check the request in the logs) and the context estimate drops.
- [ ] Paste the GitHub server's README snippet with a token: the token is not in settings.json, *Token stored* shows, and the server connects.
- [ ] A remote server with a wrong token shows *The server answered 401. Check the token…*; **Replace token** fixes it.
- [ ] In Auto mode an MCP call still asks, and the bar explains why.
- [ ] Restricted Mode: no server process starts (check with the OS process list); trusting the workspace starts them.
- [ ] Closing the window stops local server processes.
- [ ] Windows: `npx`-based servers start (`.cmd` resolution).

## Manual QA checklist (first F5 session)

- [ ] Onboarding: add Ollama from the preset, test the connection, add a discovered model, chat.
- [ ] A bearer-key provider: the key prompt is a password box. The webview never shows the key. `hasKey` badge appears.
- [ ] Act mode: an edit opens the native diff. Apply writes the file, and Ctrl+Z undoes it. Reject with feedback reaches the model.
- [ ] A command runs only after approval. Output streams into the row, and no terminal opens unless
  **Settings → Agent → Show commands in a terminal** is on. **Copy output** copies it; **Open in terminal** opens a
  terminal in the same folder with the command typed and not run. Esc cancels a long command.
- [ ] Plan mode never offers write or exec tools.
- [ ] Reloading the window restores the chat. History rename and delete work.
- [ ] Restricted Mode: the banner shows and Act is disabled.
- [ ] High Contrast theme: borders are visible and focus is visible.

## Known gaps (tracked in ROADMAP)

- MCP: resources and prompts, OAuth sign-in for remote servers, the legacy SSE transport, servers in `config.yaml`,
  and the server's `instructions` in the system prompt. The SDK adds about 380 KB to the minified host bundle
  (784 KB → 1.17 MB; the whole host bundle is now about 1.36 MB); it could be loaded only when a server is configured.
- The webview JS is about 631 KB (207 KB gzip), close to the 650 KB budget in `webview/vite.config.mts`. Measure it
  with a sourcemap build before adding webview dependencies. Lazy-loading highlight.js languages was considered and
  not done: it loads 23 chosen languages, and loading them on demand would re-render code blocks while they stream.
- Auto-mode guardrails are heuristics, not a sandbox (see SECURITY.md). Sandboxed command execution is the next step.
