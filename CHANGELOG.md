# Changelog

All notable changes to SOVRAN are documented here. Versions follow `major.minor.patch`; odd minor versions are
pre-releases and even minor versions are stable releases.

## [Unreleased]

### Changed

- From 128K tokens, summaries are written in the chat itself: the model reads everything it replaces and the server
  reuses its cache. After a summary that fails, a run tries once more later instead of giving up.
- From 128K tokens, a text cut at the output limit, or by a connection that drops, is continued by itself.

### Fixed

- Naming a file in a message no longer makes the server read a large chat again at the next message.
- An empty reply, or one that only reasons, no longer ends a run as if it were done: Sovran asks the model to go on, and
  reports an error if it happens again.
- A reply that a gateway closes halfway without an error is no longer taken for a complete one.
- When a tool call is cut at the output limit, the model is told why and asked for a smaller one. Its incomplete
  arguments are no longer sent back, which some servers refuse.
- A connection that drops while the model reasons is retried.

### Security

- Use domutils 4.1.2 below htmlparser2, which closes six advisories about slow or failing searches in very large or
  deeply nested documents. Sovran never called the affected functions and they were not in the package, so 1.3.0
  is not exposed. Pages are read as before, also on VS Code 1.95.

## [1.3.0] — 2026-12-23

Pre-release. Faster and more predictable with large models behind a gateway; models with small windows build their
context as before.

### Added

- **Write while the agent works.** A message waits above the status line and is sent at the next step, with its own
  **Undo changes**. If the run is stopped, text and attachments return to the input.
- **Questions with ready answers.** The model can ask when a choice is yours: press <kbd>1</kbd> to <kbd>5</kbd>, type
  another answer, or skip with <kbd>Esc</kbd>.
- **Task list.** For longer requests a strip shows the step in progress and how many are done (from 32K tokens).
- **Context panel.** The context meter opens what fills the window, what the cache reused and the last summary, before
  you summarize.
- **Check features**, in **Settings → Models**, tries what the server supports: tools, token counts, cache, reasoning.
- `reasoning` for each model: its effort or a switch, and whether its reasoning goes back to it. `sessionHeader` in
  `config.yaml` helps gateways that keep a chat on one server.
- `sovran.context.compactAtPercent`: how full the window gets before a summary, from 128K tokens.
- `sovran.approvals.allowReadOnlyCommands` (on by default) runs commands that only read, such as `git status && ls`,
  without asking. Commands Sovran does not fully understand ask as before.
- **Allow all read-only tools** for managed MCP integrations, and **Update** when Sovran uses a newer version of one:
  profile, browser settings and permissions stay.
- **Kubernetes MCP** in the catalog: reads workloads, events, logs and resource use of the one context you choose, with
  kubernetes-mcp-server 0.2.0. It cannot change the cluster or read Secrets.
- `search_files` can return the lines around each match, and does so by default from 128K tokens. Notebooks are read as cells, without the images inside.
- A notification when a run of 30 seconds or more ends and its chat is not on screen.
- <kbd>↑</kbd> in the empty input writes your last message again.

### Changed

- The status line says what a run is waiting for and for how long, and an answer shows its time and steps.
- The input bar keeps the model name and **Send** visible at every sidebar width.
- The active file has an **X** like any other attachment, instead of an eye. Removing it holds for that chat; the attach
  menu still suggests it.
- MCP integrations, in the catalog and among your servers, are grouped in categories that open when you need them. A
  closed one says what it holds, how many are connected and whether one needs attention.
- A model may take longer than five minutes to answer: the provider timeout is now the only limit.
- From 128K tokens the conversation is summarized at 80% of the window, also inside one long request, before any
  result is left out. What was already sent stays as it was, so the server's cache is reused.
- Edits apply when the model copied spaces, tabs, quotes or dashes slightly wrong and only one place matches. A failed
  one shows the closest lines; a successful one returns the new line numbers and the problems it caused.
- **Playwright:** the model receives what an action changed on the page instead of whole snapshots. A test purchase on
  a page with 120 products went from about 54,000 tokens to 1,600. Definitions of the browser tools are shorter.
- Up to 16,000 characters of `AGENTS.md` are sent from 32K tokens and 32,000 from 128K, and Sovran says when it is cut.
- After an error in the middle of a request, **Resume** is next to **Retry**, which starts the request from the beginning.
- Long replies are drawn in larger steps while they arrive, so the chat stays responsive.
- Chats are named with the least reasoning the model's `reasoning` setting allows.
- Text that is not UTF-8 is read as Windows-1252, with its accents. Editing it is still refused.
- Existing notebooks (`.ipynb`) can no longer be edited by the agent.

### Fixed

- The first call after opening a page with Playwright was refused, because the server announces its tools again.
- Search uses VS Code's ripgrep again in versions that moved it.
- A connection that drops before the reply starts is retried, like a busy server, instead of ending the run.
- A summary is retried when the server is busy or the connection drops. One such error used to end summaries for the
  rest of the request, and older results were left out.
- The approval notification now also appears when the Sovran view is hidden behind another view.

### Security

- Managed Chrome DevTools calls that would save a request or response body to a path are refused, like the other file
  parameters.
- GitLab connections with the read-only profile also ask the server for a read-only session.

## [1.2.0] — 2026-12-18

### Added

- Under the output of a command in the chat, **Copy output** copies it and **Open in terminal** opens a terminal in the
  same folder with the command typed, to run it again and read all of its output. Commands with line breaks, tabs or
  hidden characters are not typed.
- `sovran.agent.customInstructions`: your own instructions for every chat and workspace, sent after Sovran's rules and
  before the project's `AGENTS.md`. Only user settings are honored.
- `sovran.approvals.alwaysAskCommands`: commands that always ask before they run, like the built-in guardrails, also
  in Auto mode and when allowed. Entries are command words such as `aws s3 rm`, not regular expressions. Edit them in
  **Settings → Approvals**, each with an optional reason shown when the command asks.
- `/export` and **Sovran: Export Chat as Markdown…** save the chat as a Markdown file, with tool calls, diffs and
  shortened command output. Reasoning and attached file contents are left out, and secrets are masked.

### Changed

- The approval card says why an action asks in one quiet line instead of a yellow banner and a list: the reason Auto
  mode still asks, or the first warning. More warnings open from **+N more** and show in the tooltip, so the card is
  smaller.
- Commands no longer open the Sovran terminal by default: their output is in the chat, under each command. Turn
  **Settings → Agent → Show commands in a terminal** (`sovran.terminal.mirrorToTerminal`) on to mirror them again.
- Models whose context window Sovran knows (set on the model or reported by the server) get limits that grow with it:
  more steps per request (50 from 32K tokens, 80 from 128K), longer tool results, more of each attached file and more
  automatic context. Values you set yourself always win, and models with small or unknown windows keep the limits
  they had.
- On models with a context window from 32K tokens, attached files take up to 40% of the request (50% from 128K), so
  a file within the attachment limit is no longer cut when the request is built. From 128K, automatic and `/compact`
  summaries may be twice as long.
- Read-only tool calls in one reply (file reads, searches, Git status) run in parallel. Edits, commands and MCP tools
  still run one at a time, each with its own approval.
- When the server reports token usage, a run estimates its context from what the server counts instead of a fixed
  ratio, so large models are no longer compacted or trimmed early.
- When the server refuses a request as too long for the model's context window, Sovran summarizes or trims the
  conversation and retries once, instead of stopping the run.
- The run also stops when the model makes five calls in a row to the same tool that cannot run (malformed, invalid,
  or refused by the policy), even if it changes the arguments each time. Failing commands and actions you reject do
  not count.
- An MCP server that stops after working for a while is reconnected automatically, up to three times, and shows
  **Reconnecting…** meanwhile. A server that fails right at start, or has a configuration problem, still waits for
  **Try again**.
- Update the MCP client SDK to 2.5.0. It adds `@opentelemetry/api` as a dependency; Sovran does not turn telemetry
  on, so nothing is traced or sent.

### Security

- Update robots-parser to 3.1.2 and htmlparser2 to 10.1.0 for the Web tools. robots.txt rules now match in linear
  time, with a 2 MB parsing limit, and follow RFC 9309 more closely; HTML entity decoding is corrected. htmlparser2 11
  and later still wait for the Node 20.19 floor (ADR-027).
- Update fflate to 0.8.4 for ZIP-based attachments (Word, Excel, OpenDocument and other archives): a malformed archive
  no longer makes reading hang, and an entry that declares an impossible size is refused.

## [1.1.3] — 2026-12-04

### Added

- Choose Google Chrome, Firefox or WebKit for isolated Playwright MCP sessions in **Settings → Tools**.
  Google Chrome remains the default. Install Firefox or WebKit from the Playwright server card on the extension host.
- The Playwright settings explain how the chosen browser and the extension host affect trust in private certificate authorities.

### Security

- Update DOMPurify to 3.5.1 to address the advisories reported by the production dependency audit.

## [0.1.2] — 2026-12-02

### Added

- Choose how managed Playwright and Chrome DevTools connect to Chrome in **Settings → Tools**. Use
  the isolated sandbox, browser debugging over CDP, or a separate Chrome session without its process sandbox.
- Launch a separate Chrome profile with a loopback debugging port from either MCP card. Chrome DevTools
  can also use Chrome 144 or later’s built-in permission prompt to connect to a running profile.

### Security

- Update `cross-spawn`, `glob`, `minimatch` and `tar` to resolve dependency advisories.

## [0.1.1] — 2026-11-23

### Added

- Targeted agent context from stack traces, symbol definitions and references, text search, editor diagnostics and
  Git diffs. The transcript shows the file and line excerpts included in the last model request.
- Task summaries with checkpointed diffs and observed verification outcomes. Resume keeps the transcript and asks
  again before executing actions with side effects after an interruption.
- Optional inline autocomplete through VS Code. Its model follows Act by default and can be overridden under
  **Settings → Models → Model options**. The first FIM transport supports
  llama.cpp `/infill` with Qwen2.5-Coder-1.5B base GGUF.

### Fixed

- Terminal startup failures and signalled exits now report errors. Checkpoint restore skips files that change after
  the restore preview, and new checkpoints stay in memory while chat persistence is disabled.

## [0.1.0] — 2026-11-23

**First public pre-release.** The VSIX is attached to the
[GitHub Release](https://github.com/Minells/sovran/releases/tag/v0.1.0); the minor version is odd, so this is a
pre-release build. Entries under *Added*, *Changed*, *Fixed* and *Security* describe the work done since the
internal preview; *Foundations* lists what that preview already contained.

### Added

- Harden model/workspace-controlled file globs by interpreting parentheses literally and disabling Bash extglobs
  and leading negation. Preserve ordinary globs and user-only protected-path rules. Picomatch's withdrawn advisory
  was reviewed; no dependency version or audit suppression was introduced.
- Remote-only Grafana and Terraform MCP catalog connections, alongside external OpenSearch. No local service
  executables or package downloads. MCP endpoint/gateway credentials are distinct from backend credentials;
  remote operators control deployment, authorization and telemetry. Old local entries are disabled with migration
  guidance. Sentry is removed from the active catalog; saved managed entries remain removable and cannot reconnect.
- Catalog license/service-term links, permission and data disclosures, destination-bound credentials, and native
  connection/download notices. Locked browser package inventory ships separately from bundled notices; new installs
  collect supplied LICENSE/NOTICE files and embedded package inventories without removing originals.
- Opt-in managed write profiles for Grafana dashboards/annotations, HCP/TFE workspaces/runs and bounded OpenSearch
  index/document operations. Each write requires approval even in Auto mode or imported Allow settings. Read
  profiles retain their limits. Host checks reject Terraform auto-apply/destroy-run creation, forced Grafana
  overwrites and unrestricted OpenSearch API requests. Missing required write tools fail setup.
- **A busy server is asked again.** HTTP 429, 502, 503 and 504 no longer end the run at once: Sovran retries after
  1 s and 3 s, or after the server's `Retry-After` when it is at most 30 s, and says so in the chat. It retries only
  when nothing of the reply has arrived, and stopping the run stops the wait.
- `sovran.terminal.hideSecretVariables` (off by default, user settings only) removes environment variables whose
  name looks like a credential from the commands the agent runs.
- **Tools load when needed** (`sovran.tools.loading`, on by default). Requests carry the file, editing, terminal and
  editor-context tools; Git, diagnostics, symbols, Web fetch and each MCP server join a chat when it needs them. They
  load all at once when every definition fits a tenth of the model's input budget, from the tools a chat already used,
  from what the user's message asks for (English and Italian wording, URLs, server names, `/review` and `/fix`), when
  the model calls the new `load_tools`, or when it calls a tool that is not loaded yet (that call loads it and does not
  run). On a 32k window the first request carries about 1,400 tokens of native tool definitions instead of 4,800, and
  MCP servers add only an index line until used. Loaded tools stay for the chat and follow the ones already sent, so
  server prompt caches stay valid. Loading never changes permissions; turn it off to send every tool.
- Loaded tools that a chat no longer uses are dropped when the prompt cache is gone anyway: after a compaction or when
  the chat switches models. Tools the visible conversation called or loaded stay.
- Custom commands in `.sovran/commands/` accept an optional front matter block with `description` and `tools`, the
  tool units the command needs.
- The context meter's tooltip splits the last request into instructions, tool definitions and conversation, and lists
  the tools the chat has loaded. **Tools for this chat** shows which groups are loaded and what the others would add.
- Consolidated **Settings → Tools** with built-in enable/always-review controls, optional integrations and per-chat
  group choices with definition cost estimates. Excluded groups remain blocked through approval and dispatch, in
  native and prompted tool modes. Choices persist with chats; older chats preserve existing behavior.
- Release checks for managed manifests/workers and VSIX contents, fresh VS Code profiles, minimum-host CI smoke,
  installed-artifact and replacement/upgrade verification. Cross-platform and authenticated account gates are recorded
  separately from completed local checks.
- Reviewed browser MCP profiles: explicit isolated Chrome, advanced named-profile Playwright access, DevTools privacy
  flags, narrow GitHub read-only/optional-write profiles and host-enforced tool allowlists. Missing browser and Remote
  profile limitations are actionable; browser result paths are never opened automatically.
- Optional integration catalog for Playwright MCP, Chrome DevTools MCP and GitHub MCP. Selecting a card has no
  installation/launch effect; managed entries start disconnected, install reviewed locked packages on demand, then
  connect separately. Custom commands, remote servers, JSON import, saved tokens and tool policies are preserved.
- Native `web_fetch`: one public HTTP(S) URL, readable HTML/text/Markdown/JSON and source links, with explicit approval
  in trusted Plan/Act even in Auto. Direct IP-bound connections, same-origin redirects, robots checks, bounded
  compressed/decoded bodies, cancellation and an isolated HTML/robots worker. No Crawlee, browser, global search,
  login, persistent Web index or automatic background requests.
- Native `get_diagnostics`: cached VS Code Problems for the active file or all workspace roots, with literal
  file/directory, severity and result-count filters. Read-only in Plan/Act, bounded by the result-size setting, with
  protected/external/unverifiable paths omitted. No documents opened, language providers invoked or checks run.
- Controlled `git_stage`, `git_unstage` and `git_commit`: individual saved-file selections, repository/branch/file and
  commit-message previews, mandatory approval in every mode, stale-index/HEAD/config/content checks and final runtime
  authorization before spawning Git. Hooks, filters and signing remain explicit privileged effects without checkpoint
  undo; failed or cancelled actions ask users to inspect status before retrying.
- Read-only native Git tools: `git_status`, `git_diff`, `git_log`, `git_show` and `git_branches`, available in trusted
  Plan/Act workspaces. Explicit repository selection, literal argv/pathspecs, protected-content filtering, paging,
  bounded process execution and worktree support require no Git MCP server or network access.
- Native tool controls in **Settings → Tools**: disable tools or always review them, including reads in Auto mode.
  The user settings are `sovran.tools.disabled` and `sovran.tools.forceAsk`.
- Project presentation: official website links, a concise README with a preserved full user guide, community standards,
  issue and pull request templates, dependency update configuration, and clearer security reporting instructions.
- **MCP servers.** Connect Model Context Protocol servers in the new **Settings → Tools** area and the agent can use their tools in Act mode. Local servers are commands Sovran starts (stdio); remote servers are reached over Streamable HTTP. Choose an optional Playwright, Chrome DevTools or GitHub integration, use the form, or by pasting the JSON snippet from its README (Claude Desktop, Cursor, Cline and VS Code formats; a token in it moves to Secret Storage). Tokens are kept in VS Code Secret Storage and sent as a bearer token, in a header or as an environment variable; `${workspaceFolder}`, `${userHome}` and `${env:NAME}` are expanded. Each server card shows its status (with the reason and *Try again* when it is not connected), its tools with what the server says about them (*read-only*, *can change data*), an estimate of the context they cost, and an **Off / Ask / Allow** choice per tool. Every MCP tool asks before it runs, in every approval mode, until you allow it, also with **Always allow** on the approval card, which shows the tool, its server and the exact arguments. The list is the user setting `sovran.mcp.servers`; servers start only in trusted workspaces and stop with the window. Built on the official MCP TypeScript SDK (`@modelcontextprotocol/client` v2).
- **Images for vision models.** Paste a screenshot into the chat input or attach a PNG, JPEG, WebP or GIF file (up to 8 per message, 8 MB each): the model receives each image after a label with its name and size, then your question. Whether a model accepts images is found out automatically: a refusal from the server makes Sovran remember the model as text-only, say so and retry with the images' names. The new model option `vision` (`true` or `false`, in Settings and `config.yaml`) decides it explicitly. Images are stored with the chat in the workspace storage (in memory when chats are not persisted), never in the chat file or the webview, and deleted with the chat. Chips show the image's type and size; images from the workspace open in VS Code's image preview.
- **`read_file` reads documents.** The agent can read PDF, Word, Excel, PowerPoint and OpenDocument files in the workspace as Markdown and page through them by line, through the same isolated converter and cache as attachments. It decodes UTF-16 text, and tells the model to ask for an image to be attached instead of returning its bytes.
- **Documents as attachments.** PDF, Word (`.docx`), Excel (`.xlsx`), PowerPoint (`.pptx`), OpenDocument (`.odt`, `.ods`, `.odp`) and ZIP files can be attached; Sovran converts them to Markdown on your machine and tells the model what each one is (*PDF document, 12 pages*) and that images and layout are not included. Headings, lists, tables, links, every sheet and slide, speaker notes and Excel dates are kept; tracked deletions, comments and duplicated text-box copies are left out. A ZIP is listed, not extracted. The conversion runs in a separate worker thread with a memory limit and a 60-second timeout, and a converted file is reused until it changes. UTF-16 text files with a byte-order mark are read too. Images, audio, video, old binary Office files and other archives are refused with a message that says what to do instead.
- **Chats in editor tabs.** **Open Chat in Editor** (the arrow icon in the view title) moves the view's chat into an editor tab and starts a new chat in the view; **New Chat in Editor** opens more. Chat tabs open beside your code and stay together in one group, are titled after the chat, and come back with the same chat after a restart. Each chat runs on its own, so chats in different tabs work **in parallel**. The view's chat list shows which chats are working, waiting for approval or open in a tab; selecting one focuses its tab, and each item can be opened in a tab.
- **Approval bar above the chat input.** A pending action is decided in a quiet card right above the input, where your eyes already are; it never scrolls away and takes the place of the run status line. **Reject** and **Apply / Run / Allow** sit on the right, and Apply uses VS Code's own button colours. <kbd>Enter</kbd> approves and <kbd>Esc</kbd> rejects, from the empty chat input or anywhere in the chat; text being typed, menus and focused buttons keep their keys, and Enter only counts once the bar has been on screen for 0.4 s. The bar also holds *Reject with feedback…*, *Always allow…* and *Apply future edits in this chat without asking*; commands, warnings and the reason Auto mode still asks are shown there in full.
- **Apply and Reject on the proposal's diff editor**, and <kbd>Ctrl+Enter</kbd> (<kbd>Cmd+Enter</kbd>) there to apply. Also `Sovran: Apply Proposed Change` and `Sovran: Reject Proposed Change`.
- **Your message stays pinned while you read its answer.** Scrolling through a conversation keeps the message that started the answer in view at the top (two lines, select it to go back to it), and the next message pushes it out as it arrives, so where each answer starts and ends is always clear.
- **Readable diffs in the chat:** line numbers, long lines wrapped instead of scrolled sideways, the first 80 lines with *Show N more lines*, and *Open diff editor*.
- **Model limits from the server.** When a model has no `contextWindow`, Sovran uses the window the server reports (vLLM/SGLang `max_model_len`, OpenRouter, LiteLLM `/model/info` and other common fields), else 32 768. A reported maximum output caps the reply reserve. Limits are read when testing a connection, discovering models, at start-up and for new providers.
- **Context window and max output per model in the panel**, next to the tool mode; empty fields show the value and its source (*server* or *default*), and Settings shows the limits of the selected model. Both were already available in `config.yaml` and settings.
- **`config.yaml` and Settings stay in sync both ways.** Saving the file updates Settings; changing providers in the panel (or the model you pick) updates the file, keeping its comments and formatting. A new file starts with the providers you already have. **Stop using config.yaml…** goes back to Settings only, keeping the file (ignored, `sovran.configFile.enabled`) or moving it to the trash; **Use config.yaml again** joins both sides. Sovran never writes into a file with problems or unsaved editor changes.
- **Clear authentication errors.** A 401/403 now says what the request carried (no key stored, the key as `Authorization: Bearer`, or the key in a custom header). Keys pasted with a `Bearer ` prefix, an `Authorization:` header name or quotes are cleaned up. The connection test checks chat directly when a gateway refuses `/models` to the key.
- **Configuration file `~/.sovran/config.yaml`** as an alternative to the panel: describe providers and models in YAML (same fields as `sovran.providers`, plus shorthands such as `auth: none` and plain model ids) and save. Sovran applies the file at once, connects to new or changed providers and asks for missing keys. Problems are underlined in the editor with fix hints, and the last valid version stays in use. Optional `defaultModel`, `planModel` and `titleModel` select models when the file changes. Open it from **Settings → Models**, the guided setup, the providers page or `Sovran: Open Model Config File`.
- **Chat titles written by the model** (on by default, `sovran.sessions.generateTitles`): a short title in the user's language, generated while the answer streams, optionally by a dedicated small model (`sovran.sessions.titleModel`). Falls back to the first words of the message on any failure, and never replaces a title the user set.
- **New start page** for every chat: the animated `[•]` mark, what Sovran is connected to (workspace, model, and whether it runs on this machine), the current mode, four starters built from the active file or selection, the three latest chats and a tip. The layout centres in tall sidebars and switches to one column in narrow ones; motion stops with *reduce motion*.
- **Attach menu** on the paperclip: search workspace files, pick from suggestions (active editor and open tabs), browse folders from the workspace root (protected files are marked), or **upload from your computer** with the system file dialog. Files toggle, so several can be added in a row; fully keyboard operable.
- **Keyboard shortcuts popover** under the composer, listing every shortcut including the global ones.
- **Copy response** button under each response.
- **Approval modes for Act mode: Ask, Auto-edit and Auto.** Choose them from the composer (<kbd>Alt+A</kbd> cycles), from Settings or with `Sovran: Change Approval Mode…`. Auto edits files and runs commands without asking; turning it on needs a confirmation once per window. New setting `sovran.approvals.mode` sets the mode a window starts in.
- **Guardrails** that always ask, in every mode and for allow-listed commands: recursive deletes, `sudo`, downloaded or hidden scripts (`curl | sh`, `eval`, nested shells), pushes, publishing, infrastructure changes, network uploads, credential stores, environment dumps, system services, global installs, protected files, and paths outside the workspace. The approval card says why Auto mode still asks.
- **"auto" badge** on every file change or command that ran without asking, with the reason (Auto mode, Auto-edit, allowed command).
- **Always allow…** on command approvals: run the command and add its prefix (for example `npm test`) to the allowed commands, after reviewing exactly what will be allowed.
- **Sovran Settings** in the panel, opened from the gear in the view title: Act and Plan models, providers, approval mode for this window and for new windows, allowed commands, protected files, limits and context options.
- **Guided setup** in three steps (choose, connect, model): Sovran saves the provider, asks for a key when needed, tests the connection and offers the models the server reports.
- The status bar shows `auto-edit` or `auto` when Act mode runs unattended.
- **Exploration rows** group consecutive file reads and searches (*Explored · 3 files read, 1 search*).
- **"Latest" / "Approval needed" pill** appears when you scroll away from the end of a running conversation.
- **Keyboard hints** under the composer, on one line that follows what the keys do right now (send, choose a suggestion, stop). It is always shown, so focusing the composer no longer shifts the layout.
- **Undo changes.** Each response that edits files records a checkpoint, and one click restores the pre-response state. The prompt protects files you changed afterwards, and the restore is itself undoable.
- **Retry, edit and resend.** Rewind the conversation, optionally undoing file changes from the discarded responses.
- **Conversation compaction.** Older turns are summarized when the context is full (`sovran.context.autoCompact`), or on demand with `/compact` or the context meter.
- **Context meter** in the composer, using an estimate first and then the token count reported by the server.
- **`@` file mentions** with fuzzy search, and **`/` slash commands** (built-in, plus `.sovran/commands/*.md` in trusted workspaces).
- **Separate Plan-mode model** (`sovran.planModel`).
- **ripgrep search** through VS Code's bundled binary. It respects `.gitignore` and excludes protected paths, which are filtered again in core.
- `SOVRAN: Compact Conversation` command.

### Changed

- Native tool schemas sent to the model leave out constraints that tell it nothing (`minLength: 1`, guard lengths of
  1,000 characters or more, safe-integer bounds), about 7% fewer definition tokens. Validation is unchanged.
- `sovran.context.maxToolResultChars` is lowered for models with small context windows, to at most about 15% of their
  input budget, so a single result cannot crowd out the conversation and tools page sooner.
- The sidebar shows **Sovran** instead of *Sovran: Agent*: the view is named like its container, which VS Code then shows once. `Sovran: Focus Agent` is now `Sovran: Focus Panel`.
- **"API key" is the labelled default authentication** (sent as `Authorization: Bearer <key>`, the OpenAI standard), listed first and explained in the form; providers using a custom header show it on their card.
- **Chat titles are written by the model by default**, with room for models that always reason (GLM, DeepSeek-R1); turn it off in Settings.
- Build: the Vite and Vitest configs are ESM (`.mts`), which removes Vite's `configLoader` warning without making the CommonJS extension bundle an ES module. The webview bundle has a 650 kB size budget instead of Vite's 500 kB default for network-loaded pages: it is read from local disk, and the budget still warns about accidental heavy imports.
- **Settings areas are tabs.** *Models*, *Approvals*, *Agent*, *Context* and *Data* stay at the top; the selected area is larger and highlighted, and only its settings are shown. Arrow keys, Home and End move between areas, and Settings reopens on the last area. In narrow sidebars the other areas shrink to their icon.
- **Retry** under the last response is now a quiet icon that appears on hover or keyboard focus, next to Copy. Errors keep their visible Retry button.
- `@` with nothing typed yet suggests the active editor and open tabs first.
- Binary files and files larger than 5 MB are refused with a notice when attached, instead of being sent as unreadable text.
- Settings are grouped into *Models*, *Approvals & Safety*, *Agent*, *Context* and *Chats* in the VS Code Settings editor. `sovran.approvals.fileEdits` is deprecated in favor of `sovran.approvals.mode` and is still honored when the new setting is unset.
- The view title shows New Chat, History and Settings; providers, approvals and logs moved to the `…` menu.
- The chip for a file Sovran does not share now says so instead of looking included.
- The loop guard compares tool arguments structurally, so whitespace or key order no longer hide a repeated failure.
- Provider presets are a proper list of buttons for screen readers.
- **New Sovran brand**: `[•]` symbol, lowercase wordmark and the motto "Own your intelligence.". New Marketplace icon and banner, and an Activity Bar icon in `currentColor`.
- **Minimal restyle**: surfaces, text and borders follow the VS Code theme. A single accent (`#FF5A36`) marks the primary action and active states as the logo's dot. Gradients and the separate Plan/Act colors are removed.
- **Status bar**: shows `sovran · <model> · <local | host>` with the logo glyph, so it is clear where requests go.

### Fixed

- **Native Git works with the Git of current LTS distributions.** A host Git without `--no-lazy-fetch` (Ubuntu 24.04
  ships 2.43) made every Git tool refuse. Such a Git is now used for ordinary repositories; only partial clones, the
  one case where a read could fetch, are still refused there.
- **Undo changes survives a crash.** The checkpoint of a run is saved as soon as a file changes instead of when the
  run ends, so a window closed or a crash mid-run leaves the changes undoable.
- Turning `sovran.sessions.persist` off stops writing chats and images to disk at once, without reloading the window.
- **The model reads files as they are.** Tool results were masked by credential *shape*, which rewrote ordinary code
  (`token: string` reached the model as `token: ••••`) and made edits fail or write the mask into the file. Results
  now mask only the secrets Sovran holds (provider keys and MCP tokens); logs and error messages still mask by shape.
- Editing a file that is not UTF-8 (Windows-1252, Shift JIS…) is refused with an explanation instead of replacing
  every non-ASCII character. A file open in the editor with its encoding can still be edited.
- A file change that VS Code could not save (a read-only file, a conflict on disk) is reported as a failure, not as
  "Updated".
- **Undo changes** no longer treats a file as changed by you when format-on-save or the document's line endings
  altered what the agent wrote.
- A reply cut at the model's output limit says so, instead of looking complete or failing as an invalid tool call.
- Recheck native tool permissions, trust, workspace scope and unsaved-file state at delayed Git process dispatch.
- Remove the basic Git MCP shortcut now that native inspection and controlled writes are available, preserving saved
  servers, custom forms and import workflows.
- Tool calls must use the definitions offered in that model request and remain enabled at execution. Sovran checks
  workspace trust and permissions after approvals, rejects ambiguous dynamic names and stale definitions, and
  rechecks MCP Off / Ask / Allow before dispatch.
- Scrolling the chat while Sovran streams or waits for approval: the conversation no longer animates every streamed chunk (which fought the mouse wheel), and diffs no longer have their own scroll area that caught the wheel. A new proposal that is taller than the view is shown from its start.
- The approval buttons can no longer end up below a long diff or be folded away with the tool row.
- <kbd>Esc</kbd> in the empty chat input rejects a pending action instead of stopping the whole run (the Stop button still stops it).
- A removed line that starts with `-- ` (an SQL or Lua comment) was hidden from diffs in the chat.
- `config.yaml` saved with another program is applied within about two seconds on every system: file watching misses or delays changes to a file outside the workspace that no editor has open (Linux, macOS), so Sovran also checks the file's date and size.
- A repeated or late file event, Sovran's own write or Reload no longer undoes a provider just changed in Settings: the sync now decides by content whether the file changed. If both change at the same moment, the file's hand edit wins and Sovran says so.
- Emptying a limit in the provider form now removes it (it used to keep the old value).
- Learning that a model needs prompted tools no longer drops what else Sovran learned about it.

### Security

- On Windows a local MCP server given by name (`npx`, `uvx`) is started by its full path outside the workspace: a
  file of the same name in the repository can no longer run in its place. Name the path to use one in the workspace.
- Workflow actions are pinned to commit SHAs.
- Protected paths are checked where a path really leads: a symbolic link to `.env`, or a linked folder that is
  `.git/hooks`, asks before it is read or written, in every approval mode. `AGENTS.md` is not sent when it is a link
  out of the workspace or to a protected file, and `list_directory` does not enter folders linked out of the workspace.
- Auto mode guardrails also catch commands on a new line or after an assignment, keyword or `{`; inline code
  (`python -c`, `node -e`, `perl -e`…); output placed in a URL (`curl "…/$(cat file)"`); `ssh`; destructive Git with
  arguments in any order; and recursive deletes and downloaded scripts in PowerShell and `cmd.exe`. They remain
  heuristics, not a sandbox.
- More credential files are protected by default: other SSH key types, `.envrc`, key stores (`*.p12`, `*.pfx`,
  `*.jks`, `*.keystore`), Terraform variables and state, and cloud, Kubernetes and Docker credential files.
- Dependency install scripts are denied in `allowScripts` (none is needed: esbuild, vsce-sign, ttf2woff2, es5-ext), which silences npm 12's warning, and CI installs with `--ignore-scripts` to check the same setup.
- Development tooling: `minimatch` and `glob` are overridden to their patched majors (GHSA-g3hv-75wg-m249, GHSA-3g3m-2fjr-6pw4), until ESLint, typescript-eslint, vsce and fantasticon accept them. `npm audit` reports no vulnerabilities and the `glob` deprecation warnings are gone. The extension itself was not affected: none of these packages ships in the VSIX.
- Attaching a file that matches `sovran.security.protectedPaths` asks for confirmation first, whether it comes from `@`, the attach menu or the file dialog.
- Files outside the workspace can be attached only through the system file dialog that the extension host opens; a path sent by the webview is still confined to the workspace.
- Provider requests no longer follow HTTP redirects. A redirect could forward a custom auth header (`api-key`) and the request body to another origin.
- The active file is attached only when it is inside the workspace and not protected. Previously a file opened from outside the workspace (for example `~/.aws/credentials`) was attached automatically.
- `@` mentions and attached files are verified through `realpath`, so a symbolic link cannot attach a file from outside the workspace.
- Path verification fails closed when something exists but cannot be resolved (a broken symbolic link).
- Untrusted content can no longer close its `<tool_result>`, `<file>` or `<context>` wrapper in the prompt.
- Allow-listed commands that trip a guardrail now ask (for example `git push` when `git` is allowed).
- `sovran.terminal.mirrorToTerminal` is user-scope only, so a workspace cannot hide the command mirror.
- Agent commands no longer inherit `ELECTRON_RUN_AS_NODE` from the extension host.

### Foundations

The internal preview that this release builds on.

#### Agent
- An agent loop with streaming, tool calling, an iteration cap, a loop guard and cancellation.
- Plan mode (read-only by construction) and Act mode (edits and commands with approval).
- Ten built-in tools: read, list, find and search files; workspace and editor context; write, edit and multi-edit files; run terminal commands.
- Edits use exact search/replace with CRLF preservation, a staleness check and undoable `WorkspaceEdit` writes.

#### Providers
- Multiple OpenAI-compatible providers and models, with bearer or custom-header auth stored in Secret Storage.
- Automatic fallback to prompted tool calling when a server rejects native tools, remembered per model.
- Tolerant handling of non-streaming responses, `reasoning_content`, `<think>` and `<tool_call>` text.
- Connection test, model discovery, actionable error messages and timeouts.

#### Experience
- An Activity Bar view with transcript, inline approvals, native diff review and a command terminal mirror.
- Context chips for the active file or selection and for attached files; native model Quick Pick; status bar item.
- Persistent, searchable chat history with rename and delete.
- Themed through VS Code tokens (dark, light and high contrast), with full keyboard support.

#### Security
- Security settings are read from user scope only, and paths are confined to the workspace (symlink-aware).
- Protected paths, a command allow-list that rejects shell metacharacters, and a warning for invisible or bidi characters in commands.
- Strict CSP, markdown rendered with `html:false` plus DOMPurify, and zod-validated webview messages.

[Unreleased]: https://github.com/Minells/sovran/compare/v1.2.0...HEAD
[1.2.0]: https://github.com/Minells/sovran/compare/v1.1.3...v1.2.0
[1.1.3]: https://github.com/Minells/sovran/compare/v0.1.2...v1.1.3
[0.1.2]: https://github.com/Minells/sovran/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Minells/sovran/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Minells/sovran/releases/tag/v0.1.0
