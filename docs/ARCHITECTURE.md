# Architecture

Orientation for anyone about to open `src/client.ts` and wonder why it looks
like that. For setup and pull request mechanics, see
[CONTRIBUTING.md](../CONTRIBUTING.md).

## The premise: there is no Overleaf API

Overleaf publishes no REST API for the free tier. olcli is not an API client —
it **authenticates as a logged-in browser session and calls the same endpoints
the web editor's own JavaScript calls.**

Almost every design decision follows from that one fact:

- Authentication is a session cookie, because that is what a browser holds.
- Reading project data means parsing Overleaf's HTML, because that is where a
  server-rendered page puts it.
- Write endpoints are whatever the web editor posts to.
- Nothing is versioned or documented, so **anything here can break when
  Overleaf ships a redesign.** The layered fallbacks scattered through
  `client.ts` are not defensive habit; each one is a redesign that already
  happened.

Requests carry a `User-Agent` of `olcli/<version>`. olcli does not pretend to
be Chrome — the session is a real one belonging to the user running it.

## Authentication

Two ways in, both ending at the same place:

| Entry point | What it does |
|---|---|
| `OverleafClient.fromSessionCookie()` | Takes a cookie the user copied from their browser |
| `OverleafClient.fromPasswordLogin()` | Submits the login form (self-hosted instances without reCAPTCHA) |

Both then need a second credential. Overleaf requires a **CSRF token** on every
state-changing request, which is what stops another site using your cookie
against it. The token is not secret — the web editor needs it in the page to
make its own requests — so olcli fetches a page with the cookie and reads the
token out of the HTML (`extractCsrfToken`). From then on every request carries
both:

```
Cookie: overleaf_session2=...
X-Csrf-Token: ...
```

`applySetCookieHeaders()` folds any `Set-Cookie` from each response back into
the in-memory jar, so a session that rotates mid-run keeps working — the same
bookkeeping a browser does.

Credential *storage* lives in `src/config.ts`, deliberately apart from the
client: env var, then `.olauth` in the current directory, then the global
config file. The client itself never reads any of them.

## Reading: HTML scraping, then Socket.IO

Project data is server-rendered into `<meta name="ol-*">` tags, so
`listProjects()` and `getProjectInfo()` parse the page with `cheerio`. Each has
several fallbacks tried in order, because the tag names and shapes have changed
more than once.

The file tree is the awkward one. It used to live in `ol-project`; it no longer
does. `getProjectFromSocket()` recovers it by **speaking Socket.IO 0.9 by
hand** — handshake for a session id, `xhr-polling` for packets, decode the
frames, answer the `2::` heartbeats, and pull the tree out of the
`joinProjectResponse` event.

This is the most fragile surface in the repository, and the least
self-evident. It is also unavoidable: that payload is where the tree is now.
Results are cached per project in `folderTreeCache` so a multi-file upload
does not repeat the whole dance for every file.

## Writing: upload replaces, it does not edit

| Operation | Request |
|---|---|
| Read all files | `GET /project/<id>/download/zip` |
| Write a file (upload) | `POST /project/<id>/upload?folder_id=<id>` (multipart, field `qqfile`) |
| Create empty text doc | `POST /project/<id>/doc` (JSON `{ parent_folder_id, name }`) |
| Edit text doc via OT | Socket.IO RPC `applyOtUpdate` `[docId, { doc, op, v, meta? }]` |
| Delete | `DELETE /project/<id>/{doc,file,folder}/<entityId>` |
| Rename an entity | `POST /project/<id>/<type>/<entityId>/rename` (JSON `{ name }`) |
| Move an entity | `POST /project/<id>/<type>/<entityId>/move` (JSON `{ folder_id }`) |
| Create a folder | `POST /project/<id>/folder` (JSON `{ parent_folder_id, name }`) |
| Rename the project | `POST /project/<id>/rename` |
| Compile | `POST /project/<id>/compile` |

**The most important thing to understand about writes:** typing in the Overleaf
editor sends character-level operations over the collaboration socket — an
operational transform stream that merges concurrent edits. `uploadFile()` does
not do that: it posts a whole file to the upload endpoint, exactly as if you
had dragged a same-named file into the web UI.

For non-upload text edits, `editDoc()` and `pushFileOt()` (exposed through
`olcli edit`, `olcli push --ot`, `olcli sync --ot`, `olcli upload --ot`, and the
MCP `edit_doc` / `push_file(mode: "ot")` tools) instead join the live document
over Socket.IO, compute minimal OT operations in `src/ot-edit.ts`, and submit
them via `applyOtUpdate`. Both `sharejs-text-ot` (using `{ p, i | d }` ops and
`meta.tc` for Tracked Changes) and `history-ot` (using `overleaf-editor-core`
`{ textOperation: [...] }` scan ops with per-op `tracking` and preserved
tracked-delete ranges) are supported natively. Missing text documents are
created via `POST /project/<id>/doc` before populating via OT. Binary files
(and any unknown future OT format) continue to use `uploadFile()` when fallback
is enabled.

So a `push` **overwrites**. It does not merge, and it cannot: there is no
three-way merge to perform, only a file replacing a file. That is why
`olcli diff` exists — previewing what a push will overwrite is the only
protection against a collaborator's edit being replaced — and why `diff`
fetches the remote fresh rather than comparing against the last pull.

Reading the whole project is one request, not one per file: `downloadProject()`
returns the entire project as a zip. `pull`, `sync` and `diff` all use it.

## Guarded MCP writes

`mcp.ts` passes `--guarded` to `createOlcliMcpServer` in `mcp-server.ts`. The presence of `OLCLI_MCP_GUARDED_PROJECTS` also selects [guarded mode](MCP.md#guarded-editing). Both modes register `read_doc`. The guarded branch then registers only `suggest_edit` and its own strict `edit_doc` and returns before standard tool registration. Adding a standard tool does not expose it in guarded mode. The project ID check applies to writes, not reads.

The server stores the latest successful read's document ID and version in memory under the exact project ID and path, not a range of lines. It calls `planDocEdit()` against live text, checks identity, version, unique match and preview limits, then asks for form confirmation. A newer read invalidates a pending preview. The server consumes the read before calling `editDoc()` with `guardedDocId`, `expectedVersion`, `verify: true` and the tool's tracking mode. It never creates a document or falls back to upload.

`client.ts` rechecks identity and version, refuses a known concurrent edit or multiple batches before sending, then rejoins for verification. For tracked edits it also compares the underlying text with all suggestions removed in memory. The server checks the result against the preview and expects exactly one version increment. This detects conflicts but cannot make the final check and write atomic or roll back an edit that already landed.

## The transport

Everything goes through one private method, `httpRequest()`, built on
`node:http`/`node:https` rather than `fetch`. That is not preference: `fetch`
validates response headers as Latin-1 and throws on a `Content-Disposition`
carrying a non-ASCII project name, which made downloads fail for anyone with an
accented title ([#2](https://github.com/aloth/olcli/issues/2)). It also handles
redirects, timeouts, and serialising `FormData` into a multipart body.

`--verbose` makes it log every request and response to stderr, which is the
first thing to reach for when Overleaf changes something.

## Module map

Which files need an Overleaf account to exercise, and which do not. This is the
main thing to know before adding a feature, because it decides where the logic
should go.

**Needs no Overleaf account, so unit-tested directly. Data in, data out;
`scan.ts` and `latexdiff.ts` also touch the local filesystem:**

| Module | Responsibility |
|---|---|
| `diff.ts` | Compare two file trees; render unified diffs |
| `latexdiff.ts` | Root document detection; build and run the `latexdiff` command |
| `ignore.ts` | The three ignore layers and the `.pdf`-next-to-`.tex` rule |
| `paths.ts` | Remote path normalization; zip-slip containment |
| `rename-plan.ts` | Plan bulk project renames before applying any |
| `move-plan.ts` | Plan `rename`/`mv` over the project tree: rename, move, folders to create, and every refusal, before any write |
| `ot-edit.ts` | Pure ShareJS and `history-ot` (`TextOperation`) diffing, wire-byte-bounded op chunking, conservative 3-way line merge, surgical search-and-replace planning, and text buffer detection |
| `prompt.ts` | Keystroke handling for the password prompt |
| `scan.ts` | Walk a local directory, applying ignore rules |
| `mcp-confirm.ts` | Write-confirmation policy, dialog text, and CLI fallback command for the MCP server |

**Talks to Overleaf:**

| Module | Responsibility |
|---|---|
| `client.ts` | Every request. The browser-session model lives here |
| `config.ts` | Credential resolution and storage |

**Entry points, all thin over the two above:**

| Module | Binary |
|---|---|
| `cli.ts` | `olcli` — argument parsing and terminal output |
| `mcp.ts` | `olcli-mcp` authentication, `--guarded` flag and stdio transport |
| `mcp-server.ts` | Standard and guarded tool registration, read state, write policy and confirmation |
| `remote-helper.ts` | `git-remote-overleaf` — `gitremote-helpers(7)` protocol |
| `index.ts` | The programmatic API re-exported from the package root |

New logic belongs in the pure column wherever it can go. That is why `scan.ts`
exists at all: `push` and `sync` each carried their own copy of the same walk
loop and had already drifted apart, and `diff` would have made a third. The
same reasoning produced `rename-plan.ts` and `diff.ts`.

`latexdiff.ts` is the one module that shells out to something olcli does not
ship. That is confined to a single `execFile` call with an argv array — never a
shell — and a missing binary is reported as a setup problem with a fix rather
than as a failure of the command.

`client.ts` request *construction* can also be tested without an account, by
pointing the client at a local HTTP server that captures the outgoing request —
see `test/client.test.ts`.

## When Overleaf breaks it

The usual failure is a redesign moving data somewhere else. Reliable order:

1. `olcli --verbose <command>` — see the actual request and response.
2. If a page parse returns nothing, fetch the page in a browser with devtools
   and look for the `ol-*` meta tag. Add a fallback; keep the existing ones,
   since self-hosted instances run older versions.
3. If the file tree is what broke, suspect `getProjectFromSocket()` first.
4. `olcli auth status` reports which credential source is in play, without printing
   any secret.
