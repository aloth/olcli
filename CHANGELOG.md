# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **Archived and trashed projects in `olcli list` (`--include-archived`, `--include-trashed`; `listProjects({ includeArchived, includeTrashed })`)** - the listing always left these out, so a backup loop over `olcli list --json` silently skipped every project the account had archived or trashed. They stay hidden by default; the human output marks them `(archived)` or `(trashed)`, and the JSON already carries the `archived` and `trashed` fields. The README backup example now includes them

## [1.4.0] - 2026-12-21

### Added
- **[Guarded MCP editing](docs/MCP.md#guarded-editing)** - start `olcli-mcp --guarded` to expose only `read_doc`, `suggest_edit`, and `edit_doc`. Set `OLCLI_MCP_GUARDED_PROJECTS` to allow writes to specific projects. Each edit requires a prior read, a matching version, a unique excerpt, and explicit confirmation of the complete diff. The server refuses previews that cannot fit and checks the result after writing. The standard tool set is unchanged.

### Contributors

- [@williamcodes](https://github.com/williamcodes) - added guarded MCP editing for shared Overleaf projects ([#79](https://github.com/aloth/olcli/pull/79))

## [1.3.0] - 2026-12-13

### Added
- **Structured LaTeX compile diagnostics (`compileWithDiagnostics`, `parseLatexLog`, `olcli compile --json`, MCP `compile` / `compile_with_outputs`)** - parses Overleaf/TeX Live compile logs (`pdflatex`, `xelatex`, `lualatex`, `biber`, `bibtex`, `latexmk`) into structured `errors` and `warnings` with `file`, `line`, `severity`, and `message`. `olcli compile` now prints `file:line: message` diagnostics on failures or warnings and supports `--json` and `--no-diagnostics`; MCP `compile` and `compile_with_outputs` include structured diagnostics by default (`include_diagnostics: true`) even when compilation fails
- **Live document reading, remote project search, and LaTeX outline across Library, MCP, and CLI** - adds read-only MCP tools `read_doc` (live socket read with 1-based `start_line`/`end_line`/`max_lines` and document `version` for conflict-safe `edit_doc`'s `expected_version`), `search_project` (literal or regex search across editable project files with glob and context lines), and `get_outline` (`\part` through `\paragraph` across `\input`/`\include`/`\subfile` with cycle protection). Exposed on `OverleafClient` (`readDocRange`, `searchProject`, `getProjectOutline`, plus pure helpers `sliceTextLines`, `searchProjectFiles`, `parseLatexOutline`) and in the CLI via `olcli download <file> -o - --lines <start-end>`, `olcli project search <query>`, and `olcli project outline` (keeping the 22 top-level commands unchanged)
- **Native AI agent plugin manifests (`.claude-plugin/`, `.cursor-plugin/`, `.codex-plugin/`)** - bundles `olcli-mcp` with `SKILL.md` for one-step plugin/marketplace installation in Claude Code, Cursor, and Codex

## [1.2.1] - 2026-12-12

### Security
- **Updated runtime dependencies (`adm-zip` to 0.6.1, `@modelcontextprotocol/sdk` to 1.32.2, `zod` to 4.6.7, and transitive packages)** - resolves 13 production advisories including high-severity ZIP extraction, symlink-traversal, and decompression-bomb fixes in `adm-zip`, MCP SDK validation fixes, and critical transitive updates (`cross-spawn`, `proxy-addr`)

### Changed
- **MCP setup and documentation** - documented `list_history` required `project_id` and optional `limit` (default 20) parameters in `docs/MCP.md`, added one-line `claude mcp add` and `codex mcp add` commands to `README.md` and `docs/MCP.md`, and updated `server.json` description and landing page (`docs/index.html`, `docs/sitemap.xml`) to reflect real-time OT editing and project history

### Fixed
- **Bulk project backup examples (`README.md` and `docs/index.html`)** - creates the `backups/` output directory first and iterates over project IDs (`olcli list --json | jq -r '.[].id'`) instead of word-split names, preventing failures on spaces, slashes, or duplicate project names

### Contributors
- [@ImmortalWhiteIsBack](https://github.com/ImmortalWhiteIsBack) - `list_history` MCP parameter docs ([#76](https://github.com/aloth/olcli/pull/76)) and bulk backup README fix ([#77](https://github.com/aloth/olcli/pull/77))

## [1.2.0] - 2026-12-09

### Added
- **Project edit history across CLI, MCP, and library (`olcli project history`, MCP `list_history`, `client.listHistory`)** - lists a project's edit history newest first from `GET /project/<id>/updates`, following `nextBeforeTimestamp` cursors across pages: timestamps, versions, authors, modified document paths, added/renamed/removed file operations, and non-editor origins such as `upload`. Available via `olcli project history [project]` (`-n, --limit`, default 20, `--json`), the read-only MCP tool `list_history` (annotated `readOnlyHint: true` with `UNTRUSTED_CONTENT_NOTICE`), and the library method `listHistory(projectId, { limit })` with exported `ProjectHistoryUpdate`, `ProjectHistoryOperation`, and `ListHistoryOptions` types

### Fixed
- **Uploads and git pushes into existing folders on legacy self-hosted ShareLaTeX/CollabTex instances** ([#74](https://github.com/aloth/olcli/issues/74)) - adds an explicit legacy Socket.IO 0.9 `joinProject` fallback (and `6:::1+` callback-ack parsing) when a server does not auto-emit `joinProjectResponse`, so existing folder IDs are discovered before uploading; also preserves plain-text/HTML error bodies on non-2xx responses in `httpRequest` so `POST /project/<id>/folder` HTTP 400 (`file already exists`) and other server errors report the real status and message instead of a JSON parse failure

### Contributors
- [@GomFal](https://github.com/GomFal) - `olcli project history` command, `listHistory` library method, and offline tests ([#75](https://github.com/aloth/olcli/pull/75))

## [1.1.0] - 2026-12-08

### Added
- **Non-upload real-time OT text editing (`olcli edit`, `--ot`, MCP `edit_doc`)** - edit Overleaf text documents over the Socket.IO collaboration channel (`applyOtUpdate`) instead of HTTP `/upload`, so Overleaf records normal collaborative edits in History and merges with coauthors instead of whole-file upload replacements. Supports both `sharejs-text-ot` (with `meta.tc` for `--track`) and `history-ot` (`TextOperation` scan ops with per-op `tracking` and preserved collaborator tracked-delete ranges), and creates missing text documents via `POST /project/<id>/doc`. Includes ASCII-escaped Socket.IO 0.9 framing (`\uXXXX`) and 8 KiB wire-byte chunking so large multi-byte UTF-8 edits (such as CJK and LaTeX math) never drop or corrupt across `xhr-polling` packet boundaries
- **Multi-user concurrency and precision guardrails for OT edits** - `olcli pull`, `push`, and `sync` maintain last-synced text snapshots under `.olcli-base/` (ignored by `scanLocalFiles`) so `olcli push --ot` and `olcli sync --ot` perform a conservative 3-way line merge when collaborators edited elsewhere, write merged remote changes back locally, and refuse overlapping, adjacent, or missing-base conflicts with exit status 5 (`OtEditConflictError`) unless `--force` is passed. `olcli edit` supports surgical `--old`/`--new` replacement (with ambiguity and overlapping-match checks, `--occurrence`, `--all`, `--dry-run`, `--base`, and `--expected-version`), waits for `otUpdateApplied` commit confirmations, reconciles in-flight single-batch concurrent edits, and aborts multi-batch edits before sending stale offsets if a collaborator edits mid-transfer
- **MCP `edit_doc` tool, `push_file(mode="ot")`, and git remote helper `OLCLI_OT_PUSH=1`** - adds the write-gated `edit_doc` MCP tool (supporting `content`, `local_path`, or surgical `old_text`/`new_text`, optional `track`, `create_if_missing`, and `expected_version`), adds `mode: "ot"` + `track` to `push_file` (with live `planDocEdit` diffs and version-pinned `expectedVersion`), and adds `OLCLI_OT_PUSH=1` / `OLCLI_OT_TRACK=1` to `git-remote-overleaf` with 3-way base protection. Binary files and stored non-doc files still fall back cleanly to HTTP `/upload`

### Contributors
- [@Mr-xiongyq](https://github.com/Mr-xiongyq) - non-upload real-time OT text editing across CLI, MCP server, library, and git remote helper ([#73](https://github.com/aloth/olcli/pull/73))

## [1.0.0] - 2026-12-06

### Changed
- **Node.js 22 or newer required** - `engines.node` rises from `>=20.18.1` to `>=22.0.0`, matching the support policy in `docs/STABILITY.md`. Node 20 reached end of life on 2026-04-30; Node 22 ships the built-in WebSocket client used by `olcli auth --browser`
- **1.0 stability contract** - command and option names (`docs/CLI-CONVENTIONS.md`), exit statuses (`olcli help exit-codes`), `--json` field names and types, environment variables, the library exports (`docs/LIBRARY.md`), MCP tool names and input schemas, and `overleaf::` git remote URLs are covered by semantic versioning under `docs/STABILITY.md`. Deprecated aliases (`diff --main`, `project rename-bulk --apply`, `whoami`, `check`) remain supported through 1.x

### Added
- **Project identity and docs polish** - vector project mark (`docs/assets/logo.svg`) with explicit brand license (`docs/assets/LICENSE.md`), MCP Registry icon metadata in `server.json`, landing page mobile layout fixes, and standalone terminal workflow preview in `README.md`

## [0.19.0] - 2026-11-25

### Changed
- **Notice on Node older than 22** - olcli 1.0 will require Node 22 or newer. Until then `engines` still allows Node 20.18.1, and on an older runtime the `olcli` command prints one line saying so when stdout and stderr are a terminal. Pipes, CI logs, the MCP server and the git remote helper never print it
- **One spelling per option, old spellings kept** - `diff --main <path>` is now `diff -r, --resource <path>`, the option `compile`, `pdf` and `output` already use for the root document, and `project rename-bulk --apply` is now `project rename-bulk -y, --yes`, the confirmation `changes reject` uses. `--project` gains the short form `-p` on `push`, `sync`, `output` and `changes`, and `--yes` gains `-y`. `--main` and `--apply` keep working as hidden aliases; on a terminal they print one line per run naming the new spelling, and nothing changes for scripts reading a pipe. They are removed only in a major release
- **Behavior change for scripts: one exit-code table for every command** - `olcli help exit-codes` prints it: 0 success, 1 failure, 2 usage error, 3 reserved for "differences found", 4 not signed in or session rejected, 5 conflict (nothing was written), 130 interrupted. Until now nearly every failure exited 1, so a script could not tell an expired session from a typo or a network error. Changes: an unknown option or command, a missing argument or option value, an invalid value and a missing project exit 2 instead of 1; no credential, a rejected session and a password sign-in refused by a captcha exit 4 instead of 1, also for `auth status` and its hidden aliases `whoami` and `check`; a document that changed since the preview of `changes reject` and a name collision in `project rename-bulk` exit 5 instead of 1; a cancelled prompt exits 130 instead of 1. `diff --exit-code` keeps the statuses of diff(1) it documented before: 0 same, 1 different, 2 failed. `olcli auth status || olcli auth` keeps working

### Added
- **docs/STABILITY.md** - what semantic versioning will cover from 1.0: command and option names, exit statuses, `--json` field names and types (fields may be added in a minor release), environment variables, the library exports listed in docs/LIBRARY.md, MCP tool names and input schemas, and the Node.js support policy (1.0 requires Node 22 or newer; the minimum rises to Node 24 in 1.1). Not covered: human-readable output, Overleaf's own endpoints, and anything marked experimental, such as `changes suggest` and `suggest_changes`. Breaking changes only in a major release, at most one a year, after a deprecation notice in at least one minor release
- **`olcli changes suggest <file> [project]` (experimental)** - the CLI counterpart of the MCP tool `suggest_changes` and the library's `suggestChanges`: turns edits that reached Overleaf as plain text into tracked changes collaborators can accept or reject. The edits come as JSON in the shape of `SuggestionEdit[]` from `--edits <path>` or from stdin with `--edits -`. Without `--yes` it prints each edit's location as `path:line:column` with the suggested deletion and insertion, or why the edit is left alone, and writes nothing; with `--yes` it writes and refuses with exit status 5 when the document changed since the preview. `--json` prints the planned outcome or the result per edit. Same limits as the MCP tool: sharejs-text-ot documents only (history-ot is refused), collaborators with the document open see the old text for about 0.2 seconds, and the account needs edit access. Experimental: outside the stability promise, so its options and output may still change in a minor release
- **docs/CLI-CONVENTIONS.md and tests that enforce it** - one name per concept: `-p, --project`, `-r, --resource`, `-y, --yes`, `-o, --output`, `--dry-run`, `--json`, with `--verbose`, `--base-url`, `--cookie-name`, `--timeout` and `--no-color` global only. Tests walk the command tree and fail on a second spelling of a vocabulary option, a short flag bound to two long options, a subcommand redeclaring a global option, more than 21 visible top-level commands, and a README.md or SKILL.md commands table that names a command that does not exist or misses one. The page also lists the inconsistencies that are still open
- **`olcli help exit-codes` and `olcli help environment`** - help topics under the built-in `help` command: the exit-code table above, and every environment variable olcli reads. The root help names both topics; no new command

### Fixed
- **`whoami` and `check` no longer write to a pipe** - their pointer to `olcli auth status` is now the same one-line deprecation notice as other old spellings: once per run, on a terminal only, so a script that captures stderr of `olcli whoami` sees the report and nothing else

## [0.18.1] - 2026-11-18

### Fixed
- **`brew install aloth/tap/olcli` installs the commands again** ([#69](https://github.com/aloth/olcli/issues/69)) - the formula built from the GitHub source tarball, which has no `dist/`, and Homebrew removes the `prepare` script that builds it before packing, so the install finished without error but linked no `olcli`. The formula now installs the prebuilt npm package, the same one `npm install -g` uses, and the release workflow installs and tests the formula on macOS after every bump. Already fixed for 0.18.0: run `brew update && brew reinstall olcli`. Thanks to @floswald for the report and the diagnosis

## [0.18.0] - 2026-11-16

### Added
- **Turn pushed edits into suggestions (experimental)** ([#66](https://github.com/aloth/olcli/pull/66), [#70](https://github.com/aloth/olcli/pull/70)) - `suggestChanges(projectId, path, edits)` makes edits that reached Overleaf as plain text, through git, `olcli push` or a sync, show up as tracked changes that collaborators can accept or reject, as if they had been typed in Reviewing mode. Each edit is given as the old and new text with some text around it; olcli finds the new text, undoes the edit without tracking and redoes it with tracking. The text ends up as it was, so a git clone that pushed the edit has nothing new to pull. Each edit gets a result: `done`, `not-pushed` (the new text is not on Overleaf yet), `not-found`, `already-tracked` (running it again sends nothing), `unchanged`, `invalid` or `not-tracked` (the document was read again and no tracked change was found). `planSuggestions` reports the results without writing, and `expectedVersion` refuses to write when the document changed since. Review-only access is refused with `SuggestionPermissionError` before anything is written. Limits: sharejs-text-ot documents only (history-ot documents are refused), and collaborators who have the document open see the old text for about 0.2 seconds. Documented in docs/LIBRARY.md. Thanks to @fredericosantos for the idea and the first implementation
- **MCP tool `suggest_changes` (experimental)** ([#70](https://github.com/aloth/olcli/pull/70)) - lets an agent turn edits that are already on Overleaf into suggestions, for projects with track changes. Like the other write tools it asks first: the dialog lists each edit with its location and the suggested deletion and insertion, or why it is left alone. If no edit can become a suggestion it asks nothing and writes nothing, and it refuses to write when the document changed after the preview. Clients without elicitation get the preview only. Returns one result per edit

### Fixed
- **Password sign-in on overleaf.com says why it fails** - overleaf.com requires a captcha for password sign-in and answers a form post without one with HTTP 400, so `olcli auth --email`, and every command that signs in with `OVERLEAF_EMAIL` and `OVERLEAF_PASSWORD`, failed with only "Password login failed. HTTP 400". olcli now recognizes Overleaf's captcha rejection (`errorReason: "cannot_verify_user_not_robot"`), or, when the answer gives no reason, a login page with reCAPTCHA switched on for login, and stops with "<host> requires a captcha for password sign-in, which olcli cannot complete. Sign in with `olcli auth --browser`, or paste a session cookie with `olcli auth --cookie`." The CLI, the MCP server and the git remote helper print the same message; library code gets a `CaptchaRequiredError`. A wrong password keeps its old message, and the exit status is unchanged. On a terminal, `olcli auth --email` then asks "Sign in in the browser instead? [Y/n]" and runs the same flow as `olcli auth --browser` on yes; scripts, CI and the other commands never get a question
- **The progress spinner no longer hangs on a terminal without a width** - a terminal that reports a width of 0, such as a pseudo-terminal opened without a window size, made the spinner try to clear an endless number of lines on every frame, so a command printed control codes forever instead of finishing. Such a terminal now gets the plain output used for pipes and logs

### Changed
- **Password sign-in is documented as self-hosted only** - `olcli --help`, `olcli auth --help`, the README, docs/CONFIGURATION.md, docs/MCP.md and SKILL.md say that `--email` and `OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD` work only on self-hosted servers without reCAPTCHA and point to `olcli auth --browser` for overleaf.com. `olcli auth status` warns when password credentials would be used on overleaf.com, and its JSON output gains a `warnings` array

### Documentation
- **Contributing without an issue first** - CONTRIBUTING.md now welcomes pull requests at any time; for a larger change a draft pull request works as well as an issue. A pull request that does what it says is merged as it is, and remaining findings are fixed in a follow-up

## [0.17.0] - 2026-11-15

### Added
- **Context around tracked changes** ([#64](https://github.com/aloth/olcli/pull/64)) - `listTrackedChanges` and `listReview` accept `surroundingChars`. With it, each change carries `before` and `after`: up to that many characters of the visible text right before and right after the change. This lets an integration find a change again in a local copy that has moved on since, which `position` alone cannot do, especially for deletions. Works for sharejs-text-ot and history-ot docs. Off by default, so CLI output and JSON are unchanged. Thanks to @fredericosantos
- **`acceptTrackedChangesInDoc(projectId, docId, ids)`** ([#67](https://github.com/aloth/olcli/pull/67)) - accepts tracked changes in one doc with a single request, without reading the whole project before and after. Meant for editor integrations that already know the doc and read the project again themselves. `acceptTrackedChanges` now uses it internally and still checks the result; its behavior is unchanged. Thanks to @fredericosantos
- **Tracked-change types exported** ([#65](https://github.com/aloth/olcli/pull/65)) - `TrackedChange`, `ListTrackedChangesOptions`, `ProjectReview`, the acceptance and rejection plan types, `RejectConflictError`, `TrackedChangeKind`, `TrackedChangeAuthor` and `ShareJsTextOp` are exported from `@aloth/olcli`, so library code no longer has to import from `dist/client.js`. Thanks to @fredericosantos

### Fixed
- **Rate-limited requests are retried** ([#63](https://github.com/aloth/olcli/pull/63)) - Overleaf answers a burst of requests with HTTP 429 for about 25 seconds, so a command that sends several requests in a row, such as adding a comment and then reading the threads back, could fail with "Overleaf is rate limiting requests". Every request now retries a 429 up to 5 times, after about 1, 2, 4, 8 and 16 seconds with random jitter, or after the time in `Retry-After` when Overleaf sends one, capped at 60 seconds. A 429 means Overleaf did nothing, so retrying is safe for every request. `--verbose` logs each retry. The additional sockets olcli opens to read many docs in parallel do not retry, so a rate limit there still just drops that socket. Thanks to @fredericosantos

## [0.16.2] - 2026-11-11

### Fixed
- **Renaming a project you do not own says so instead of "Session expired"** ([#62](https://github.com/aloth/olcli/issues/62)) - Overleaf lets only the project owner rename a project and answers 403 to every collaborator, also with edit access, while the session stays valid. olcli reported that as "Session expired or invalid. Run: olcli auth", which sent users to sign in again for nothing. `olcli project rename` now checks the owner in the project list before sending anything and stops with "Only the project owner can rename a project. This project is owned by <email>." When the owner is not known in advance and Overleaf still answers 403, the message names the owner rule first and mentions `olcli auth` only as the second possibility. `olcli project rename-bulk` and the MCP tool `plan_project_renames` list projects owned by someone else as skipped instead of planning a rename that would fail. Thanks to @alessandrocornacchia for the report and the verbose log

## [0.16.1] - 2026-11-07

### Fixed
- **`git pull` through the git remote helper now brings in edits made on Overleaf, and `git push` no longer overwrites them** - the helper answered git's `list` command with the commit already in the clone, so after the clone `git fetch` and `git pull` never downloaded the project again, and a following `git push` overwrote newer edits by coauthors in every file it uploaded, without a warning. Present since the helper was added. A fetch now downloads the project and compares a sha256 of every file with the state of the last fetch or push, imports a new commit when something changed and none when nothing did. A push is refused, like a non-fast-forward push, when Overleaf has changes the clone has not fetched or when the pushed branch does not contain the last fetch (for example after a `git pull` whose merge conflict is still open); `git push --force` overwrites on purpose. Clones made with 0.16.0 or earlier have no record of the Overleaf state and are asked to run `git pull` once before their first push

## [0.16.0] - 2026-11-06

### Added
- **`olcli auth --browser`: sign in through a browser window** - opens the login page of the instance in the installed Chrome, Edge, Chromium or Brave with a new temporary profile (never your own), waits up to 5 minutes until you have signed in, and keeps only the session cookie. Works with SSO, Google, ORCID and two-factor logins, and olcli never sees your password. The browser is closed and the temporary profile deleted on success, error, timeout and Ctrl-C. Set `OLCLI_BROWSER` to the browser (an executable, or a macOS `.app` bundle) when it is not found in the usual places. Needs Node 22 or newer; no new dependency. `--browser` cannot be combined with `--cookie`, `--email` or `--password`. There is no MCP tool for sign-in, since an agent should not drive a login
- **`olcli auth status`** - one answer to "am I set up": the instance, the signed-in account, where the credential comes from (with its file path), the cookie name with the cookie masked to its last four characters and length, the config file and whether a password is stored. Exits 1 when no credential is found or the session is rejected, so `olcli auth status || olcli auth` signs in only when needed, and supports `--json`. `whoami` and `check` still work as hidden aliases of `auth status` and print a one-line pointer to it
- **Proxy support** - every request, including the connection used for the project tree, comments and tracked changes, honors `HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY` and `NO_PROXY` (lower-case names take precedence, as in curl). https:// instances are reached through a CONNECT tunnel with TLS end to end, so the proxy never sees the session cookie; credentials in the proxy URL are sent as `Proxy-Authorization`. `NO_PROXY` accepts host names, `.domain` suffixes, `host:port`, IP addresses and `*`. `localhost`, `127.0.0.0/8` and `::1` are always reached directly, whatever the proxy variables say. `--verbose` names the proxy for each request
- **`NO_COLOR` and `--no-color`** turn off color everywhere, including spinners

### Changed
- **Errors name the cause and the next command** - an expired or rejected session now reads "Session expired or invalid. Run: olcli auth" on every command, in the MCP server and in the git remote helper, instead of "Failed to fetch projects: 403". Other HTTP errors put the cause first and the status after it, with a pointer to `--verbose`; network errors and timeouts mention `--base-url`, `--timeout` and `HTTPS_PROXY`. A redirect to the login page is no longer followed
- **Easier cookie sign-in** - `olcli auth --cookie` without a value prompts for the cookie with hidden input, and `olcli auth --cookie -` reads it from stdin, so the cookie does not have to land in your shell history. A value on the command line still works and prints a warning. The bare value, a quoted value, `name=value` or a whole `Cookie:` header can be pasted. `auth --help` and `olcli auth` without options explain where to find the cookie in the browser developer tools. After a successful sign-in, `auth` prints the next steps (`olcli list`, `olcli pull "<name>"`). No message suggests passing `--password` on the command line any more
- **Project lookup is forgiving** - a project name is matched exactly first, then case-insensitively, then by a unique case-insensitive prefix, so `olcli pull phd` finds "PhD Thesis 2026" when no other project name starts with "phd". When several projects match, olcli lists them with their IDs and exits 1 instead of picking one. A miss suggests up to three similar names ("Did you mean") or points to `olcli list`
- **Behavior change: local names keep letters from any script** - `pull`, `zip` and `pdf` used to replace every character outside `a-z`, `A-Z`, `0-9`, `-` and `_` with `_`, so "Masterarbeit Müller" became `Masterarbeit_M_ller` and a Chinese title became a row of underscores. Letters, digits and symbols from any script are now kept; whitespace and characters unsafe in a path still become `_`, and names are capped at 200 bytes. A directory pulled by an earlier version is reused when its `.olcli.json` points at the same project and the new name does not exist yet, so `pull` does not download a second copy
- **Grouped root help** - `olcli --help` lists commands in workflow order under Account, Projects, Sync, Files, Build, Review, Settings and Help, with descriptions of at most 70 characters, and an Environment section lists every variable olcli reads
- **Behavior change for scripts: piped output is plain** - when stdout is not a terminal, `info`, `push` and `sync` print text instead of emoji and arrows, and when stderr is not a terminal, spinner results start with `ok:`, `error:`, `warning:` or `info:` instead of a symbol. A script that matched the `✖` or `✔` symbols in captured output needs to match `error:` or `ok:` instead
- **Commander 14** - the command-line parser is upgraded from Commander 12 to 14. Node 20.18.1 or newer is still required, as before
- **npm metadata** - the package description mentions the git remote helper, the MCP server and the TypeScript library, and the keywords include `mcp`, `mcp-server`, `model-context-protocol`, `git-remote-helper` and `ai-agents`

### Fixed
- **The Nix flake builds again** ([#24](https://github.com/aloth/olcli/issues/24)) - `flake.nix` shipped with an empty `npmDepsHash`, so `nix build` failed before fetching anything, and it still declared version 0.7.0. It now pins the hash of the current lockfile, reads the version from `package.json` and builds with Node 24

### Documentation
- **latexdiff demo** - the README shows a short recording of `olcli diff --latexdiff --pdf` turning a local edit into a marked-up PDF
- **Codex setup** - the README gives the MCP server configuration for Codex in TOML (`~/.codex/config.toml`) next to the JSON for Claude Code and Cursor
- **SKILL.md** - authentication uses `auth --browser` and `auth status` instead of the hidden `whoami` and `check`
- **README rewritten for the first run** - it opens with what olcli is for: coauthors keep the Overleaf web editor, olcli works on the free Overleaf plan and on self-hosted Community Edition, and it needs no git token. Install is one line each for Homebrew and npm, plus `nix run github:aloth/olcli` on Linux. The quick start signs in with `olcli auth --browser`, then the hidden cookie prompt or stdin, with a short section on finding the session cookie and a self-hosted quick start with `olcli config set-url`. Features list tracked changes (premium projects only), latexdiff, comments and the MCP server with write confirmation; a new section shows one MCP config for Claude Code, Codex and Cursor, and a short one covers proxy variables. The README is down from 533 to 224 lines
- **Deep dives moved to docs/** - the Diff section, including latexdiff and the `--exit-code` CI gate, is now docs/DIFF.md. Credentials, environment variables, timeout, ignore rules and deletion propagation are in docs/CONFIGURATION.md, and the library exports in docs/LIBRARY.md
- **Landing page updated** - https://aloth.github.io/olcli/ matches the new README: the npm description as title and meta description, browser sign-in, free plan and self-hosted, latexdiff, comments and tracked changes, and the MCP server asking before it writes. The test that checks every `olcli` command and flag on the page against the command tree now also fails on any em dash, with no exceptions

## [0.15.3] - 2026-11-02

### Fixed
- **`mv` and `rename_entity` move entities between folders** - `olcli rename` (alias `mv`) and the MCP tool `rename_entity` only renamed: a destination containing `/`, such as `olcli mv sub/x.txt chapters/x.txt`, failed with HTTP 400, although `mv` is documented as a move. The destination now decides what happens. A bare name renames in place and the entity keeps its folder, as before. A path with a folder part moves the entity into that folder through Overleaf's move endpoint and renames it if the last part differs, creating missing folders. A destination ending in `/` moves and keeps the name, and `/` alone or a leading `/` is the project root. Documents, files and folders can all be moved. The request is planned against the project tree first, so a destination that already exists, a missing source, or a folder moved into itself or one of its subfolders is refused with exit status 1 before any request that writes. When both the name and the folder change, olcli renames first and then moves, or moves first when the new name is already taken in the old folder, and undoes the first step if the second one fails. `rename_entity` accepts the same paths in `new_name`, its confirmation shows `From` and `To` and the folders it creates, and its result returns `old_path`, `new_path` and `created_folders`. Thanks to [@Wang-Chuming](https://github.com/Wang-Chuming) for reporting that the `mv` example could not move a file ([#61](https://github.com/aloth/olcli/pull/61))

### Changed
- **The MCP registry entry follows every release** - `publish.yml` gains a `publish-mcp-registry` job that runs after `npm publish` and publishes `server.json` to the official MCP registry, so `io.github.aloth/olcli` points at the version npm just shipped. Until now the entry was published by hand and would have stayed at 0.15.2. The job checks the `mcp-publisher` binary with cosign before running it and signs in through GitHub OIDC, so no registry token is stored in the repository.

### Documentation
- **SKILL.md, README.md and docs/MCP.md describe `rename`/`mv` as rename and move** ([#61](https://github.com/aloth/olcli/pull/61)) - the SKILL.md example `olcli mv chapters/draft.tex chapters/intro.tex` could not run in 0.15.2, as [@Wang-Chuming](https://github.com/Wang-Chuming) pointed out. The section added in #61 also said that an entity renamed out of a folder lands in the project root; in fact a rename always kept the folder. The section now documents the destinations listed under Fixed, the refusals, and the order of the writes, and the `upload --to` plus `delete` workaround is no longer needed. docs/ARCHITECTURE.md lists the move and folder endpoints

## [0.15.2] - 2026-10-26

### Fixed
- **`sync --verbose` prints the file list again** ([#7](https://github.com/aloth/olcli/issues/7)) - `sync` declared its own `--verbose` next to the global one, and the global one always took the flag, so the list of files deleted on the remote, skipped, or pushed never printed. `sync` now uses the global `--verbose`, and `olcli sync --dry-run --verbose` previews deletions as documented since 0.2.0. A test fails when a subcommand declares a flag that a parent command already declares
- **Behavior change for scripts: `diff --exit-code` exits 2 when the run fails** - without a credential, and on an unknown option or a missing option value, `diff --exit-code` exited 1, the status for "something differs", so a CI job could read an expired session as a changed paper. It now exits 2, as README.md and `diff --help` document. Without `--exit-code`, `diff` and every other command still exit 1 on failure
- **Behavior change for scripts: `whoami` exits 1 when not authenticated** - it printed "Not authenticated" or "Session invalid" and exited 0. It now exits 1 in both cases, so `olcli whoami || olcli auth` works
- **The git remote helper names a command that exists** - when no credential is found or the session is rejected, it said "Run 'olcli login'", which is not a command. It now says `olcli auth` or `OVERLEAF_SESSION`

### Changed
- **Package metadata for the MCP registry** - `package.json` gains `mcpName` (`io.github.aloth/olcli`), and a `server.json` describes the MCP server for the official MCP registry: the `olcli-mcp` command of `@aloth/olcli`, with `OVERLEAF_SESSION` as a required secret and `OVERLEAF_BASE_URL` and `OVERLEAF_COOKIE_NAME` as optional. The author contact in `package.json` is now home@alexloth.com
- **`changes accept` and `changes reject` help** - `--project` no longer claims to default to the last used project, which no command reads. Without it both commands use the project in `.olcli.json` in the current directory, as before

### Documentation
- **MCP setup with npx** - docs/MCP.md and SKILL.md started the server with `npx -y @aloth/olcli-mcp`, a package that does not exist. The examples now use `npx -y --package @aloth/olcli olcli-mcp`
- **Git remote helper** - docs/GIT-REMOTE.md says the helper reads `.olauth` from the current directory (the repository top level), not `~/.olauth`. Its Limitations section now states that a push uploads your version of every file your commits changed, so an edit a coauthor made to one of those files on Overleaf after your last fetch is overwritten, and that running `git pull` right before `git push` avoids it
- **Environment variables** - README.md lists every variable olcli reads, including the previously undocumented `OVERLEAF_COOKIE_NAME` and `OLCLI_CONCURRENCY`. docs/MCP.md names both session cookie names, `overleaf_session2` on overleaf.com and `overleaf.sid` on self-hosted instances, and shows `OVERLEAF_COOKIE_NAME`
- **SKILL.md** lists the `accept_tracked_changes` and `reject_tracked_changes` MCP tools and the `project rename <newname> [project]` signature. A test fails when a registered MCP tool is missing from SKILL.md or docs/MCP.md
- **Contributor credits** - the 0.6.0 entry credits [@Duccioo](https://github.com/Duccioo) (#31) and [@Littleor](https://github.com/Littleor) (#32), and the 0.4.1 entry thanks [@Seauagain](https://github.com/Seauagain) for #26. CONTRIBUTING.md states that a pull request the maintainer reimplements instead of merging is credited with a `Co-authored-by` trailer in the commit and in the CHANGELOG

## [0.15.1] - 2026-10-22

### Changed
- **MCP tools that change an Overleaf project ask the user before writing** - `push_file`, `delete_entity`, `rename_entity`, `rename_project`, `create_project`, `add_comment`, `reply_to_comment`, `resolve_comment`, `accept_tracked_changes`, and `reject_tracked_changes` with `apply: true` show a confirmation through MCP elicitation (form mode) and write only when the user checks "Confirm" and accepts. The dialog shows what will happen: for tracked changes each change with path, line, kind, author, and text plus a diff, for `push_file` the target path, size, and a diff against the current file, for comments and replies the exact text, for deletes and renames the resolved paths. Declining, dismissing, a timeout, or an error writes nothing, and the tool result says so. Previously `accept_tracked_changes` wrote immediately and `reject_tracked_changes` wrote as soon as the agent passed `apply: true`. Project content is written by collaborators and reaches the agent verbatim, so text in a comment or document could steer an agent into calling a write tool; the confirmation is answered by the user, not the agent. Input schemas are unchanged
- **Behavior change for MCP clients without elicitation support** - when the client does not declare the elicitation capability, the tools above no longer write. They return a preview, the `olcli` command that makes the same change from a terminal, and the opt-out. Setting `OLCLI_MCP_UNCONFIRMED_WRITES=1` in the server environment restores the 0.15.0 behavior, writing without asking and relying on the client's own tool approval; it also skips the dialog in clients that support elicitation
- **`accept_tracked_changes` writes only what was confirmed** - it refuses if a selected change no longer has the kind and text shown in the confirmation. `delete_entity` and `rename_entity` act on the entity shown in the confirmation

### Added
- **MCP tool annotations** - every tool declares `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint` as applicable
- **Untrusted-content notice** - the MCP server sends `instructions` stating that project content (document text, comments, tracked changes, file and project names) is written by collaborators and is data, not instructions. Tools that return project content say so in their descriptions, and `list_comments` adds the notice as a second text block after the unchanged JSON block

### Fixed
- **The MCP server reported version 0.8.0** - it now reports the package version

## [0.15.0] - 2026-10-20

### Added
- **Tracked changes** ([#58](https://github.com/aloth/olcli/issues/58)) - `olcli comments list --changes` lists suggested insertions and deletions next to comments, and `olcli changes accept <ids...>` and `olcli changes reject <ids...>` accept or reject them. `reject` shows a diff and writes nothing unless `--yes` is given. The MCP server gains `include_changes` on `list_comments` and the tools `accept_tracked_changes` and `reject_tracked_changes`. Track changes is an Overleaf premium feature: it is only available in projects whose owner has a premium plan, and invited collaborators on any plan can then use it

## [0.14.0] - 2026-10-15

### Added
- **`olcli comments list --concurrency <n>` and the `OLCLI_CONCURRENCY` environment variable** set how many sockets fetch docs in parallel, from 1 to 8 (default 4). The option takes precedence over the variable, and `1` restores the previous one-socket behavior. Values outside the range are rejected with an error

### Changed
- **`olcli comments list` (and `resolve`, `reopen`, `delete`, which look the thread up first) joins docs over four sockets instead of one doc at a time** - the command joined every doc in the project serially at about 0.25 s each, so a 43-doc project took around 14 s. One socket cannot overlap requests, since the long-poll gives an acknowledgment to whichever request polls first and the others time out, so the docs are spread across a small pool of sockets instead
- **A failed doc join stops the socket pool cleanly** - after the first failure no socket starts another join, and the error is reported only after every socket has been closed. Previously the remaining sockets kept joining docs in the background after the command had already failed
- **Extra sockets that are rate limited fall back to fewer sockets** - if Overleaf answers HTTP 429 when an additional socket opens, that socket is dropped and the remaining ones take over its docs, down to a single socket. A 429 on the first socket still fails the command

## [0.13.1] - 2026-10-09

### Fixed
- **`git push` through `git-remote-overleaf` no longer drops or corrupts files** ([#59](https://github.com/aloth/olcli/pull/59)) - the fast-export parser counted `data <N>` blocks as latin1 bytes while Git counts UTF-8 bytes. Any file with non-ASCII characters left the parser short of the announced length, so it swallowed the following lines as file content: files after it were silently skipped, deletions were missed, and the content that did arrive was mangled, while the push still reported success
- **Binary files such as images and PDFs now push byte for byte** - the remote helper read the stream with `readline`, which decodes every payload as text and cannot give the original bytes back, so a pushed PNG or PDF arrived at the right size but corrupted. Commands are now read as lines and `data <N>` payloads as exactly N raw bytes, which also removes the text-decoding problem above at its root
  - Quoted paths, which Git emits for names with spaces or non-ASCII characters, are now unquoted before upload
  - `parseFastExport` moves to `src/fast-export.ts`; `test/fast-export.test.ts` covers all 256 byte values, UTF-8, CRLF, a quoted path, a deletion, and payloads split across chunk boundaries
  - `git pull` and `git fetch` were not affected. Overleaf itself normalizes CRLF line endings in text files to LF

### Contributors
- [@am009](https://github.com/am009) - found and fixed the UTF-8 byte counting in the remote helper ([#59](https://github.com/aloth/olcli/pull/59))

## [0.13.0] - 2026-09-11

### Added
- **`olcli diff --latexdiff` marks the revision up inside the document** ([#55](https://github.com/aloth/olcli/issues/55)) - the follow-up left open when the core `diff` command shipped in 0.10.0. A unified diff is the right artifact for a developer and the wrong one for a thesis advisor, who expects deletions struck through and additions underlined. It runs on the two sides `diff` has already fetched, so the markup describes exactly what the patch output does - struck through is what a push would overwrite, underlined is what it would upload - and costs no extra request
  - Requires `latexdiff` on PATH, which ships with TeX Live and MacTeX. A missing binary is reported as a setup problem with the install command for the platform, not as a failure of `diff`; nothing else in the command needs an external tool
  - `\input` and `\include` are inlined before comparing, with `--no-flatten` to opt out. Without it a remote compile resolves those against the files in the project - the *old* content - and produces a PDF marking up the root document while showing every input file as unchanged. Wrong in a way that is very hard to notice
  - Output goes to `.olcli-diff/`, dotted because `scanLocalFiles` skips dotted entries before any ignore rule is consulted. A plain `main-diff.tex` next to the document would be uploaded to Overleaf by the next `push`
  - The root document is the `.tex` file declaring `\documentclass`. Several candidates are reported and listed rather than resolved by preferring `main.tex`: marking up the wrong document produces a plausible PDF describing the wrong revision
  - `--latexdiff-opt` passes options straight through (`--latexdiff-opt --math-markup=0`), since the remote tree is on disk only for the duration of the run and cannot be handed to `latexdiff` by hand afterwards
- **`--pdf` compiles the marked-up document on Overleaf**, so a reviewable PDF needs no local TeX installation - the reason the flag was proposed in [#45](https://github.com/aloth/olcli/issues/45)
  - Overleaf's compile endpoint takes a path that must already be in the project; there is no way to compile a document that is not. So the markup is uploaded as `olcli-latexdiff.tex` next to the root document, compiled, downloaded, and removed. That is a real mutation of the project for the duration of one compile, and the command says so before it does it
  - It refuses rather than overwrites if a file of that name already exists, deletes from a `finally` with nothing in between able to terminate the process first, and prints the exact `olcli rm` command if the delete itself fails or the run is interrupted
  - Placed next to the root document rather than at the project root, so relative `\includegraphics` and `\bibliography` paths resolve exactly as they do for the document it was built from
  - A compile failure writes the CLSI log next to the marked-up source instead of reporting only a status, and deletes a PDF left by an earlier run rather than leaving one that describes a different revision. The compile runs against the project, so a `.sty` or `.cls` that exists only locally is the usual cause and the message says so. A missing *figure* is not: Overleaf draws a placeholder box naming the file and still reports success
- **`src/latexdiff.ts`** - root document detection, argument construction, output naming and failure interpretation are functions over data, unit-tested with no Overleaf account and no `latexdiff` binary. 21 tests, in the suite CI already runs
- **`olcli diff --exit-code` makes the command a CI gate** ([#48](https://github.com/aloth/olcli/pull/48)) - the second follow-up left open when the core `diff` command shipped in 0.10.0. It reports `diff(1)`'s statuses: `0` when nothing differs, `1` when something does, `2` when the run itself failed
  - The `1` vs `2` split is the whole feature. A pipeline that cannot separate "the project differs" from "the run failed" reads an expired session cookie as a content change, and a job that goes red for the wrong reason sends whoever reads the log looking for a diff that was never computed. All ten failure paths in the command move to `2` together - bad flag combinations, a missing directory, an unresolvable project, a `latexdiff` that is not installed, a failed remote compile - so no failure can be mistaken for a difference
  - Failures stay `1` when the flag is absent, which is what every other command exits, so scripts that check `olcli diff` for success are unaffected
  - The status is *set* rather than exited on. `process.exit` discards whatever is still buffered on a non-TTY stdout, and `olcli diff --exit-code > patch.txt` is exactly a large patch going into a pipe: measured here, exiting outright truncated a 1.5 MB patch to the 128 KB pipe buffer and lost 91% of it mid-hunk. Returning lets node flush first
  - The gate covers whatever was compared, so `--file` narrows it to one file the way a `git diff --exit-code` pathspec does, and a `--file` matching nothing is `0` rather than an error. Under `--latexdiff` it reports on the project rather than on the markup - a changed figure is a real difference even though a marked-up root document cannot show one
  - Exit statuses and the "unchanged files are not differences" rule are pinned by unit tests in `test/diff.test.ts`; `test/e2e.sh` gains eight cases covering the clean tree, a difference, `--file` narrowing, the redirected-output case and both failure statuses

### Contributors
- [@Waynting](https://github.com/Waynting) - `--latexdiff` and `--pdf` ([#56](https://github.com/aloth/olcli/pull/56)), `--exit-code` ([#57](https://github.com/aloth/olcli/pull/57))

## [0.12.0] - 2026-09-06

### Added
- **`CONTRIBUTING.md`** ([#52](https://github.com/aloth/olcli/pull/52)) - the setup facts that were previously only discoverable by reading the workflow file: `npm ci` rather than `npm install`, the exact Node floor rather than the major, why `test/e2e*.sh` sits outside `npm test`, and how to run the e2e suite against your own project
  - Records two repository behaviors that look like a broken pull request and are not: CI from a first-time contributor waits at `action_required` until a maintainer approves it, and "Update branch" only appears when the branch merges cleanly
  - ⚠️ `test/e2e-ignore.sh` and `test/e2e-issue7.sh` have a project ID hardcoded and only run against that one project. Documented rather than changed, since making them configurable is a code change
- **`docs/ARCHITECTURE.md`** ([#53](https://github.com/aloth/olcli/pull/53)) - why the client looks the way it does. There is no public Overleaf API, so it authenticates as a logged-in browser session and calls the endpoints the web editor's own JavaScript calls
  - The numbered fallbacks in `extractCsrfToken` and `listProjects` are successive Overleaf redesigns rather than defensive clutter, and `client.ts` now says so at the lines themselves
  - `uploadFile` replaces whole files rather than sending edit operations, which is why `push` has no merge semantics and why `diff` needed to exist at all
  - The module map is organized by whether something needs an Overleaf account, since that is the question that decides where new logic goes
  - Corrects the `client.ts` file header, which claimed to provide programmatic access to Overleaf's REST APIs
- **`SECURITY.md`** - a private route for credential bugs. Private vulnerability reporting is enabled on the repository, so the file points there first and gives an email address as the fallback. It also records which parts of the credential handling are deliberate: the config directory holds plain JSON by design and `olcli check` prints its path, so only credentials appearing somewhere *else* are a defect
- **`CITATION.cff`** - makes the package citable through GitHub's own citation control rather than leaving a reader to assemble the fields from `package.json`

### Fixed
- **`olcli logout` left `.olauth` behind and reported success anyway** ([#50](https://github.com/aloth/olcli/issues/50)) - it cleared the global config and printed `Credentials cleared`, while the `.olauth` file in the current directory survived. That file is consulted *ahead* of the global config, so the user stayed authenticated in that directory - and in `olcli-mcp`, which reads it too. `logout` now clears both and lists what it actually removed
  - Environment variables cannot be unset by a child process, so `OVERLEAF_SESSION` and `OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD` are now reported instead of ignored. They outrank everything on disk, and a logout that stays silent about them repeats the original mistake in a different place
- **`olcli auth` claimed `Password login saved.` even under `--no-save-password`** - the same class of bug: a message stating an outcome that did not happen. It now reports what was actually stored

### Changed
- **The account password is no longer persisted by default** ([#50](https://github.com/aloth/olcli/issues/50)) - it is written only when you ask for it with `--save-password`. The session cookie is stored either way and is what every later command uses; the password only bought an automatic re-login after that cookie expired. A cookie is scoped to olcli and rotates, a password is reusable everywhere and cannot be revoked without changing it
  - `--no-save-password` still parses and still means "do not save", so existing scripts keep working - it is simply the default now
  - **Behavior change for self-hosted users:** an expired session no longer re-logs in silently. Re-run `olcli auth`, pass `--save-password` to keep the old behavior, or set `OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD`
- **`olcli auth --password` is now optional and prompts instead** ([#50](https://github.com/aloth/olcli/issues/50)) - passing it puts the password in shell history, so `olcli auth --email you@example.com` now reads it from the terminal without echoing. The flag still works and warns; with no terminal available, the error names `OVERLEAF_EMAIL`/`OVERLEAF_PASSWORD`, which every command already reads
  - Keystroke handling is a pure reducer so it can be tested without a pty. Driving the real prompt over one is what surfaced the bug it now guards: filtering only the ESC of an arrow key left the printable `[` and `A` behind and silently appended them to the password
- **`olcli check` now reports whether a password is stored** and whether a `.olauth` file is present, never the values. Answering "is my password on disk?" previously meant opening the config file

### Internal
- CI status badge in the README, reporting what `ci.yml` has been running since 0.10.0
- Spelling normalized to American English across the changelog and `docs/ARCHITECTURE.md`: `behaviour`, `organised`, `colourized`, `normalisation`. Identifiers in `src/` are untouched - `colourizeDiffLine` and the `colour` locals are code, and renaming them belongs in a change that touches that code anyway
- `CONTRIBUTING.md` now states the spelling rule rather than leaving it to be discovered in review, and names `CITATION.cff` as the third place a release bumps alongside `package.json` and `package-lock.json`. It is the one with no test behind it

### Contributors
- [@Waynting](https://github.com/Waynting) - credential handling ([#51](https://github.com/aloth/olcli/pull/51)), `CONTRIBUTING.md` ([#52](https://github.com/aloth/olcli/pull/52)), `docs/ARCHITECTURE.md` ([#53](https://github.com/aloth/olcli/pull/53))

## [0.11.0] - 2026-09-04

### Added
- **`olcli project create <name>`** ([#47](https://github.com/aloth/olcli/pull/47)) - create a blank or example Overleaf project from the command line
  - `--template blank|example` picks an empty project or Overleaf's example document, `--json` prints the created project for scripting
  - The new project becomes the remembered project, so a following `pull` or `push` needs no argument
  - `OverleafClient.createProject()` exposes the same thing through the programmatic API, with `ProjectTemplate`, `CreateProjectOptions` and `CreatedProject` exported from the package root
  - Tested against a local HTTP server that captures the outgoing request, so request construction, response mapping, validation and failure paths are covered without an Overleaf account
- **`create_project` MCP tool** - the same thing for AI assistants, so one asked to start a new paper does not have to shell out to the CLI
  - Applies rather than previews, unlike `plan_project_renames`. That one is plan-only because a bulk rename across an account is unrecoverable; creating is additive, touches nothing existing, and an unwanted project can be deleted afterwards
  - Returns the created project plus the template used, so a caller can tell a blank project from an example one without asking again
  - Registration verified over a real MCP handshake: `tools/list` returns 19 tools including `create_project`

### Fixed
- **The documented global config path was wrong on macOS.** The README named `~/.config/olcli-nodejs/config.json`, but `conf` resolves to `~/Library/Preferences/olcli-nodejs/config.json` there. The path is platform-dependent and is no longer hardcoded in the docs; `olcli check` and `olcli auth` both print the real one

### Contributors
- [@mohamedsobhi777](https://github.com/mohamedsobhi777) - `olcli project create` ([#47](https://github.com/aloth/olcli/pull/47))

## [0.10.0] - 2026-09-03

### Added
- **`diff_project` MCP tool** - the MCP counterpart of `olcli diff`, so an assistant can preview what a push would change without shelling out to the CLI. Read-only: nothing is uploaded or written
  - Returns one entry per changed file with `path`, `status`, `binary` and a unified `patch`, rather than one block of diff text. The other 17 tools return JSON and an agent should be able to filter by status without parsing output
  - `name_only` drops the patch text, `file` restricts to one path, `context` sets hunk width, and both ignore switches mirror the CLI flags
  - Same semantics as the command: the remote is fetched fresh on every call and `remote_fetched_at` is part of the response, because a collaborator editing between the call and a later push can still change the outcome
  - Registration verified over a real MCP handshake rather than by reading the source: `tools/list` returns 18 tools including `diff_project`, with `project_id` and `local_dir` required
- **`olcli diff [project] [dir]`** ([#45](https://github.com/aloth/olcli/issues/45)) - content-level preview of what a push would change
  - `push --dry-run` answers *which files*; there was no way to see *what changed inside them* short of pulling into a scratch directory and running `diff(1)` by hand
  - Unified diff to stdout, colorized when stdout is a TTY. `--name-only` for paths only, `--file <path>` for a single file, `-U <n>` for context width
  - **The remote side is fetched fresh on every run**, and the command says so in `--help` and in its output footer. `.olcli.json` records remote *paths*, never remote *contents*, so there is no stored snapshot to compare against - "diff against the last pull" would have meant inventing a content cache, not reusing one. Fetching fresh is also what makes the diff describe what a subsequent `push` will overwrite, which is the question the command exists to answer
  - Cost of fetching fresh is one request: `downloadProject` returns the whole project as a single archive, the same call `pull` and `sync` already make. Per-file fetching would have been one request per file and still could not have identified which files differ without downloading them
  - `a/` is the remote and `b/` is local, so a `+` line is content `push` would upload and a `-` line is content it would overwrite
  - Binary files (PDFs, images) are reported as `Binary files ... differ`, detected by a NUL byte in the first 8000 bytes. No attempt is made to be cleverer
  - Both sides pass through the same ignore layers and the same dotfile rule. Filtering only the local side would have listed `output.pdf` and every stray `.aux` on Overleaf as a local deletion on every run
  - Remote-only files are reported but flagged as untouched by a plain `push`, since only `push --delete` removes them
  - Archive entries whose names escape the target directory are dropped, consistent with what `pull` refuses to extract
- **Continuous integration for pull requests**
  - The repository had no CI for pull requests. Only `publish.yml` existed, triggered by tags, so a change was first executed by a machine other than the author's at release time
  - `.github/workflows/ci.yml` runs `npm ci`, lint, build and test on pull requests and on pushes to `main`, across Node 20.18.1 and 24
  - A final step verifies `dist/cli.js`, `dist/mcp.js`, `dist/remote-helper.js` and `dist/index.js` are non-empty and that `node dist/cli.js --version` runs. `tsc` exiting zero does not prove entry points were emitted, and this is the step that caught the Node 18 breakage above on its first run
  - `test/e2e*.sh` are deliberately excluded: they drive a real Overleaf account
- **A working `npm run lint`** ([#46](https://github.com/aloth/olcli/issues/46)). The script had been defined since the initial release with no `eslint` in `devDependencies` and no configuration, so it failed on every clean install. Adds `eslint` 9 with `typescript-eslint`, flat config, no type-checked rules
  - `no-explicit-any` is a warning rather than an error. 58 pre-existing occurrences sit where untyped JSON comes back from Overleaf, which publishes no schema for those responses. As an error, CI would be red on `main` from the day it was switched on

### Changed
- Local file scanning extracted into `src/scan.ts`. `push` and `sync` each carried their own copy of the same walk-and-filter loop and the two had already drifted (`sync` guarded against a missing directory, `push` did not); `diff` would have made a third. Same reasoning as `src/rename-plan.ts` in 0.9.0
- `push --dry-run` now notes that its list is selected by modification time and points at `olcli diff` for content changes. The two commands answer different questions and will disagree - a file touched but not edited appears in `push --dry-run` and not in `diff` - so the overlap is resolved by making each one say what it measures rather than by merging them

### Fixed
- **`engines` claimed Node 18 support that did not exist.** olcli would not start at all on Node 18: `client.ts` imports `cheerio` at module load, `cheerio@1.2.0` depends on `undici@7.x`, and undici references `File` as a global, which Node only exposes from 20 onwards. The process died with `ReferenceError: File is not defined` before printing anything, including `--version`
  - Published 0.9.1 declared `engines: { node: ">=18" }` while its own lockfile resolved `cheerio 1.2.0` and `undici 7.20.0`, both declaring `>=20.18.1`. The manifest and the dependency tree contradicted each other
  - `engines` is now `>=20.18.1`, the exact floor every `undici` release in the `^7.19.0` range requires. Not `>=20`: the floor is a patch version, and rounding it down would restate the same kind of claim this release is fixing
  - Node 18 reached end of life on 2025-04-30. Pinning `cheerio` back to `~1.1.0` to keep it was considered and rejected: it freezes a dependency that would need manual attention on every future update, and its `undici@^7.10.0` range was never measured to actually work on 18
  - Verified against real Node 20.18.1 and 20.20.2 binaries, not against a version string: `npm ci`, lint, build, tests and `node dist/cli.js --version` all pass, and `dist/client.js` imports without error

### Internal
- Removed dead code the new lint setup surfaced: `printFolder` in `cli.ts`, unreachable since the initial 0.1.0 release and only ever calling itself; five imports that were pulled in and never referenced; twelve `catch (e)` clauses that never read the binding; three `let` bindings never reassigned. No behavior change
- `docs/MCP.md` and `SKILL.md` listed 15 and 17 MCP tools against 18 registered. `rename_project` and `plan_project_renames` had been missing since they were added; both files are now checked against the registrations rather than maintained by hand

### Notes
- New runtime dependency: [`diff`](https://www.npmjs.com/package/diff) `^9.0.0`, which has no dependencies of its own
- Comparison, rendering and remote-tree filtering live in `src/diff.ts` as pure functions, so they are unit-tested without an Overleaf account (`npm test`). Like `rename-plan.ts`, they are not re-exported from the package root
- `latexdiff` integration (`--latexdiff`, `--pdf`) is deliberately left out of this change and will follow separately

### Contributors
- [@Waynting](https://github.com/Waynting) - `olcli diff` ([#48](https://github.com/aloth/olcli/pull/48))

## [0.9.1] - 2026-09-01

### Fixed
- **Zip-slip path traversal when extracting project archives** ([#44](https://github.com/aloth/olcli/pull/44), reported and fixed by [@Waynting](https://github.com/Waynting))
  - `pull` and `sync` joined each archive entry name onto the target directory with no validation, so an entry named `../../../../home/user/.bashrc` would be written outside the project directory
  - adm-zip's own `extractAllTo()` guards against this, but olcli extracts manually via `entry.getData()` and `writeFileSync()`, which bypasses it
  - This matters because olcli supports self-hosted Overleaf and ShareLaTeX instances, so the archive does not always come from a server the user controls or trusts
  - New `resolveWithin(baseDir, relativePath)` in `src/paths.ts` resolves a candidate path against the base directory and returns `null` unless the result is strictly inside it. Rejects `..` escapes, absolute paths, Windows drive letters, the base directory itself, and sibling-prefix cases where `/tmp/project-evil` string-prefixes `/tmp/project`
  - `pull` skips unsafe entries with a warning and excludes them from the `remoteManifest` written to `.olcli.json`, so they cannot enter deletion propagation on a later sync
  - `sync` filters them when building its remote file map and re-checks in the write loop
  - Well-formed archives are unaffected: safe entry names resolve to exactly the paths they did before

### Added
- `npm test` script running `test/paths.test.ts` via `node:test` and the existing `tsx` dev dependency. `publish.yml` already called `npm test --if-present`, which was a no-op until now, so this turns it into a real gate before publish. No new dependencies

## [0.9.0] - 2026-08-24

### Added
- **`olcli push --delete`** - opt-in propagation of local deletions to the remote
  - `push` has never removed remote files, so a file deleted locally stayed on Overleaf indefinitely. `sync` already handles this ([#7](https://github.com/aloth/olcli/issues/7)), but `sync` pulls the remote over the working tree first, which is not acceptable when the local tree is the source of truth
  - Deletion candidates come from `pushManifest` in `.olcli.json` (what this directory last uploaded), **never** from the remote listing - files uploaded by collaborators through the web editor are left alone
  - Skipped entirely when no baseline manifest exists (first push from a directory), since "deleted locally" and "never existed here" cannot be told apart
  - Deletions run *after* uploads, so a rename never leaves the remote without the file
  - Opt-in: default `push` behavior is unchanged
- **`olcli project rename <newname> [project]`** - rename the project itself
  - `olcli rename` targets a doc/file/folder *inside* a project; there was no way to rename the project
  - `--dry-run` prints the change without applying it
  - Renaming to the current name is a no-op with an info message, not an error
- **`olcli project rename-bulk`** - pattern-based rename across many projects
  - Filters with `--match <regex>`, transforms with `--search`/`--replace`, `--prefix`, `--suffix`
  - **Dry-run is the default.** `--apply` is required to change anything - inverted from the usual convention because Overleaf keeps no project-name history, so a bulk rename fired on a typo cannot be undone
  - `--max <n>` refuses to apply when more than `n` projects would change
  - **Collision detection**: refuses to apply when two projects would end up with the same name, or when a target name is already taken by an untouched project. Overleaf tolerates duplicate names, so without this check the operation would succeed silently and leave projects that cannot be told apart in any listing
  - A failure mid-run is reported and the remaining renames continue; a partial run is recoverable by re-running, aborting midway would leave the same partial state with no report
- **MCP tool `rename_project`** - rename a project through the MCP surface
- **MCP tool `plan_project_renames`** - preview a bulk rename; returns planned renames, skipped projects and collisions
  - Deliberately plan-only. There is no apply counterpart on the MCP surface: an account-wide rename is unrecoverable, so applying a plan requires a human running `olcli project rename-bulk --apply`

### Changed
- Rename planning logic extracted into `src/rename-plan.ts` as a pure function, so the CLI and the MCP server evaluate the same rules. Two copies would drift, and the collision check is the part that must not

### Notes
- `.olcli.json` gains an optional `pushManifest` field. Older versions ignore unknown fields, so downgrading is safe. When no `pushManifest` exists, `push --delete` falls back to the `remoteManifest` written by `pull`

## [0.8.0] - 2026-08-08

### Added
- **Compile a specific `.tex` file as the root document** ([#38](https://github.com/aloth/olcli/pull/38)) - contributed by [@SomeBottle](https://github.com/SomeBottle)
  - New `-r, --resource <path>` option on `compile`, `pdf`, and `output`
  - Sets `rootResourcePath` on the Overleaf compile endpoint, so multi-document projects can build `appendix.tex`, a checklist document, or any other file independently
  - Useful for pulling a per-document `.bbl` when preparing arXiv bundles
  - MCP tools `compile`, `download_pdf`, and `compile_with_outputs` accept an optional `resource_path`
  - Clearer error when a compile fails and a resource path was given, hinting that the file may not exist in the project
  - E2E coverage for compile, PDF download, output listing, and log download with `--resource`
- **`--to <path>` option on `olcli upload`** ([#40](https://github.com/aloth/olcli/pull/40), closes [#39](https://github.com/aloth/olcli/issues/39)) to state the remote destination explicitly

### Fixed
- **Absolute paths passed to `olcli upload` no longer mirror the local directory structure into the project** ([#39](https://github.com/aloth/olcli/issues/39)) - reported by [@SomeBottle](https://github.com/SomeBottle) while working on #38
  - `/tmp/tmp.abc123/paper.tex` previously uploaded to `tmp/tmp.abc123/paper.tex`; it now lands in the project root as `paper.tex`
  - Relative paths are unchanged, so `figures/diagram.png` still lands in the `figures` folder
  - `.` and `..` segments are normalized, and paths that would escape the project root are collapsed rather than passed through
  - MCP `push_file` uses the same resolution for `remote_path`, so CLI and MCP agree
  - Path logic extracted into `src/paths.ts`

## [0.7.0] - 2026-07-02

### Added
- **Git remote helper** ([#36](https://github.com/aloth/olcli/issues/36)) — use Overleaf projects as native git remotes with `git clone overleaf::<url>`, `git push`, and `git pull`. Implements the `fast-import`/`fast-export` protocol with mark-based incremental tracking. New `git-remote-overleaf` binary registered in package. Originally proposed in [#15](https://github.com/aloth/olcli/pull/15) by [@bicheTortue](https://github.com/bicheTortue).
- Supports custom/self-hosted instances via URL: `git clone overleaf::https://overleaf.example.com/project/<id>`
- Auth via `OVERLEAF_SESSION` env var, `~/.olauth`, or stored config
- Debug mode via `GIT_REMOTE_OVERLEAF_DEBUG=1`

### Improved
- README restructured — extracted MCP docs to `docs/MCP.md` and git remote docs to `docs/GIT-REMOTE.md`
- Landing page (`docs/index.html`) updated with dynamic badges, git remote feature, and MCP section
- SKILL.md updated with git remote, MCP, comments, and "when to use which mode" decision table

## [0.6.0] - 2026-06-30

### Added
- **Configurable HTTP timeout** ([#35](https://github.com/aloth/olcli/pull/35), closes [#30](https://github.com/aloth/olcli/issues/30)) — contributed by [@rarensu](https://github.com/rarensu)
  - Global `--timeout` CLI option
  - `OVERLEAF_TIMEOUT` environment variable
  - `olcli config set-timeout` / `olcli config get-timeout` to persist
  - Precedence: flag > env > config > default (10000ms)
  - Fixes network timeouts for users behind proxies or with slow connections ([#29](https://github.com/aloth/olcli/issues/29))
- **Reply to comment threads** ([#34](https://github.com/aloth/olcli/pull/34), closes [#33](https://github.com/aloth/olcli/issues/33)) — contributed by [@rarensu](https://github.com/rarensu)
  - `olcli comments reply [project]`
  - New `reply_to_comment` MCP tool for AI agents
- **Password login for self-hosted instances** ([#32](https://github.com/aloth/olcli/pull/32)) — contributed by [@Littleor](https://github.com/Littleor)
  - `olcli auth --email --password ***`
  - Auto-refreshes expired sessions using stored credentials
  - `OverleafClient.fromPasswordLogin()` static factory method
  - MCP server automatically falls back to password login when cookie expires
  - Ideal for self-hosted Overleaf/ShareLaTeX without reCAPTCHA
- **Session cookie persistence improvements** ([#31](https://github.com/aloth/olcli/pull/31)) — contributed by [@Duccioo](https://github.com/Duccioo)
  - `getSessionCookiePair()` for robust cookie name detection
  - Credential persistence helpers exported via library API
  - Supports varied cookie names across Overleaf versions (`overleaf_session2`, `overleaf.sid`, `sharelatex.sid`)

### Contributors
- [@rarensu](https://github.com/rarensu) (Richard Lawrence) — timeout configuration, comment replies
- [@Littleor](https://github.com/Littleor), [@Duccioo](https://github.com/Duccioo) — password login, session persistence

## [0.5.0] - 2026-06-13

### Added
- **Library export** — olcli is now dual-use (CLI and importable library):
  ```ts
  import { OverleafClient } from '@aloth/olcli';
  const client = await OverleafClient.fromSessionCookie(cookie);
  ```
  All types and interfaces exported with full TypeScript declarations.
- **MCP server (Model Context Protocol)** — new `olcli-mcp` binary with 14 tools for AI agents (Claude Desktop, Cursor, Windsurf):
  - `list_projects`, `get_project_info`, `get_entities`
  - `pull_project`, `push_file`, `download_file`
  - `compile`, `download_pdf`, `compile_with_outputs`
  - `list_comments`, `add_comment`, `resolve_comment`
  - `delete_entity`, `rename_entity`

### No Breaking Changes
- CLI works identically to v0.4.1
- All existing scripts and workflows continue as-is

## [0.4.1] - 2026-06-12

### Fixed
- **PDF output selection** ([#26](https://github.com/aloth/olcli/issues/26), thanks [@Seauagain](https://github.com/Seauagain)!) — `olcli pdf` now correctly downloads the main compile output (`output.pdf`) instead of potentially picking up figure PDFs or `*-eps-converted-to.pdf` intermediates that appear earlier in the output file list.

## [0.4.0] - 2026-06-01

### Added
- **Review comment management** ([#25](https://github.com/aloth/olcli/pull/25)) — thanks [@shiquda](https://github.com/shiquda)! 🎉
  - `olcli comments list` — view comments with source file, line/column, selected text, messages, and optional context
  - `olcli comments add` — attach a comment to selected text or an explicit source range
  - `olcli comments resolve` / `reopen` / `delete` — manage comment threads
  - Supports `--status open|resolved|all`, `--context N`, and `--json` output
- **Nix flake** ([#24](https://github.com/aloth/olcli/issues/24)) — install via `nix profile install github:aloth/olcli`

## [0.3.1] - 2026-05-18

### Fixed
- **`olcli pdf` / `olcli output <type>` returned `Download failed: 404`** ([#22](https://github.com/aloth/olcli/issues/22)) — Overleaf's CDN now requires `?clsiserverid=<id>` on every build-output download. The compile response's `clsiServerId` is now appended to all output URLs.
- **`olcli upload figures/fig01.png` placed the file in project root** instead of inside `figures/`. The CLI now preserves the relative path, and the folder tree is loaded (and cached) on demand. Subfolders are auto-created if missing.
- **`olcli sync` upload pass** had the same subfolder bug — fixed by the same self-healing change.

### Added
- **Global `--verbose` flag** ([#21](https://github.com/aloth/olcli/issues/21)) — prints every HTTP request, status, content-type, and (on non-2xx) a snippet of the response body to stderr. Works before or after the command name.

### Internal
- New `OverleafClient.getOrLoadFolderTree(projectId)` / `invalidateFolderTree(projectId)` helpers with per-project caching.

## [0.3.0] - 2026-04-27

### ⚠ Behavior change
- `push` and `sync` now **filter local files through a built-in ignore list** before uploading to Overleaf. LaTeX build artifacts (`.aux`, `.bbl`, `.log`, `.out`, `.fls`, `.fdb_latexmk`, `.synctex.gz`, beamer/biber/glossaries/minted intermediates, etc.) and OS noise (`.DS_Store`, `Thumbs.db`, `*.swp`) are no longer uploaded.
  - **PDF special rule:** `X.pdf` is ignored only if a same-named `X.tex` (or `.ltx`) exists in the same folder.
  - To restore old behavior: `--no-default-ignore` or `--no-ignore`.

### Added
- `.olignore` file support — gitignore-style syntax for project-level ignore patterns. Negation (`!important.aux`) supported.
- `.olignore.local` file support — machine-specific patterns.
- `olcli ignored [dir]` — lists all ignore patterns in effect, grouped by source.
- `push --no-default-ignore` / `sync --no-default-ignore`
- `push --no-ignore` / `sync --no-ignore`
- `push --show-ignored` / `sync --show-ignored`

### Fixed
- [#19](https://github.com/aloth/olcli/issues/19) — `sync` no longer uploads LaTeX build artifacts that break Overleaf compile.

### Internal
- New module `src/ignore.ts` with `DEFAULT_IGNORE_PATTERNS`, `loadIgnore()`, `shouldIgnore()`, and `buildTexSiblingSet()`.
- New e2e test `test/e2e-ignore.sh` (31 assertions).

## [0.2.0] - 2026-04-27

### ⚠ Behavior change
- `sync` is now **destructive in both directions**: files deleted locally are propagated to the remote on the next sync.
  - On first run after upgrade, `sync` records a manifest of remote files in `.olcli.json`. From then on, any tracked file missing locally is deleted on Overleaf.
  - Use `sync --no-delete` to opt out per-run, or `sync --dry-run --verbose` to preview.

### Added
- `delete` / `rm` command — delete a file or folder by path
- `rename` / `mv` command — rename a file or folder by path
- `sync --no-delete` flag
- `.olcli.json` now stores a `manifest` field (used for deletion detection)

### Fixed
- [#7](https://github.com/aloth/olcli/issues/7) — `sync` no longer resurrects locally deleted files
- `getProjectInfo()` now falls back to the Socket.IO `joinProjectResponse` when Overleaf's HTML no longer ships the project tree in `<meta>` tags.
- `httpRequest()` now serializes `FormData` bodies properly.

### Internal
- New e2e test `test/e2e-issue7.sh` (22 assertions).

## [0.1.8] - 2026-04-17

### Fixed
- Replace `fetch` with a shared Node http/https client for Overleaf requests
- Fix ByteString/header failures caused by non-Latin1 response headers on additional request paths

## [0.1.7] - 2026-04-14

### Added
- Support for self-hosted Overleaf / ShareLaTeX instances
- Configurable `--base-url` and `--cookie-name`
- `olcli config set-url` / `olcli config get-url`
- `olcli config set-cookie-name` / `olcli config get-cookie-name`

### Improved
- Preserve folder structure when pushing nested files

### Fixed
- Generated `output.pdf` is no longer pushed back to Overleaf during `push` / `sync`

### Contributors
- [@admirkadriu](https://github.com/admirkadriu) — preserve folder structure when pushing files ([#3](https://github.com/aloth/olcli/pull/3))
- [@bicheTortue](https://github.com/bicheTortue) — README improvements ([#9](https://github.com/aloth/olcli/pull/9)), avoid re-uploading generated PDF ([#10](https://github.com/aloth/olcli/pull/10))
- [@Alice-space](https://github.com/Alice-space) — self-hosted Overleaf support ([#11](https://github.com/aloth/olcli/pull/11))

## [0.1.6] - 2026-03-18

### Fixed
- Fix ByteString error for projects with non-ASCII names ([#2](https://github.com/aloth/olcli/issues/2)) — binary downloads (`pull`, `pdf`, `output`) now use Node.js native `http`/`https` modules which don't have the Latin1 header restriction.

## [0.1.5] - 2026-02-19

### Fixed
- Root folder ID resolution now uses Overleaf's collaboration socket payload as authoritative source, fixing `push` failures (`folder_not_found`) ([#1](https://github.com/aloth/olcli/pull/1))
- `uploadFile()` now auto-retries once with a refreshed root folder ID when receiving `folder_not_found`

### Improved
- E2E tests are now portable across projects

### Contributors
- [@vicmcorrea](https://github.com/vicmcorrea) — first community contribution!

## [0.1.4] - 2026-02-06

### Changed
- Improved npm SEO with enhanced description and keywords
- Improved README for SEO and clarity

## [0.1.3] - 2026-02-05

### Fixed
- Folder resolution for imported Overleaf projects (`folder_not_found` errors)
- Trusted publishing workflow for npm

## [0.1.2] - 2026-02-03

### Added
- Demo GIF in README
- Dynamic version reading from package.json
