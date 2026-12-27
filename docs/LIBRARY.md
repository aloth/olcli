# Library API

`@aloth/olcli` exposes `OverleafClient` and all public interfaces as a TypeScript library.

## Install

```bash
npm install @aloth/olcli
```

## Basic example

```ts
import { readFileSync } from 'node:fs';
import { OverleafClient } from '@aloth/olcli';

const client = await OverleafClient.fromSessionCookie(cookie);

const created = await client.createProject('My Paper');
const projects = await client.listProjects(); // { includeArchived, includeTrashed } to add those
const info = await client.getProjectInfo(projectId);
const zipBuf = await client.downloadProject(projectId);
const pdfBuf = await client.downloadPdf(projectId);

await client.uploadFile(projectId, null, 'main.tex', readFileSync('main.tex'));

const comments = await client.listComments(projectId, { status: 'open' });
const history = await client.listHistory(projectId, { limit: 20 });
const diag = await client.compileWithDiagnostics(projectId);
const slice = await client.readDocRange(projectId, 'main.tex', { startLine: 1, maxLines: 100 });
const hits = await client.searchProject(projectId, '\\cite{', { pathGlob: '*.tex' });
const outline = await client.getProjectOutline(projectId);
```

## Available exports

From 1.0 these exports are covered by semver, see [STABILITY.md](STABILITY.md); `suggestChanges` and `planSuggestions` are experimental and are not.

```ts
import {
  OverleafClient,
  // Types
  Project, ListProjectsOptions, ProjectInfo, ProjectTemplate, CreateProjectOptions, CreatedProject,
  ProjectHistoryUpdate, ProjectHistoryOperation, ListHistoryOptions,
  FolderEntry, DocEntry, FileEntry,
  CommentMessage, ProjectComment, CommentContext, CommentStatus,
  ListCommentsOptions, AddCommentOptions, Credentials, SessionCookiePair,
  // Tracked changes and suggestions
  TrackedChange, ListTrackedChangesOptions, ProjectReview, RejectConflictError,
  SuggestionEdit, SuggestionResult, SuggestionOutcome, SuggestionPlan, SuggestionPermissionError,
  // Real-time OT text editing (sharejs-text-ot and history-ot)
  DocState, ReadDocRangeOptions, DocRangeState, CompileDiagnosticsResult,
  DocEditInput, EditDocOptions, DocEditPlan, DocEditResult,
  PushFileOtOptions, PushFileOtResult,
  OtEditConflictError, OtPermissionError, OtUnsupportedFormatError,
  computeTextOps, chunkTextOps, planSearchReplace, merge3Way,
  buildHistoryOtOperations, applyHistoryOtTextOperation, extractHistoryOtVisibleContent,
  isEditableTextBuffer, normalizeLineEndings, renderDocEditDiff,
  // LaTeX diagnostics, line slicing, section outline, and project search
  parseLatexLog, sliceTextLines, parseLatexOutline, searchProjectFiles,
  LatexDiagnostic, LatexLogDiagnostics, SliceTextLinesOptions, TextSliceResult,
  ProjectTextFile, LatexOutlineEntry, ParseLatexOutlineOptions,
  ProjectSearchOptions, ProjectSearchMatch, ProjectSearchResult,
  // Config utilities
  getBaseUrl, setBaseUrl, getSessionCookie, setSessionCookie,
  getSessionCookieName, setSessionCookieName, getCsrf, setCsrf,
  getLastProject, setLastProject, clearConfig, getConfigPath, saveOlAuth,
  getTimeout, setTimeout, getPasswordCredentials, setPasswordCredentials,
  clearPasswordCredentials, type PasswordCredentials,
  // Ignore utilities
  DEFAULT_IGNORE_PATTERNS, loadIgnore, shouldIgnore, buildTexSiblingSet,
  IgnoreContext, LoadIgnoreOptions,
} from '@aloth/olcli';
```

## Live edits and guarded MCP

[Guarded MCP](MCP.md#guarded-editing) uses `client.planDocEdit()` to preview a replacement and `client.editDoc()` to apply it. Its `suggest_edit` tool sets `track: true` for a new edit. It does not call the experimental `suggestChanges()` method below, which works on edits already pushed.

For an existing document, `EditDocOptions.expectedVersion` checks the revision and `guardedDocId` checks that the path still refers to the same document. The latter also requires a single batch for a change. Set `verify: true` to read back the result. These checks do not make the write atomic. A verification error can occur after a successful write, so inspect the live document before trying again.

Direct library calls do not enforce the MCP project list, prior read, excerpt and preview limits or user confirmation. Applications calling the library must enforce their own write policy.

## Turning pushed edits into suggestions (experimental)

`client.suggestChanges(projectId, path, edits)` turns edits that are already on Overleaf as plain text, for example pushed through git, `olcli push` or a sync, into tracked changes that collaborators can accept or reject. Each edit is `{ before, deleted, inserted, after, hint? }`: the old and the new text with some unchanged text around it, and optionally the approximate offset of the edit; the nearest match wins. `client.planSuggestions(projectId, path, edits)` reports what would happen without writing.

```ts
const results = await client.suggestChanges(projectId, 'main.tex', [
  { before: 'The ', deleted: 'quick', inserted: 'slow', after: ' fox', hint: 120 },
]);
// ['done']
```

The CLI does the same with `olcli changes suggest <file> [project] --edits edits.json` (preview) and `--yes` (write), reading the edits in this shape from a file or stdin (`--edits -`).

This method is experimental, and so is the command:

- Only documents in the `sharejs-text-ot` format are supported; `history-ot` documents are refused with an error.
- Each edit is undone without tracking and redone with tracking. The text ends up the same, but collaborators who have the document open see the old text for a short moment, about 0.2 seconds.
- The account needs edit access to the project. Review-only access cannot send the untracked undo, so the call throws `SuggestionPermissionError` before writing anything.

One result per edit, in order:

| Result | Meaning |
|--------|---------|
| `done` | Now a tracked change, checked by reading the document again |
| `already-tracked` | The edit is already a tracked change, for example from an earlier call; nothing was sent |
| `not-pushed` | Overleaf still has the old text; nothing was sent |
| `not-found` | Neither the old nor the new text is there; nothing was sent |
| `unchanged` | `inserted` equals `deleted`; nothing was sent |
| `invalid` | `before`, `inserted` and `after` are all empty, so the edit cannot be found; nothing was sent |
| `not-tracked` | The edit was sent, but no tracked change showed up when the document was read again. The text is as before the call |
