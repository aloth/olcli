/**
 * Overleaf client
 *
 * Project management, file operations and LaTeX compilation against an
 * Overleaf instance.
 *
 * These are not Overleaf's public APIs - there are none for the free tier.
 * This client authenticates as a logged-in browser session and calls the same
 * endpoints the web editor's own JavaScript calls: a session cookie plus a
 * CSRF token scraped from the page, project data parsed out of `ol-*` meta
 * tags, and the file tree recovered over the collaboration socket. Nothing
 * here is versioned or documented by Overleaf, so the layered fallbacks below
 * are not defensive habit - each one is a redesign that already happened.
 *
 * Read docs/ARCHITECTURE.md before changing anything in this file.
 */

import * as cheerio from 'cheerio';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { routeRequest } from './proxy.js';
import {
  RejectConflictError,
  applyTextOps,
  buildUserDirectory,
  planRejection,
  renderRejectionDiff,
  describeAuthor,
  parseHistoryOtChanges,
  parseShareJsChanges,
  matchSuggestionEdit,
  trackedParts,
  generateIdSeed,
  type SuggestionEdit,
  type SuggestionOutcome,
  type DocTrackedChange,
  type ShareJsTextOp,
  type TrackedChangeAuthor,
  type TrackedChangeKind
} from './tracked-changes.js';
import { planEntityMove, type MovePlan } from './move-plan.js';
import { normalizeRemotePath } from './paths.js';
import {
  DEFAULT_MAX_OT_BATCH_BYTES,
  OtEditConflictError,
  OtPermissionError,
  OtUnsupportedFormatError,
  buildHistoryOtOperations,
  chunkTextOps,
  computeTextOps,
  extractHistoryOtVisibleContent,
  isEditableTextBuffer,
  merge3Way,
  normalizeLineEndings,
  planSearchReplace,
  renderDocEditDiff,
  type HistoryOtSnapshot,
  type HistoryOtTrackedRange,
  type SearchReplaceOptions,
  type TextLocation
} from './ot-edit.js';
import { matchProject } from './project-match.js';
import { CaptchaRequiredError, HttpStatusError, ProjectOwnerOnlyError, SessionExpiredError, httpError, isAuthStatus } from './errors.js';
import {
  parseLatexLog,
  parseLatexOutline,
  searchProjectFiles,
  sliceTextLines,
  type LatexDiagnostic,
  type LatexOutlineEntry,
  type ParseLatexOutlineOptions,
  type ProjectSearchOptions,
  type ProjectSearchResult,
  type ProjectTextFile,
  type SliceTextLinesOptions,
} from './latex-diagnostics.js';

// Read version from package.json
const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
const USER_AGENT = `olcli/${pkg.version}`;
/** How often a request answered with HTTP 429 is retried before the 429 is returned to the caller. */
const MAX_429_RETRIES = 5;
/** Longest wait olcli accepts from a Retry-After header, so a server cannot stall a command for an hour. */
export const MAX_RETRY_AFTER_MS = 60_000;

/**
 * How long to wait before retry number `attempt + 1` of a request answered with 429. A Retry-After value in
 * seconds wins when present, capped at 60 s; a missing, non-numeric or negative value falls back to exponential
 * backoff (1, 2, 4, 8, 16 s with +/-25% jitter).
 */
export function retryDelayMs(retryAfter: string | string[] | undefined, attempt: number, random: () => number = Math.random): number {
  const raw = Array.isArray(retryAfter) ? retryAfter[0] : retryAfter;
  const seconds = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  return 1000 * 2 ** attempt * (0.75 + random() * 0.5);
}

const DEFAULT_BASE_URL = 'https://www.overleaf.com';
const RESOURCE_PATH_FAILURE_HINT = ' (Perhaps the resource file you specified does not exist in the project?)';

/**
 * True when a redirect from `fromUrl` points at Overleaf's login page. A
 * request to /login itself is the password flow and is never treated as one.
 */
export function isLoginRedirect(fromUrl: string, location: string): boolean {
  const from = new URL(fromUrl);
  if (from.pathname === '/login') return false;
  const target = new URL(location, fromUrl);
  return target.pathname === '/login' || target.pathname.endsWith('/login');
}

export interface Project {
  id: string;
  name: string;
  lastUpdated: string;
  lastUpdatedBy?: string;
  owner?: { id?: string; email: string; firstName?: string; lastName?: string };
  archived?: boolean;
  trashed?: boolean;
}

export interface ListProjectsOptions {
  /** Include projects the account has archived. */
  includeArchived?: boolean;
  /** Include projects the account has moved to the trash. */
  includeTrashed?: boolean;
}

export interface ProjectInfo {
  _id: string;
  name: string;
  rootDoc_id?: string;
  rootFolder: FolderEntry[];
}

export type ProjectTemplate = 'blank' | 'example';

export interface CreateProjectOptions {
  template?: ProjectTemplate;
}

export interface CreatedProject {
  id: string;
  name: string;
  url: string;
  ownerId?: string;
}

/** A file or folder added, renamed or removed in a {@link ProjectHistoryUpdate}. */
export interface ProjectHistoryOperation {
  type: 'add' | 'rename' | 'remove';
  path: string;
  /** Where a rename moved the entity. */
  newPath?: string;
}

/** One entry of a project's history: edits made close together, grouped the way the History panel shows them. */
export interface ProjectHistoryUpdate {
  fromVersion?: number;
  toVersion?: number;
  /** When the first and the last edit of the entry were made (ISO 8601). */
  startedAt?: string;
  endedAt?: string;
  /** Who made the edits. `id` is null for an account Overleaf no longer knows. */
  users: TrackedChangeAuthor[];
  /** Documents whose text changed. */
  paths: string[];
  operations: ProjectHistoryOperation[];
  /** How the edits were made when not typed in the editor, such as `upload`. */
  origin?: string;
}

export interface ListHistoryOptions {
  /** Return at most this many entries (default: the whole history). */
  limit?: number;
}

/**
 * One entry of `GET /project/<id>/updates` in olcli's shape. Overleaf
 * publishes no schema for it, so every field is checked, and a missing one is
 * left out instead of failing the whole listing.
 */
function toHistoryUpdate(raw: object): ProjectHistoryUpdate {
  const update = raw as { fromV?: unknown; toV?: unknown; meta?: unknown; pathnames?: unknown; project_ops?: unknown };
  const meta = (update.meta && typeof update.meta === 'object' ? update.meta : {}) as {
    users?: unknown; start_ts?: unknown; end_ts?: unknown; origin?: { kind?: unknown } | null;
  };
  const time = (ms: unknown): string | undefined => {
    if (typeof ms !== 'number') return undefined;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  };
  const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

  const users = (Array.isArray(meta.users) ? meta.users : []).map((user): TrackedChangeAuthor => {
    if (!user || typeof user !== 'object') return { id: null };
    const { id, email, first_name, last_name } = user as Record<string, unknown>;
    const name = [first_name, last_name].filter(isText).join(' ').trim();
    return {
      id: isText(id) ? id : null,
      ...(name ? { name } : {}),
      ...(isText(email) ? { email } : {})
    };
  });

  const operations: ProjectHistoryOperation[] = [];
  for (const op of Array.isArray(update.project_ops) ? update.project_ops : []) {
    if (isText(op?.add?.pathname)) {
      operations.push({ type: 'add', path: op.add.pathname });
    } else if (isText(op?.rename?.pathname)) {
      operations.push({ type: 'rename', path: op.rename.pathname, ...(isText(op.rename.newPathname) ? { newPath: op.rename.newPathname } : {}) });
    } else if (isText(op?.remove?.pathname)) {
      operations.push({ type: 'remove', path: op.remove.pathname });
    }
  }

  const startedAt = time(meta.start_ts);
  const endedAt = time(meta.end_ts);
  const origin = meta.origin?.kind;
  return {
    ...(Number.isInteger(update.fromV) ? { fromVersion: update.fromV as number } : {}),
    ...(Number.isInteger(update.toV) ? { toVersion: update.toV as number } : {}),
    ...(startedAt ? { startedAt } : {}),
    ...(endedAt ? { endedAt } : {}),
    users,
    paths: (Array.isArray(update.pathnames) ? update.pathnames : []).filter(isText),
    operations,
    ...(isText(origin) ? { origin } : {})
  };
}

export interface FolderEntry {
  _id: string;
  name: string;
  folders: FolderEntry[];
  docs: DocEntry[];
  fileRefs: FileEntry[];
}

export interface DocEntry {
  _id: string;
  name: string;
}

export interface FileEntry {
  _id: string;
  name: string;
}

export interface CommentMessage {
  id: string;
  content: string;
  timestamp?: string | number;
  user_id?: string;
  user?: { email?: string; first_name?: string; last_name?: string; name?: string };
  edited_at?: string | number;
}

export interface ProjectComment {
  threadId: string;
  docId: string;
  path: string;
  position: number;
  line: number;
  column: number;
  selectedText: string;
  resolved: boolean;
  messages: CommentMessage[];
  context?: CommentContext;
}

export interface CommentContext {
  startLine: number;
  endLine: number;
  before: string[];
  line: string;
  after: string[];
}

export type CommentStatus = 'all' | 'open' | 'resolved';

export interface ListCommentsOptions {
  status?: CommentStatus;
  contextLines?: number;
  /** For `listReview`: characters of text around each tracked change, as in `ListTrackedChangesOptions`. */
  surroundingChars?: number;
  /** Sockets used to join docs in parallel (1-8). Defaults to OLCLI_CONCURRENCY, else 4. */
  concurrency?: number;
}

export const DEFAULT_COMMENT_CONCURRENCY = 4;
export const MAX_COMMENT_CONCURRENCY = 8;

/**
 * Resolve the socket pool size from an explicit value, then OLCLI_CONCURRENCY,
 * then the default. Throws on anything that is not an integer from 1 to 8.
 */
export function resolveCommentConcurrency(value?: number | string, env: NodeJS.ProcessEnv = process.env): number {
  const source = value ?? env.OLCLI_CONCURRENCY;
  if (source === undefined || source === '') return DEFAULT_COMMENT_CONCURRENCY;
  const parsed = typeof source === 'number' ? source : Number(String(source).trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_COMMENT_CONCURRENCY) {
    const origin = value ?? `OLCLI_CONCURRENCY=${env.OLCLI_CONCURRENCY}`;
    throw new Error(`Concurrency must be an integer from 1 to ${MAX_COMMENT_CONCURRENCY} (got ${origin})`);
  }
  return parsed;
}

/** A tracked change (suggested edit) with its project location. */
export interface TrackedChange {
  id: string;
  docId: string;
  path: string;
  kind: TrackedChangeKind;
  /** Offset into the visible text of the doc, tracked deletes excluded. */
  position: number;
  line: number;
  column: number;
  /** Inserted text for an insert, removed text for a delete. */
  text: string;
  author: TrackedChangeAuthor;
  timestamp?: string;
  context?: CommentContext;
  /**
   * Up to `surroundingChars` characters of the visible text right before and
   * right after the change (after the inserted text for an insert). Only set
   * when asked for; enough to find the change again in a copy of the doc that
   * was edited since, where `position` no longer fits.
   */
  before?: string;
  after?: string;
}

export interface ListTrackedChangesOptions {
  contextLines?: number;
  /** Characters of text to return around each change as `before`/`after` (0, the default, returns none). */
  surroundingChars?: number;
  /** Sockets used to join docs in parallel (1-8). Defaults to OLCLI_CONCURRENCY, else 4. */
  concurrency?: number;
}

/** Comments and tracked changes from a single pass over the project's docs. */
export interface ProjectReview {
  comments: ProjectComment[];
  changes: TrackedChange[];
}

export interface RejectionDocPlan {
  docId: string;
  path: string;
  /** Doc version the plan was computed at. */
  version: number;
  changes: TrackedChange[];
  /** ShareJS ops in the order they are sent, highest position first. */
  ops: ShareJsTextOp[];
  /** Unified diff of the doc before and after the rejection. */
  diff: string;
}

export interface RejectionPlan {
  changes: TrackedChange[];
  docs: RejectionDocPlan[];
}

export interface AcceptanceDocPlan {
  docId: string;
  path: string;
  changes: TrackedChange[];
  /**
   * Unified diff from the original text (every tracked change in the doc
   * undone) to the text with only the selected suggestions applied. Other
   * tracked changes in the doc stay pending, so they appear as undone on
   * both sides. Null when the changes overlap in a way that cannot be undone
   * for the preview; `diffError` then says why.
   */
  diff: string | null;
  diffError?: string;
  /** Tracked changes in this doc that are not selected and stay pending. */
  pendingOthers: number;
}

/** What accepting a set of tracked changes would make final. Read-only. */
export interface AcceptancePlan {
  changes: TrackedChange[];
  docs: AcceptanceDocPlan[];
}

export { RejectConflictError };

export type { SuggestionEdit };

/**
 * What `suggestChanges` did with one edit.
 * - `done`: now a tracked change, checked by reading the doc again.
 * - `not-pushed`: Overleaf still has the old text; nothing was sent.
 * - `not-found`: neither text is there; nothing was sent.
 * - `already-tracked`: the edit is already a tracked change, for example from an earlier call; nothing was sent.
 * - `unchanged`: `inserted` equals `deleted`, so there is no edit; nothing was sent.
 * - `invalid`: `before`, `inserted` and `after` are all empty, so the edit cannot be found; nothing was sent.
 * - `not-tracked`: the edit was sent, but reading the doc again shows no tracked change for it. The text is as before the call.
 */
export type SuggestionResult = 'done' | 'not-pushed' | 'not-found' | 'already-tracked' | 'unchanged' | 'invalid' | 'not-tracked';

export type { SuggestionOutcome };

/** What `planSuggestions` found for each edit, before anything is written. */
export interface SuggestionPlan {
  docId: string;
  path: string;
  version: number;
  /** The account's access level in the project, when Overleaf sent it. */
  permissionsLevel?: string;
  edits: Array<{ edit: SuggestionEdit; outcome: SuggestionOutcome; line?: number; column?: number }>;
}

/** Thrown when the account may review but not edit: turning an edit into a suggestion first writes untracked. */
/**
 * The `errorReason` Overleaf answers a login post with when its reCAPTCHA
 * check fails (HTTP 400, JSON). Sent before the credentials are checked, so
 * it also means nothing is known about the password.
 */
export const CAPTCHA_ERROR_REASON = 'cannot_verify_user_not_robot';

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** True when a login response body says the reCAPTCHA check failed. */
export function isCaptchaRejection(body: string): boolean {
  return parseJsonObject(body)?.errorReason === CAPTCHA_ERROR_REASON;
}

/**
 * True when a login response body is JSON that gives a reason of its own
 * (`errorReason` or `message`), such as a wrong password. Such an answer is
 * not second-guessed with the login page markers.
 */
function hasLoginMessage(body: string): boolean {
  const parsed = parseJsonObject(body);
  return Boolean(parsed && (parsed.errorReason || parsed.message));
}

/**
 * True when an Overleaf login page has reCAPTCHA switched on for login:
 * `recaptchaDisabled.login === false` in the `ol-ExposedSettings` meta data,
 * or, on releases without that setting, the reCAPTCHA script or widget on the
 * page. Self-hosted instances without reCAPTCHA have neither.
 */
export function loginPageRequiresCaptcha(html: string): boolean {
  const $ = cheerio.load(html);
  const settingsText = $('meta[name="ol-ExposedSettings"]').attr('content');
  if (settingsText) {
    const settings = parseJsonObject(settingsText);
    const disabled = settings?.recaptchaDisabled as { login?: unknown } | undefined;
    if (disabled && typeof disabled === 'object' && typeof disabled.login === 'boolean') {
      return !disabled.login && Boolean(settings?.recaptchaSiteKey || settings?.recaptchaSiteKeyV3 || settings?.recaptchaEnterpriseSiteKey);
    }
  }
  const scriptSources = $('script[src]').toArray().map(el => $(el).attr('src') ?? '');
  return scriptSources.some(src => /\/recaptcha\/(api|enterprise)\.js/.test(src)) || $('.g-recaptcha').length > 0;
}

export class SuggestionPermissionError extends Error {
  constructor(path: string, detail?: string) {
    super(`${path}: this account needs edit access to the project to turn edits into suggestions; review-only access cannot do it, because the edit is first undone without tracking. Nothing was changed${detail ? ` (${detail})` : ''}`);
    this.name = 'SuggestionPermissionError';
  }
}

export { OtEditConflictError, OtPermissionError, OtUnsupportedFormatError };

/** Live document snapshot joined over Overleaf's real-time collaboration socket. */
export interface DocState {
  docId: string;
  path: string;
  content: string;
  version: number;
  type: 'sharejs-text-ot' | 'history-ot';
  permissionsLevel?: string;
}

export interface ReadDocRangeOptions extends SliceTextLinesOptions {
  /** Optional pre-fetched project info (avoids extra lookup when already loaded). */
  projectInfo?: ProjectInfo;
}

export interface DocRangeState extends DocState {
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
}

export interface CompileDiagnosticsResult {
  status: 'success' | 'failure' | 'error';
  pdfUrl?: string;
  outputFiles: { path: string; type: string; url: string }[];
  errors: LatexDiagnostic[];
  warnings: LatexDiagnostic[];
  logUrl?: string;
  /** Set when compilation failed and a specific root document was requested. */
  failureHint?: string;
}

/** Input describing either a full-content replacement or a surgical find-and-replace. */
export type DocEditInput =
  | { content: string }
  | ({ oldText: string; newText: string } & SearchReplaceOptions);

export interface EditDocOptions {
  /** Submit the edit as Tracked Changes (`meta.tc`) in Overleaf's Review panel. */
  track?: boolean;
  /** Create missing parent folders and a new empty doc via `POST /project/<id>/doc` when the path does not exist yet (only for full-content edits). */
  createIfMissing?: boolean;
  /** Refuse to write if the remote doc version changed since previewing. */
  expectedVersion?: number;
  /** Guard a confirmed single-batch edit against document replacement and concurrent changes. */
  guardedDocId?: string;
  /**
   * Last-synced base text for 3-way merging full-content edits against
   * concurrent remote collaborator edits. Non-overlapping edits merge cleanly;
   * overlapping or adjacent edits throw `OtEditConflictError` without writing.
   */
  baseContent?: string;
  /**
   * When true, refuse to overwrite an existing differing remote document if
   * `baseContent` was not provided (used by `push --ot` / `sync --ot` without
   * `--force` so missing `.olcli-base/` snapshots cannot silently clobber
   * coauthors). New documents and unchanged documents are still allowed.
   */
  requireBaseForExisting?: boolean;
  /** Re-join the document after writing to confirm the final text/version committed on Overleaf. */
  verify?: boolean;
  /** Maximum JSON byte size per `applyOtUpdate` batch. */
  maxBatchBytes?: number;
  /** Optional pre-fetched project info (avoids repeated lookups during batch pushes). */
  projectInfo?: ProjectInfo;
  /** Optional pre-fetched folder tree (used when creating missing docs). */
  folderTree?: Record<string, string>;
}

/** Result of planning an OT edit without writing to Overleaf. */
export interface DocEditPlan {
  docId: string | null;
  path: string;
  willCreate: boolean;
  version: number | null;
  type: 'sharejs-text-ot' | 'history-ot';
  permissionsLevel?: string;
  changed: boolean;
  ops: ShareJsTextOp[];
  batchCount: number;
  before: string;
  after: string;
  diff: string;
  /** True when `baseContent` 3-way merge preserved concurrent remote edits. */
  mergedRemoteChanges?: boolean;
  matchCount?: number;
  replacedCount?: number;
  locations?: TextLocation[];
}

/** Result of applying an OT edit over Socket.IO `applyOtUpdate`. */
export interface DocEditResult {
  docId: string;
  path: string;
  docType: 'sharejs-text-ot' | 'history-ot';
  versionBefore: number;
  versionAfter: number;
  created: boolean;
  changed: boolean;
  opCount: number;
  batchCount: number;
  tracked: boolean;
  mode: 'ot';
  /** True when `baseContent` 3-way merge or server-side OT preserved concurrent remote edits. */
  mergedRemoteChanges?: boolean;
  /** True when a collaborator's OT update was observed in flight while applying this edit. */
  concurrentRemoteEdit?: boolean;
  /** Resulting visible content after applying the edit (useful for writing merged remote changes back locally). */
  finalContent?: string;
  matchCount?: number;
  replacedCount?: number;
}

export interface PushFileOtOptions {
  /** Submit text edits as Tracked Changes (`meta.tc` on `sharejs-text-ot`, or per-op `tracking` on `history-ot`). */
  track?: boolean;
  /** Fall back to HTTP `/upload` for binary files, stored non-doc files, or unknown future OT formats. Defaults to `true`. */
  fallbackToUpload?: boolean;
  /** Last-synced base text for 3-way merge protection against concurrent remote edits. */
  baseContent?: string;
  /** Refuse to overwrite an existing differing remote doc when `baseContent` is absent. */
  requireBaseForExisting?: boolean;
  /** Refuse to write if the remote doc version changed since previewing. */
  expectedVersion?: number;
  /** Optional pre-fetched project info (shared across a directory push). */
  projectInfo?: ProjectInfo;
  /** Optional pre-fetched folder tree (shared across a directory push). */
  folderTree?: Record<string, string>;
  /** Optional root folder ID hint when falling back to upload. */
  rootFolderId?: string | null;
  /** Maximum JSON byte size per `applyOtUpdate` batch. */
  maxBatchBytes?: number;
}

export type PushFileOtResult =
  | DocEditResult
  | {
      mode: 'upload';
      path: string;
      reason: 'binary' | 'stored-file' | 'unsupported-ot';
      success: boolean;
      entityId?: string;
      entityType?: string;
    };

export interface AddCommentOptions {
  filePath: string;
  content: string;
  selectedText?: string;
  position?: number;
  line?: number;
  column?: number;
  length?: number;
  occurrence?: number;
}

export interface Credentials {
  cookies: Record<string, string>;
  csrf: string;
  baseUrl?: string;
}

interface ProjectDoc {
  id: string;
  path: string;
}

interface JoinedDocument {
  docId: string;
  lines: string[];
  content: string;
  version: number;
  ranges: any;
  type: 'sharejs-text-ot' | 'history-ot';
}

interface ProjectSocketSession {
  sid: string;
  projectId: string;
  pollUrl: () => string;
  /** From joinProjectResponse: `owner`, `readAndWrite`, `review` or `readOnly`, when Overleaf sent it. */
  permissionsLevel?: string;
  /** Concurrent collaborator `otUpdateApplied` broadcasts observed during `joinDoc`, keyed by docId. */
  concurrentOpsByDoc?: Map<string, Array<{ v: number | null; afterAck: boolean }>>;
}

export interface SessionCookiePair {
  name: string;
  value: string;
}

export class OverleafClient {
  private cookies: Record<string, string>;
  private csrf: string;
  private baseUrl: string;
  private verbose: boolean = false;
  /** Email of the signed-in account, when the bootstrap page named it. */
  accountEmail?: string;
  /** User id of the signed-in account, when the bootstrap page named it (`ol-user_id`). */
  accountUserId?: string;
  private timeoutMs: number = 10000;
  // Cache per-project folder trees so repeated uploads in sync/upload calls
  // don't re-fetch the tree via Socket.IO on every file.
  private folderTreeCache: Map<string, Record<string, string>> = new Map();

  constructor(credentials: Credentials) {
    this.cookies = credentials.cookies;
    this.csrf = credentials.csrf;
    this.baseUrl = credentials.baseUrl || DEFAULT_BASE_URL;
  }

  /** Enable or disable verbose request/response logging to stderr. */
  setVerbose(v: boolean): void {
    this.verbose = v;
  }

  /** Set the global HTTP request timeout in milliseconds. */
  setGlobalTimeout(ms: number): void {
    this.timeoutMs = ms;
  }

  getCookie(name: string): string | undefined {
    return this.cookies[name];
  }

  getSessionCookiePair(preferredCookieName: string = 'overleaf_session2'): SessionCookiePair | undefined {
    const preferredNames = [
      preferredCookieName,
      'overleaf_session2',
      'overleaf.sid',
      'sharelatex.sid'
    ];
    const seen = new Set<string>();
    for (const name of preferredNames) {
      if (seen.has(name)) continue;
      seen.add(name);
      const value = this.cookies[name];
      if (value) return { name, value };
    }

    const fallback = Object.entries(this.cookies).find(([name]) => (
      name.toLowerCase().includes('session') || name.toLowerCase().endsWith('.sid')
    ));
    if (fallback) return { name: fallback[0], value: fallback[1] };

    const first = Object.entries(this.cookies)[0];
    return first ? { name: first[0], value: first[1] } : undefined;
  }

  /**
   * Resolve (and cache) the folder tree for a project. Falls back to a
   * minimal tree containing only the root folder when the Socket.IO probe
   * fails (e.g. self-hosted Overleaf without that endpoint).
   */
  async getOrLoadFolderTree(projectId: string): Promise<Record<string, string>> {
    const cached = this.folderTreeCache.get(projectId);
    if (cached) return cached;
    let tree = await this.getFolderTreeFromSocket(projectId);
    if (!tree) {
      const rootId = await this.getRootFolderId(projectId);
      tree = { '': rootId };
    }
    this.folderTreeCache.set(projectId, tree);
    return tree;
  }

  /** Drop the cached folder tree for a project (e.g. after rename/delete). */
  invalidateFolderTree(projectId: string): void {
    this.folderTreeCache.delete(projectId);
  }

  private projectUrl(): string {
    return `${this.baseUrl}/project`;
  }

  private downloadUrl(projectId: string): string {
    return `${this.baseUrl}/project/${projectId}/download/zip`;
  }

  private uploadUrl(projectId: string): string {
    return `${this.baseUrl}/project/${projectId}/upload`;
  }

  private folderUrl(projectId: string): string {
    return `${this.baseUrl}/project/${projectId}/folder`;
  }

  private docUrl(projectId: string): string {
    return `${this.baseUrl}/project/${projectId}/doc`;
  }

  private deleteUrl(projectId: string, entityType: string, entityId: string): string {
    return `${this.baseUrl}/project/${projectId}/${entityType}/${entityId}`;
  }

  private compileUrl(projectId: string): string {
    return `${this.baseUrl}/project/${projectId}/compile?enable_pdf_caching=true`;
  }

  /**
   * Build the request body for the compile endpoint.
   * Support an optional resourcePath to compile a specific file.
   */
  private buildCompileRequestBody(resourcePath?: string): string {
    return JSON.stringify({
      rootDoc_id: null,
      draft: false,
      check: 'silent',
      incrementalCompilesEnabled: true,
      ...(resourcePath ? { rootResourcePath: resourcePath } : {})
    });
  }

  /**
   * Create client from session cookie string
   */
  static async fromSessionCookie(
    sessionCookie: string,
    baseUrl: string = DEFAULT_BASE_URL,
    cookieName: string = 'overleaf_session2'
  ): Promise<OverleafClient> {
    const cookies: Record<string, string> = {
      [cookieName]: sessionCookie
    };

    // Fetch CSRF token from project page
    const initialHeaders: Record<string, string> = {
      'Cookie': Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      'User-Agent': USER_AGENT
    };
    const bootstrapClient = new OverleafClient({ cookies, csrf: 'bootstrap', baseUrl });
    const response = await bootstrapClient.httpRequest(`${baseUrl}/project`, {
      headers: initialHeaders,
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to fetch projects page', response.status);
    }

    bootstrapClient.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const html = response.body as string;
    const $ = cheerio.load(html);

    if (OverleafClient.isLoginPage($)) {
      throw new SessionExpiredError('Overleaf answered with its login page');
    }

    const csrf = OverleafClient.extractCsrfToken($);

    if (!csrf) {
      throw new SessionExpiredError('No CSRF token on the project page');
    }

    // Update cookies if the bootstrap request added anything
    const updatedCookies = bootstrapClient.cookies;
    const client = new OverleafClient({ cookies: updatedCookies, csrf, baseUrl });
    client.accountEmail = OverleafClient.extractAccountEmail($);
    client.accountUserId = OverleafClient.extractAccountUserId($);
    return client;
  }

  /**
   * Create client by submitting Overleaf's email/password login form.
   */
  static async fromPasswordLogin(
    email: string,
    password: string,
    baseUrl: string = DEFAULT_BASE_URL
  ): Promise<OverleafClient> {
    const bootstrapClient = new OverleafClient({ cookies: {}, csrf: 'bootstrap', baseUrl });

    const loginPage = await bootstrapClient.httpRequest(`${baseUrl}/login`, {
      headers: { 'User-Agent': USER_AGENT },
      expect: 'text'
    });
    if (!loginPage.ok) {
      throw new HttpStatusError('Failed to fetch login page', loginPage.status);
    }
    bootstrapClient.applySetCookieHeaders(loginPage.headers['set-cookie'] as string[] | undefined);

    const loginHtml = loginPage.body as string;
    const $login = cheerio.load(loginHtml);
    const csrf = OverleafClient.extractCsrfToken($login);
    if (!csrf) {
      throw new Error('Could not find CSRF token on login page.');
    }

    const form = new URLSearchParams();
    form.set('_csrf', csrf);
    form.set('email', email);
    form.set('password', password);
    const body = form.toString();

    const loginResponse = await bootstrapClient.httpRequest(`${baseUrl}/login`, {
      method: 'POST',
      headers: {
        'Cookie': bootstrapClient.getCookieHeader(),
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': String(Buffer.byteLength(body))
      },
      body,
      expect: 'text',
      maxRedirects: 0
    });
    bootstrapClient.applySetCookieHeaders(loginResponse.headers['set-cookie'] as string[] | undefined);

    if (![302, 303].includes(loginResponse.status)) {
      const responseText = typeof loginResponse.body === 'string' ? loginResponse.body : '';
      if (isCaptchaRejection(responseText)) {
        throw new CaptchaRequiredError(new URL(baseUrl).host, loginResponse.status);
      }
      const loginFailure = responseText ? OverleafClient.isLoginPage(cheerio.load(responseText)) : false;
      if (loginFailure) {
        throw new Error('Password login failed. Email or password may be incorrect.');
      }
      // An answer that does not say why: if the login page asked for a
      // captcha, that is the most likely reason.
      if (!hasLoginMessage(responseText) && loginPageRequiresCaptcha(loginHtml)) {
        throw new CaptchaRequiredError(new URL(baseUrl).host, loginResponse.status);
      }
      throw new HttpStatusError('Password login failed', loginResponse.status);
    }

    const projectUrl = new URL((loginResponse.headers.location as string | undefined) || '/project', baseUrl).toString();
    const projectPage = await bootstrapClient.httpRequest(projectUrl, {
      headers: {
        'Cookie': bootstrapClient.getCookieHeader(),
        'User-Agent': USER_AGENT
      },
      expect: 'text'
    });
    if (!projectPage.ok) {
      throw httpError('Failed to fetch projects page after login', projectPage.status);
    }
    bootstrapClient.applySetCookieHeaders(projectPage.headers['set-cookie'] as string[] | undefined);

    const projectHtml = projectPage.body as string;
    const $project = cheerio.load(projectHtml);
    if (OverleafClient.isLoginPage($project)) {
      throw new Error('Password login failed. Still on login page after submitting credentials.');
    }

    const projectCsrf = OverleafClient.extractCsrfToken($project);
    if (!projectCsrf) {
      throw new Error('Could not find CSRF token after password login.');
    }

    const client = new OverleafClient({ cookies: bootstrapClient.cookies, csrf: projectCsrf, baseUrl });
    client.accountEmail = OverleafClient.extractAccountEmail($project) ?? email;
    client.accountUserId = OverleafClient.extractAccountUserId($project);
    return client;
  }

  /**
   * Pull the CSRF token out of a rendered Overleaf page.
   *
   * Overleaf requires this on every state-changing request, which is what
   * stops another site from using your session cookie against it. It is not a
   * secret - the web editor needs it in the page to make its own requests - so
   * reading it back out of the HTML is the intended way for a session to
   * obtain one. See docs/ARCHITECTURE.md.
   *
   * The three lookups are not belt-and-braces. Each is where the token lived
   * at some point: the `ol-csrfToken` meta tag is current, the hidden form
   * input is what older releases shipped, and the inline-script scrape catches
   * self-hosted instances older still. Removing the later ones breaks
   * self-hosted users without breaking anything on overleaf.com, so the
   * failure would not show up here.
   */
  private static extractCsrfToken($: cheerio.CheerioAPI): string | undefined {
    let csrf = $('meta[name="ol-csrfToken"]').attr('content');
    if (!csrf) {
      csrf = $('input[name="_csrf"]').attr('value');
    }
    if (!csrf) {
      const scripts = $('script').toArray();
      for (const script of scripts) {
        const content = $(script).html() || '';
        const match = content.match(/csrfToken["']?\s*[:=]\s*["']([^"']+)["']/);
        if (match) {
          csrf = match[1];
          break;
        }
      }
    }
    return csrf;
  }

  /**
   * The signed-in account's email from a rendered Overleaf page, when the
   * page carries one. `ol-usersEmail` is on the project dashboard; `ol-user`
   * (JSON) is on the editor and on older releases. Display only.
   */
  private static extractAccountEmail($: cheerio.CheerioAPI): string | undefined {
    const direct = $('meta[name="ol-usersEmail"]').attr('content');
    if (direct) return direct;
    const user = $('meta[name="ol-user"]').attr('content');
    if (user) {
      try {
        const parsed = JSON.parse(user);
        if (typeof parsed?.email === 'string' && parsed.email) return parsed.email;
      } catch {
        // Not JSON on this release; no email to show.
      }
    }
    return undefined;
  }

  /**
   * The signed-in account's user id from a rendered Overleaf page
   * (`ol-user_id`, falling back to the `_id` or `id` in `ol-user`). Compared
   * with `Project.owner.id` to tell owned projects from shared ones.
   */
  static extractAccountUserId($: cheerio.CheerioAPI): string | undefined {
    const direct = $('meta[name="ol-user_id"]').attr('content');
    if (direct) return direct;
    const user = $('meta[name="ol-user"]').attr('content');
    if (user) {
      try {
        const parsed = JSON.parse(user);
        const id = parsed?._id ?? parsed?.id;
        if (typeof id === 'string' && id) return id;
      } catch {
        // Not JSON on this release.
      }
    }
    return undefined;
  }

  /**
   * Who owns a project from the project list, when that is known and is not
   * the signed-in account. Undefined means "owned by you" or "cannot tell";
   * only a definite mismatch should stop a request.
   */
  foreignOwner(project: Pick<Project, 'owner'>): string | undefined {
    const ownerId = project.owner?.id;
    if (!ownerId || !this.accountUserId || ownerId === this.accountUserId) return undefined;
    return project.owner?.email || ownerId;
  }

  private static isLoginPage($: cheerio.CheerioAPI): boolean {
    return $('form[name="loginForm"]').length > 0 || $('input[name="password"]').length > 0;
  }

  private getCookieHeader(): string {
    return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  }

  private getHeaders(includeContentType = false): Record<string, string> {
    const headers: Record<string, string> = {
      'Cookie': this.getCookieHeader(),
      'User-Agent': USER_AGENT,
      'X-Csrf-Token': this.csrf
    };
    if (includeContentType) {
      headers['Content-Type'] = 'application/json';
    }
    return headers;
  }

  private normalizeHeaders(headers?: Record<string, string>): Record<string, string> {
    const normalized: Record<string, string> = {};
    if (!headers) return normalized;
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value === 'string') {
        normalized[key] = value;
      }
    }
    return normalized;
  }

  private applySetCookieHeaders(setCookie: string[] | undefined): void {
    if (!setCookie) return;
    for (const setCookieHeader of setCookie) {
      const match = setCookieHeader.match(/^([^=]+)=([^;]+)/);
      if (match) {
        this.cookies[match[1]] = match[2];
      }
    }
  }

  private logVerbose(...args: any[]): void {
    if (this.verbose) {
      console.error('[olcli]', ...args);
    }
  }

  private async httpRequest(url: string, options: {
    method?: string;
    headers?: Record<string, string>;
    body?: string | Buffer | FormData;
    timeoutMs?: number;
    maxRedirects?: number;
    expect?: 'text' | 'json' | 'buffer';
    /** Wait and retry when Overleaf answers 429 (default). Off where a 429 has its own handling. */
    retryOn429?: boolean;
  } = {}): Promise<{ status: number; ok: boolean; headers: Record<string, string | string[]>; body: string | Buffer | any }> {
    const method = options.method || 'GET';
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const maxRedirects = options.maxRedirects ?? 5;
    const expect = options.expect ?? 'text';

    // Normalize FormData bodies into a multipart Buffer + headers using Node's
    // built-in Web Fetch primitives. Keeps every code path on httpRequest
    // (no fetch() reintroduction) while properly serializing multipart uploads.
    let bodyBuffer: string | Buffer | undefined;
    const extraHeaders: Record<string, string> = {};
    if (options.body instanceof FormData) {
      const req = new Request('http://x/', { method: 'POST', body: options.body });
      const arrayBuf = await req.arrayBuffer();
      bodyBuffer = Buffer.from(arrayBuf);
      const ct = req.headers.get('content-type');
      if (ct) extraHeaders['Content-Type'] = ct;
      extraHeaders['Content-Length'] = String(bodyBuffer.length);
    } else if (options.body !== undefined) {
      bodyBuffer = options.body as string | Buffer;
    }

    const doRequest = (reqUrl: string, redirectsLeft: number): Promise<{ status: number; ok: boolean; headers: Record<string, string | string[]>; body: string | Buffer | any }> => {
      return new Promise((resolve, reject) => {
        const headers = this.normalizeHeaders({ ...extraHeaders, ...options.headers });
        // HTTPS_PROXY / HTTP_PROXY / NO_PROXY: every request, the socket
        // polling included, goes through here. See src/proxy.ts.
        const route = routeRequest(reqUrl, headers);
        if (route.proxy) this.logVerbose(`${method} ${reqUrl} via proxy ${route.proxy.host}`);

        const req = route.transport.request(route.url, { ...route.options, method }, (res) => {
          const status = res.statusCode || 0;
          const resHeaders = res.headers as Record<string, string | string[]>;

          // Overleaf answers an expired session on any page with a redirect to
          // /login. Following it would hand an HTML login form to a caller
          // that expected JSON or a zip, and the user would see a parse error.
          if (status >= 300 && status < 400 && res.headers.location
            && isLoginRedirect(reqUrl, res.headers.location)) {
            this.logVerbose(`${method} ${reqUrl} -> ${status} redirect to login page`);
            res.resume();
            reject(new SessionExpiredError(`HTTP ${status} redirect to the login page from ${new URL(reqUrl).pathname}`, status));
            return;
          }

          if (status >= 300 && status < 400 && res.headers.location && redirectsLeft > 0) {
            this.logVerbose(`${method} ${reqUrl} -> ${status} redirect -> ${res.headers.location}`);
            const redirectUrl = new URL(res.headers.location, reqUrl).toString();
            res.resume();
            doRequest(redirectUrl, redirectsLeft - 1).then(resolve, reject);
            return;
          }

          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const buffer = Buffer.concat(chunks);
            const ok = status >= 200 && status < 300;
            let body: any = buffer;
            if (expect === 'text') {
              body = buffer.toString('utf-8');
            } else if (expect === 'json') {
              const rawText = buffer.toString('utf-8');
              try {
                body = JSON.parse(rawText);
              } catch {
                if (!ok) {
                  // Non-2xx responses from Overleaf or self-hosted ShareLaTeX/CollabTex
                  // (for example HTTP 400 "file already exists" on POST /folder) often
                  // arrive as plain text or HTML. Pass the text body through so callers
                  // can inspect the status code and report the server's message.
                  body = rawText;
                } else {
                  this.logVerbose(`${method} ${reqUrl} -> ${status} (invalid JSON, ${buffer.length} bytes)`);
                  return reject(new Error(`Failed to parse JSON response from ${reqUrl}`));
                }
              }
            }
            if (this.verbose) {
              const ct = (resHeaders['content-type'] || '') as string;
              let snippet = '';
              if (!ok) {
                const text = expect === 'buffer' ? '' : (typeof body === 'string' ? body : JSON.stringify(body));
                snippet = text ? ` body=${text.slice(0, 200).replace(/\s+/g, ' ')}` : '';
              }
              this.logVerbose(`${method} ${reqUrl} -> ${status} (${buffer.length}B ${ct})${snippet}`);
            }
            resolve({ status, ok, headers: resHeaders, body });
          });
          res.on('error', reject);
        });

        req.on('error', reject);

        if (timeoutMs) {
          req.setTimeout(timeoutMs, () => {
            req.destroy(new Error(`Request timeout after ${timeoutMs}ms`));
          });
        }

        if (bodyBuffer !== undefined) {
          req.write(bodyBuffer);
        }

        req.end();
      });
    };

    // Overleaf answers bursts with 429 before doing anything, so a retry is safe for every method. It sends no
    // Retry-After in practice and its limit lasts about 25 s, so wait 1, 2, 4, 8 and 16 s (about 30 s in all), with
    // +/-25% jitter so parallel callers do not retry in step. A Retry-After header wins when present, capped at 60 s.
    for (let attempt = 0; ; attempt++) {
      const res = await doRequest(url, maxRedirects);
      if (res.status !== 429 || options.retryOn429 === false || attempt >= MAX_429_RETRIES) return res;
      const waitMs = retryDelayMs(res.headers['retry-after'], attempt);
      this.logVerbose(`${method} ${url} -> 429, retrying in ${Math.round(waitMs)}ms (${attempt + 1}/${MAX_429_RETRIES})`);
      await new Promise(resolve => setTimeout(resolve, waitMs));
    }
  }

  /**
   * Get the account's projects. Archived and trashed projects are left out
   * unless `includeArchived` or `includeTrashed` asks for them; each project
   * carries `archived` and `trashed` so callers can tell them apart.
   */
  async listProjects(options: ListProjectsOptions = {}): Promise<Project[]> {
    const response = await this.httpRequest(this.projectUrl(), {
      headers: this.getHeaders(),
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to fetch projects', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const html = response.body as string;
    const $ = cheerio.load(html);

    // There is no projects API; the list is server-rendered into a meta tag,
    // so this parses Overleaf's own HTML. The three methods below are three
    // successive shapes that tag has had - newest first, oldest last. A
    // self-hosted instance can be running any of them, which is why the older
    // ones stay. See docs/ARCHITECTURE.md.
    let projectsData: any[] = [];

    // Method 1: ol-prefetchedProjectsBlob (newest Overleaf)
    const prefetchedBlob = $('meta[name="ol-prefetchedProjectsBlob"]').attr('content');
    if (prefetchedBlob) {
      try {
        const data = JSON.parse(prefetchedBlob);
        projectsData = data.projects || data;
      } catch {
        // Try next method
      }
    }

    // Method 2: Meta tag with projects content (PR #73)
    if (projectsData.length === 0) {
      const metas = $('meta[content]').toArray();
      for (const meta of metas) {
        const content = $(meta).attr('content') || '';
        if (content.includes('"projects"')) {
          try {
            const data = JSON.parse(content);
            if (data.projects) {
              projectsData = data.projects;
              break;
            }
          } catch {
            // Continue
          }
        }
      }
    }

    // Method 3: ol-projects meta tag (legacy)
    if (projectsData.length === 0) {
      const projectsMeta = $('meta[name="ol-projects"]').attr('content');
      if (projectsMeta) {
        try {
          projectsData = JSON.parse(projectsMeta);
        } catch {
          // Continue
        }
      }
    }

    return projectsData
      .filter((p: any) =>
        (options.includeArchived || !p.archived) && (options.includeTrashed || !p.trashed))
      .map((p: any) => ({
        id: p.id || p._id,
        name: p.name,
        lastUpdated: p.lastUpdated,
        lastUpdatedBy: p.lastUpdatedBy,
        owner: p.owner,
        archived: p.archived,
        trashed: p.trashed
      }));
  }

  /**
   * Get project by name
   */
  async getProject(name: string): Promise<Project | undefined> {
    const projects = await this.listProjects();
    return projects.find(p => p.name === name);
  }

  /**
   * Find a project by ID or by what a user typed for its name: exact name,
   * then case-insensitive, then a unique prefix. Throws ProjectNotFoundError
   * (with "Did you mean" suggestions) or AmbiguousProjectError.
   * `getProject` keeps its exact-match contract for library callers.
   */
  async findProject(query: string): Promise<Project> {
    const projects = await this.listProjects();
    const byId = projects.find(p => p.id === query);
    if (byId) return byId;
    return matchProject(projects, query);
  }

  /**
   * Get project by ID
   */
  async getProjectById(id: string): Promise<Project | undefined> {
    const projects = await this.listProjects();
    return projects.find(p => p.id === id);
  }

  /**
   * Create a blank or example project.
   */
  async createProject(name: string, options: CreateProjectOptions = {}): Promise<CreatedProject> {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('Project name must not be empty');
    }

    const template = options.template ?? 'blank';
    if (template !== 'blank' && template !== 'example') {
      throw new Error(`Unsupported project template: ${template}`);
    }

    const response = await this.httpRequest(`${this.baseUrl}/project/new`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({
        projectName: trimmed,
        ...(template === 'example' ? { template } : {})
      }),
      expect: 'json'
    });

    if (!response.ok) {
      throw httpError('Failed to create project', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const projectId = response.body?.project_id;
    if (typeof projectId !== 'string' || !projectId) {
      throw new Error('Failed to create project: response did not include a project ID');
    }

    return {
      id: projectId,
      name: trimmed,
      url: `${this.baseUrl}/project/${projectId}`,
      ...(typeof response.body?.owner_ref === 'string' ? { ownerId: response.body.owner_ref } : {})
    };
  }

  /**
   * Get detailed project info including file tree
   */
  async getProjectInfo(projectId: string): Promise<ProjectInfo> {
    const response = await this.httpRequest(`${this.projectUrl()}/${projectId}`, {
      headers: this.getHeaders(),
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to fetch project info', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const html = response.body as string;
    const $ = cheerio.load(html);

    // Look for project data in meta tags
    let projectInfo: ProjectInfo | undefined;

    // Try ol-project meta tag
    const projectMeta = $('meta[name="ol-project"]').attr('content');
    if (projectMeta) {
      try {
        projectInfo = JSON.parse(projectMeta);
      } catch {
        // Continue
      }
    }

    // Try to find in other meta tags
    if (!projectInfo) {
      const metas = $('meta[content]').toArray();
      for (const meta of metas) {
        const content = $(meta).attr('content') || '';
        if (content.includes('rootFolder')) {
          try {
            projectInfo = JSON.parse(content);
            break;
          } catch {
            // Continue
          }
        }
      }
    }

    // Fallback: Overleaf no longer ships the project tree in meta tags.
    // Use the Socket.IO joinProjectResponse payload (same source used for
    // root folder discovery) to retrieve the full project info.
    if (!projectInfo) {
      const socketProject = await this.getProjectFromSocket(projectId);
      if (socketProject) {
        projectInfo = socketProject as ProjectInfo;
      }
    }

    if (!projectInfo) {
      throw new Error('Could not parse project info');
    }

    return projectInfo;
  }

  /**
   * Fetch the full project object via the collaboration socket.
   * Returns the `project` field of the joinProjectResponse, which contains
   * the rootFolder tree and other metadata that used to live in ol-project.
   *
   * This is a hand-written Socket.IO 0.9 client: handshake for a session id,
   * `xhr-polling` for packets, decode the frames, answer the `2::` heartbeats,
   * disconnect with `0::`. No library - the protocol is old enough that
   * depending on one to speak it would cost more than the forty lines below.
   *
   * It is the most fragile surface in the repository and the least obvious,
   * because it reimplements an undocumented internal protocol rather than
   * calling an endpoint. It exists because the file tree left the meta tags
   * and this payload is where it went; there is no HTTP route that returns it.
   * When the tree is what broke, suspect this method first.
   */
  private async getProjectFromSocket(projectId: string): Promise<any | null> {
    let sid: string | null = null;
    try {
      const handshakeUrl = `${this.baseUrl}/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
      const handshakeResponse = await this.httpRequest(handshakeUrl, {
        headers: { 'Cookie': this.getCookieHeader(), 'User-Agent': USER_AGENT },
        expect: 'text',
        timeoutMs: 5000
      });
      if (!handshakeResponse.ok) return null;
      this.applySetCookieHeaders(handshakeResponse.headers['set-cookie'] as string[] | undefined);
      const handshakeBody = (handshakeResponse.body as string).trim();
      sid = handshakeBody.split(':')[0];
      if (!sid) return null;

      const buildPollUrl = () =>
        `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;

      let sentLegacyJoin = false;
      const sendLegacyJoin = async () => {
        if (sentLegacyJoin) return;
        sentLegacyJoin = true;
        const joinPacket = this.buildLegacyJoinProjectPacket(projectId, 1);
        const joinResponse = await this.httpRequest(buildPollUrl(), {
          method: 'POST',
          headers: {
            'Cookie': this.getCookieHeader(),
            'User-Agent': USER_AGENT,
            'Content-Type': 'text/plain;charset=UTF-8'
          },
          body: joinPacket,
          expect: 'text',
          timeoutMs: 5000
        });
        this.applySetCookieHeaders(joinResponse.headers['set-cookie'] as string[] | undefined);
      };

      for (let attempt = 0; attempt < 6; attempt++) {
        const pollResponse = await this.httpRequest(buildPollUrl(), {
          headers: { 'Cookie': this.getCookieHeader(), 'User-Agent': USER_AGENT },
          expect: 'text',
          timeoutMs: 5000
        });
        if (!pollResponse.ok) return null;
        this.applySetCookieHeaders(pollResponse.headers['set-cookie'] as string[] | undefined);
        const packets = this.decodeSocketIoPayload(pollResponse.body as string);
        for (const packet of packets) {
          const joined = this.extractJoinProjectPayload(packet, 1);
          if (joined?.project) return joined.project;
          if (packet.startsWith('2::')) {
            const heartbeatResponse = await this.httpRequest(buildPollUrl(), {
              method: 'POST',
              headers: {
                'Cookie': this.getCookieHeader(),
                'User-Agent': USER_AGENT,
                'Content-Type': 'text/plain;charset=UTF-8'
              },
              body: '2::',
              expect: 'text',
              timeoutMs: 5000
            });
            this.applySetCookieHeaders(heartbeatResponse.headers['set-cookie'] as string[] | undefined);
          }
        }
        // Self-hosted legacy ShareLaTeX / CollabTex servers do not auto-emit
        // joinProjectResponse on connect and wait for an explicit joinProject
        // event carrying project_id.
        if (!sentLegacyJoin && attempt === 1) {
          await sendLegacyJoin();
        }
      }
    } catch {
      // fall through
    } finally {
      if (sid) {
        try {
          const disconnectUrl = `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
          const disconnectResponse = await this.httpRequest(disconnectUrl, {
            method: 'POST',
            headers: {
              'Cookie': this.getCookieHeader(),
              'User-Agent': USER_AGENT,
              'Content-Type': 'text/plain;charset=UTF-8'
            },
            body: '0::',
            expect: 'text',
            timeoutMs: 5000
          });
          this.applySetCookieHeaders(disconnectResponse.headers['set-cookie'] as string[] | undefined);
        } catch { /* ignore */ }
      }
    }
    return null;
  }

  /**
   * Download a URL as a Buffer using Node.js http/https modules.
   *
   * This avoids fetch's strict header validation which rejects non-Latin1
   * characters in response headers (e.g. Content-Disposition with Unicode
   * project names). See: https://github.com/aloth/olcli/issues/2
   */
  private async downloadBuffer(url: string, timeoutMs?: number): Promise<Buffer> {
    const response = await this.httpRequest(url, {
      headers: this.getHeaders(),
      expect: 'buffer',
      timeoutMs
    });

    if (!response.ok) {
      throw httpError('Download failed', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    return response.body as Buffer;
  }

  /**
   * Download project as zip
   *
   * Uses downloadBuffer to avoid ByteString errors from non-Latin1
   * Content-Disposition headers. See: https://github.com/aloth/olcli/issues/2
   */
  async downloadProject(projectId: string, timeoutMs?: number): Promise<Buffer> {
    return this.downloadBuffer(this.downloadUrl(projectId), timeoutMs);
  }

  /**
   * Compile project and get PDF
   */
  async compileProject(projectId: string, resourcePath?: string): Promise<{ pdfUrl: string; logs: string[] }> {
    const response = await this.httpRequest(this.compileUrl(projectId), {
      method: 'POST',
      headers: this.getHeaders(true),
      body: this.buildCompileRequestBody(resourcePath),
      expect: 'json'
    });

    if (!response.ok) {
      throw httpError('Failed to compile project', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const data = response.body as any;

    if (data.status !== 'success') {
      throw new Error(`Compilation failed: ${data.status}${resourcePath ? RESOURCE_PATH_FAILURE_HINT : ''}`);
    }

    // Match by path 'output.pdf' — Overleaf's CLSI always names the main
    // compile output 'output.pdf'. Matching only on type === 'pdf' can pick up
    // figure PDFs or *-eps-converted-to.pdf intermediates. See #26.
    const pdfFile = data.outputFiles?.find((f: any) => f.path === 'output.pdf')
      || data.outputFiles?.find((f: any) => f.type === 'pdf');
    if (!pdfFile) {
      throw new Error('No PDF output found');
    }

    // Overleaf's CDN requires ?clsiserverid=<id> for build-output downloads.
    // Without it the build URL 404s. See: https://github.com/aloth/olcli/issues/22
    const qs = data.clsiServerId ? `?clsiserverid=${encodeURIComponent(data.clsiServerId)}` : '';
    return {
      pdfUrl: `${this.baseUrl}${pdfFile.url}${qs}`,
      logs: data.compileGroup ? [`Compile group: ${data.compileGroup}`] : []
    };
  }

  /**
   * Download compiled PDF
   */
  async downloadPdf(projectId: string, timeoutMs?: number, resourcePath?: string): Promise<Buffer> {
    const { pdfUrl } = await this.compileProject(projectId, resourcePath);
    return this.downloadBuffer(pdfUrl, timeoutMs);
  }

  /**
   * Create a folder in a project
   */
  async createFolder(projectId: string, parentFolderId: string, name: string): Promise<string> {
    const response = await this.httpRequest(this.folderUrl(projectId), {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({
        parent_folder_id: parentFolderId,
        name
      }),
      expect: 'json'
    });

    if (response.status === 400) {
      // Overleaf / ShareLaTeX / CollabTex answer HTTP 400 with either JSON or
      // plain text (e.g. "file already exists") when the folder already exists.
      const detail = typeof response.body === 'string'
        ? response.body.trim()
        : typeof response.body?.message === 'string'
          ? response.body.message.trim()
          : typeof response.body?.error === 'string'
            ? response.body.error.trim()
            : '';
      if (!detail || /already exists/i.test(detail)) {
        throw new Error('Folder already exists');
      }
      throw httpError(`Failed to create folder (${detail.slice(0, 200)})`, response.status);
    }

    if (!response.ok) {
      const detail = typeof response.body === 'string' ? response.body.trim().slice(0, 200) : '';
      throw httpError(detail ? `Failed to create folder (${detail})` : 'Failed to create folder', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const data = response.body as any;
    return data._id;
  }

  /**
   * Create a new empty editable document via `POST /project/<id>/doc`
   * (same endpoint as clicking "New File" in the Overleaf web UI, not `/upload`).
   */
  async createDoc(projectId: string, parentFolderId: string, name: string): Promise<string> {
    const response = await this.httpRequest(this.docUrl(projectId), {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({
        parent_folder_id: parentFolderId,
        name
      }),
      expect: 'json'
    });

    if (response.status === 400) {
      throw new Error('Document already exists');
    }

    if (!response.ok) {
      throw httpError('Failed to create document', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const data = response.body as { _id?: unknown };
    if (typeof data?._id !== 'string' || !data._id) {
      throw new Error('Failed to create document: missing document id in response');
    }
    return data._id;
  }

  /**
   * Compute root folder ID from project ID
   * MongoDB ObjectIDs are 24 hex chars. The root folder ID is typically projectId - 1
   */
  computeRootFolderId(projectId: string): string {
    // Parse the last 8 chars as a hex number (the counter portion)
    const prefix = projectId.slice(0, 16);
    const suffix = projectId.slice(16);
    const counter = parseInt(suffix, 16);
    const newCounter = (counter - 1).toString(16).padStart(8, '0');
    return prefix + newCounter;
  }

  /**
   * Decode Socket.IO 0.9 payloads. Frames may be a single packet or \ufffd-length framed packets.
   */
  private decodeSocketIoPayload(payload: string): string[] {
    if (!payload) return [];
    if (!payload.startsWith('\ufffd')) return [payload];

    const packets: string[] = [];
    let i = 0;

    while (i < payload.length) {
      if (payload[i] !== '\ufffd') break;
      i += 1;

      let len = '';
      while (i < payload.length && payload[i] !== '\ufffd') {
        len += payload[i];
        i += 1;
      }

      if (i >= payload.length || payload[i] !== '\ufffd') break;
      i += 1;

      const packetLen = Number.parseInt(len, 10);
      if (!Number.isFinite(packetLen) || packetLen < 0) break;

      packets.push(payload.slice(i, i + packetLen));
      i += packetLen;
    }

    return packets;
  }

  private encodeSocketIoEvent(id: number, name: string, args: any[]): string {
    // Escape non-ASCII characters as \uXXXX so Socket.IO 0.9 xhr-polling POST
    // payloads are pure 7-bit ASCII: Socket.IO 0.9 concatenates incoming TCP
    // chunks as strings without multi-byte buffering, which otherwise splits
    // 3-byte UTF-8 characters (e.g. CJK) across packet boundaries into U+FFFD.
    const json = JSON.stringify({ name, args }).replace(/[\u0080-\uffff]/g, ch =>
      `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`
    );
    return `5:${id}+::${json}`;
  }

  private parseSocketIoAck(packet: string, id: number): any[] | null {
    const match = packet.match(/^6:::(\d+)(.*)$/);
    if (!match || Number.parseInt(match[1], 10) !== id) {
      return null;
    }

    let payload = match[2] || '';
    if (payload.startsWith('+')) {
      payload = payload.slice(1);
    }
    if (!payload) return [];

    const args = JSON.parse(payload);
    return Array.isArray(args) ? args : [args];
  }

  private decodeOverleafUtf8(text: string): string {
    return Buffer.from(text, 'binary').toString('utf-8');
  }

  private generateCommentThreadId(): string {
    const timestamp = Math.floor(Date.now() / 1000).toString(16).padStart(8, '0');
    const machine = Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0');
    const pid = Math.floor(Math.random() * 0x7fff).toString(16).padStart(4, '0');
    return `${timestamp}${machine}${pid}000001`;
  }

  private positionToLineColumn(content: string, position: number): { line: number; column: number } {
    const prefix = content.slice(0, position);
    const lines = prefix.split('\n');
    return {
      line: lines.length,
      column: lines[lines.length - 1].length + 1
    };
  }

  private buildCommentContext(content: string, line: number, contextLines = 0): CommentContext | undefined {
    if (contextLines <= 0) return undefined;

    const lines = content.split('\n');
    const lineIndex = line - 1;
    const beforeStart = Math.max(0, lineIndex - contextLines);
    const afterEnd = Math.min(lines.length, lineIndex + contextLines + 1);

    return {
      startLine: beforeStart + 1,
      endLine: afterEnd,
      before: lines.slice(beforeStart, lineIndex),
      line: lines[lineIndex] || '',
      after: lines.slice(lineIndex + 1, afterEnd)
    };
  }

  private collectProjectDocs(projectInfo: ProjectInfo): ProjectDoc[] {
    const docs: ProjectDoc[] = [];

    function walk(folder: FolderEntry, folderPath: string): void {
      for (const doc of folder.docs || []) {
        docs.push({
          id: doc._id,
          path: folderPath ? `${folderPath}/${doc.name}` : doc.name
        });
      }
      for (const child of folder.folders || []) {
        const childPath = folderPath ? `${folderPath}/${child.name}` : child.name;
        walk(child, childPath);
      }
    }

    for (const folder of projectInfo.rootFolder || []) {
      walk(folder, '');
    }

    return docs;
  }

  /** `retryOn429: false` for sockets the caller can do without: a rate-limited one then fails at once. */
  private async openProjectSocket(projectId: string, { retryOn429 = true } = {}): Promise<ProjectSocketSession> {
    const handshakeUrl = `${this.baseUrl}/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
    const handshakeResponse = await this.httpRequest(handshakeUrl, {
      headers: { 'Cookie': this.getCookieHeader(), 'User-Agent': USER_AGENT },
      expect: 'text',
      timeoutMs: 5000,
      retryOn429
    });

    if (!handshakeResponse.ok) {
      throw httpError('Failed to open project socket', handshakeResponse.status);
    }

    this.applySetCookieHeaders(handshakeResponse.headers['set-cookie'] as string[] | undefined);
    const sid = (handshakeResponse.body as string).trim().split(':')[0];
    if (!sid) {
      throw new Error('Failed to open project socket: missing session id');
    }

    const session: ProjectSocketSession = {
      sid,
      projectId,
      pollUrl: () => `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`
    };

    let sentLegacyJoin = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      const packets = await this.pollProjectSocket(session);
      for (const packet of packets) {
        const joined = this.extractJoinProjectPayload(packet, 1);
        if (joined) {
          if (joined.permissionsLevel) session.permissionsLevel = joined.permissionsLevel;
          return session;
        }
      }
      if (!sentLegacyJoin && attempt === 1) {
        sentLegacyJoin = true;
        await this.postProjectSocketPacket(session, this.buildLegacyJoinProjectPacket(projectId, 1));
      }
    }

    throw new Error('Project socket did not return joinProjectResponse');
  }

  private async pollProjectSocket(session: ProjectSocketSession): Promise<string[]> {
    const response = await this.httpRequest(session.pollUrl(), {
      headers: { 'Cookie': this.getCookieHeader(), 'User-Agent': USER_AGENT },
      expect: 'text',
      timeoutMs: 7000
    });

    if (!response.ok) {
      throw httpError('Socket poll failed', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    const packets = this.decodeSocketIoPayload(response.body as string);

    for (const packet of packets) {
      if (packet.startsWith('2::')) {
        const heartbeatResponse = await this.httpRequest(session.pollUrl(), {
          method: 'POST',
          headers: {
            'Cookie': this.getCookieHeader(),
            'User-Agent': USER_AGENT,
            'Content-Type': 'text/plain;charset=UTF-8'
          },
          body: '2::',
          expect: 'text',
          timeoutMs: 5000
        });
        this.applySetCookieHeaders(heartbeatResponse.headers['set-cookie'] as string[] | undefined);
      }
    }

    return packets;
  }

  private async postProjectSocketPacket(session: ProjectSocketSession, packet: string): Promise<void> {
    const body = Buffer.from(packet, 'utf-8');
    const response = await this.httpRequest(session.pollUrl(), {
      method: 'POST',
      headers: {
        'Cookie': this.getCookieHeader(),
        'User-Agent': USER_AGENT,
        'Content-Type': 'text/plain;charset=UTF-8',
        'Content-Length': String(body.length)
      },
      body,
      expect: 'text',
      timeoutMs: 5000
    });

    if (!response.ok) {
      throw httpError('Socket post failed', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  private parseSocketIoEvent(packet: string): { name?: unknown; args?: unknown[] } | null {
    if (!packet.startsWith('5:::')) return null;
    try {
      return JSON.parse(packet.slice(4)) as { name?: unknown; args?: unknown[] };
    } catch {
      return null;
    }
  }

  private assertSocketPacketHealthy(packet: string, context: string): void {
    if (packet.startsWith('7:::') || packet === '0::') {
      throw new Error(`${context} failed: Overleaf closed the Socket.IO session (${packet})`);
    }
    const payload = this.parseSocketIoEvent(packet);
    if (!payload) return;
    if (payload.name === 'otUpdateError') {
      const detail = payload.args?.[0];
      const message = typeof detail === 'string' ? detail : JSON.stringify(detail ?? 'unknown OT error');
      throw new Error(`${context} rejected by Overleaf (otUpdateError): ${message}`);
    }
    if (payload.name === 'connectionRejected' || payload.name === 'forceReconnect') {
      const detail = payload.args?.[0];
      const suffix = detail ? `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
      throw new Error(`${context} failed: Overleaf terminated the collaboration socket (${String(payload.name)}${suffix})`);
    }
  }

  private async socketRpc(session: ProjectSocketSession, name: string, args: any[]): Promise<any[]> {
    const id = Math.floor(Math.random() * 0x7fffffff);
    await this.postProjectSocketPacket(session, this.encodeSocketIoEvent(id, name, args));

    const deadline = Date.now() + 20_000;
    for (let attempt = 0; attempt < 30 && Date.now() < deadline; attempt++) {
      const packets = await this.pollProjectSocket(session);
      let ackResult: unknown[] | null = null;
      for (const packet of packets) {
        this.assertSocketPacketHealthy(packet, name);
        const payload = this.parseSocketIoEvent(packet);
        if (payload?.name === 'otUpdateApplied') {
          const arg = payload.args?.[0] as { doc?: unknown; v?: unknown; op?: unknown } | undefined;
          if (arg && arg.op !== undefined && typeof arg.doc === 'string') {
            if (!session.concurrentOpsByDoc) session.concurrentOpsByDoc = new Map();
            const list = session.concurrentOpsByDoc.get(arg.doc) ?? [];
            list.push({ v: typeof arg.v === 'number' ? arg.v : null, afterAck: ackResult !== null });
            session.concurrentOpsByDoc.set(arg.doc, list);
          }
        }
        if (ackResult === null) {
          const ackArgs = this.parseSocketIoAck(packet, id);
          if (ackArgs) ackResult = ackArgs;
        }
      }
      if (ackResult !== null) {
        const [error, ...result] = ackResult;
        if (error) {
          const message = typeof error === 'string'
            ? error
            : ((error as { message?: string }).message || JSON.stringify(error));
          throw new Error(`${name} failed: ${message}`);
        }
        return result;
      }
    }

    throw new Error(`${name} did not return an acknowledgement`);
  }

  /**
   * Send a single `applyOtUpdate` and wait for BOTH the Socket.IO RPC ack
   * (`6:::<id>`) and Overleaf's `otUpdateApplied` commit confirmation from
   * `document-updater`. Catches delayed `otUpdateError` rejections and detects
   * concurrent collaborator ops broadcast on the same doc.
   */
  private async sendOtUpdate(
    session: ProjectSocketSession,
    docId: string,
    update: Record<string, unknown>
  ): Promise<{ appliedVersion: number; sawConcurrentOp: boolean }> {
    // Keep unit-test stubs that replace `client.socketRpc` working seamlessly.
    if (this.socketRpc !== OverleafClient.prototype.socketRpc) {
      await this.socketRpc(session, 'applyOtUpdate', [docId, update]);
      return { appliedVersion: Number(update.v ?? 0), sawConcurrentOp: false };
    }

    const id = Math.floor(Math.random() * 0x7fffffff);
    await this.postProjectSocketPacket(session, this.encodeSocketIoEvent(id, 'applyOtUpdate', [docId, update]));

    let gotAck = false;
    let appliedVersion: number | undefined;
    let sawConcurrentOp = false;

    const deadline = Date.now() + 20_000;
    for (let attempt = 0; attempt < 60 && Date.now() < deadline; attempt++) {
      const packets = await this.pollProjectSocket(session);
      for (const packet of packets) {
        this.assertSocketPacketHealthy(packet, 'applyOtUpdate');
        const payload = this.parseSocketIoEvent(packet);
        if (payload?.name === 'otUpdateApplied') {
          const arg = payload.args?.[0] as { doc?: unknown; v?: unknown; op?: unknown } | undefined;
          if (arg && (arg.doc === docId || arg.doc === undefined)) {
            if (arg.op !== undefined) {
              sawConcurrentOp = true;
            } else if (typeof arg.v === 'number') {
              appliedVersion = arg.v;
            }
          }
        }
        const ackArgs = this.parseSocketIoAck(packet, id);
        if (ackArgs) {
          const [error] = ackArgs;
          if (error) {
            const message = typeof error === 'string' ? error : (error as { message?: string }).message || JSON.stringify(error);
            throw new Error(`applyOtUpdate failed: ${message}`);
          }
          gotAck = true;
        }
      }

      if (gotAck && appliedVersion !== undefined) {
        return { appliedVersion, sawConcurrentOp };
      }
    }

    if (!gotAck) {
      throw new Error('applyOtUpdate did not return an acknowledgement');
    }
    throw new Error('applyOtUpdate was queued, but Overleaf did not confirm otUpdateApplied before timeout');
  }

  private async closeProjectSocket(session: ProjectSocketSession): Promise<void> {
    try {
      await this.postProjectSocketPacket(session, '0::');
    } catch {
      // Best-effort socket cleanup only.
    }
  }

  private normalizeJoinedDocument(docId: string, args: any[]): JoinedDocument {
    const [lines, version, _updates, ranges, type = 'sharejs-text-ot'] = args;

    if (type === 'history-ot') {
      const content = typeof lines?.content === 'string' ? lines.content : '';
      return {
        docId,
        lines: content.split('\n'),
        content,
        version,
        ranges: lines,
        type
      };
    }

    const decodedLines = Array.isArray(lines)
      ? lines.map((line: string) => this.decodeOverleafUtf8(line))
      : [];
    const decodedRanges = ranges || {};
    for (const comment of decodedRanges.comments || []) {
      if (comment?.op?.c) {
        comment.op.c = this.decodeOverleafUtf8(comment.op.c);
      }
    }
    for (const change of decodedRanges.changes || []) {
      if (typeof change?.op?.i === 'string') change.op.i = this.decodeOverleafUtf8(change.op.i);
      if (typeof change?.op?.d === 'string') change.op.d = this.decodeOverleafUtf8(change.op.d);
    }

    return {
      docId,
      lines: decodedLines,
      content: decodedLines.join('\n'),
      version,
      ranges: decodedRanges,
      type
    };
  }

  private async joinDocument(session: ProjectSocketSession, docId: string): Promise<JoinedDocument> {
    session.concurrentOpsByDoc?.delete(docId);
    const args = await this.socketRpc(session, 'joinDoc', [
      docId,
      {
        encodeRanges: true,
        supportsHistoryOT: true
      }
    ]);

    return this.normalizeJoinedDocument(docId, args);
  }

  private hasConcurrentOpAfterJoin(session: ProjectSocketSession, docId: string, joined: JoinedDocument): boolean {
    const events = session.concurrentOpsByDoc?.get(docId);
    if (!events || events.length === 0) return false;
    if (joined.type === 'history-ot') {
      return events.some(e => e.afterAck);
    }
    return events.some(e => e.afterAck || e.v === null || e.v >= joined.version);
  }

  /**
   * Build a legacy Socket.IO 0.9 `joinProject` event packet with an ack ID for
   * self-hosted ShareLaTeX / CollabTex instances that do not auto-emit
   * `joinProjectResponse` on connect.
   */
  private buildLegacyJoinProjectPacket(projectId: string, ackId: number): string {
    return `5:${ackId}+::${JSON.stringify({ name: 'joinProject', args: [{ project_id: projectId }] })}`;
  }

  /**
   * Extract `{ project, permissionsLevel }` from either a modern Overleaf
   * `5:::{"name":"joinProjectResponse",...}` event or a legacy ShareLaTeX /
   * CollabTex Socket.IO 0.9 `6:::<ackId>+[null, project, permissionsLevel]` ack.
   */
  private extractJoinProjectPayload(
    packet: string,
    legacyAckId?: number
  ): { project?: Record<string, unknown>; permissionsLevel?: string } | null {
    if (packet.startsWith('5:::')) {
      try {
        const payload = JSON.parse(packet.slice(4));
        if (payload?.name !== 'joinProjectResponse') return null;
        const first = payload?.args?.[0];
        return {
          project: first?.project,
          permissionsLevel: typeof first?.permissionsLevel === 'string' ? first.permissionsLevel : undefined
        };
      } catch {
        return null;
      }
    }

    if (legacyAckId !== undefined) {
      const ackPrefix = `6:::${legacyAckId}+`;
      if (packet.startsWith(ackPrefix)) {
        try {
          const args = JSON.parse(packet.slice(ackPrefix.length));
          if (!Array.isArray(args)) return null;
          // Legacy joinProject callback signature: [err, project, permissionsLevel, protocolVersion]
          const [err, project, permissionsLevel] = args;
          if (err) return null;
          if (project && typeof project === 'object') {
            return {
              project,
              permissionsLevel: typeof permissionsLevel === 'string' ? permissionsLevel : undefined
            };
          }
          // Some variants pass { project, permissionsLevel } as the sole argument.
          if (err === undefined && args[0] && typeof args[0] === 'object' && args[0].project) {
            return {
              project: args[0].project,
              permissionsLevel: typeof args[0].permissionsLevel === 'string' ? args[0].permissionsLevel : undefined
            };
          }
        } catch {
          return null;
        }
      }
    }

    return null;
  }

  /**
   * Extract root folder ID from a Socket.IO joinProjectResponse or legacy joinProject ack packet.
   */
  private extractRootFolderIdFromSocketPacket(packet: string, legacyAckId?: number): string | null {
    const joined = this.extractJoinProjectPayload(packet, legacyAckId);
    const rootFolders = (joined?.project as { rootFolder?: Array<{ _id?: unknown }> } | undefined)?.rootFolder;
    const rootFolderId = rootFolders?.[0]?._id;
    return typeof rootFolderId === 'string' ? rootFolderId : null;
  }

  /**
   * Extract full folder tree from a Socket.IO joinProjectResponse or legacy joinProject ack packet.
   * Returns a map of folder path -> folder ID, e.g. { '': rootId, 'figures': figuresId }
   */
  private extractFolderTreeFromSocketPacket(packet: string, legacyAckId?: number): Record<string, string> | null {
    const joined = this.extractJoinProjectPayload(packet, legacyAckId);
    const rootFolders = (joined?.project as { rootFolder?: Array<{ _id?: string; folders?: FolderEntry[] }> } | undefined)?.rootFolder;
    const rootFolder = rootFolders?.[0];
    if (!rootFolder?._id) return null;

    const folderMap: Record<string, string> = {};

    function walkFolders(folder: any, currentPath: string): void {
      folderMap[currentPath] = folder._id;
      for (const sub of folder.folders || []) {
        const subPath = currentPath ? `${currentPath}/${sub.name}` : sub.name;
        walkFolders(sub, subPath);
      }
    }

    walkFolders(rootFolder, '');
    return folderMap;
  }

  /**
   * main problem to resolve root folder ID from Overleaf's collaboration join payload
   * authoritative for projects where ObjectID arithmetic does not apply
   */
  private async getRootFolderIdFromSocket(projectId: string): Promise<string | null> {
    let sid: string | null = null;

    try {
      const handshakeUrl = `${this.baseUrl}/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
      const handshakeResponse = await this.httpRequest(handshakeUrl, {
        headers: {
          'Cookie': this.getCookieHeader(),
          'User-Agent': USER_AGENT
        },
        expect: 'text',
        timeoutMs: 5000
      });

      if (!handshakeResponse.ok) return null;
      this.applySetCookieHeaders(handshakeResponse.headers['set-cookie'] as string[] | undefined);

      const handshakeBody = (handshakeResponse.body as string).trim();
      sid = handshakeBody.split(':')[0];
      if (!sid) return null;

      const buildPollUrl = () =>
        `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;

      let discoveredRootFolderId: string | null = null;
      let sentLegacyJoin = false;

      // poll a few frames, first is usually connect ack, next includes joinProjectResponse;
      // fall back to an explicit legacy Socket.IO 0.9 joinProject event if needed.
      for (let attempt = 0; attempt < 5; attempt++) {
        const pollResponse = await this.httpRequest(buildPollUrl(), {
          headers: {
            'Cookie': this.getCookieHeader(),
            'User-Agent': USER_AGENT
          },
          expect: 'text',
          timeoutMs: 5000
        });

        if (!pollResponse.ok) return null;
        this.applySetCookieHeaders(pollResponse.headers['set-cookie'] as string[] | undefined);

        const payload = pollResponse.body as string;
        const packets = this.decodeSocketIoPayload(payload);

        for (const packet of packets) {
          const rootFolderId = this.extractRootFolderIdFromSocketPacket(packet, 1);
          if (rootFolderId) {
            discoveredRootFolderId = rootFolderId;
            break;
          }

          if (packet.startsWith('2::')) {
            //reply to heartbeat to keep polling transport alive
            const heartbeatResponse = await this.httpRequest(buildPollUrl(), {
              method: 'POST',
              headers: {
                'Cookie': this.getCookieHeader(),
                'User-Agent': USER_AGENT,
                'Content-Type': 'text/plain;charset=UTF-8'
              },
              body: '2::',
              expect: 'text',
              timeoutMs: 5000
            });
            this.applySetCookieHeaders(heartbeatResponse.headers['set-cookie'] as string[] | undefined);
          }
        }

        if (discoveredRootFolderId) {
          return discoveredRootFolderId;
        }

        if (!sentLegacyJoin && attempt === 1) {
          sentLegacyJoin = true;
          const joinResponse = await this.httpRequest(buildPollUrl(), {
            method: 'POST',
            headers: {
              'Cookie': this.getCookieHeader(),
              'User-Agent': USER_AGENT,
              'Content-Type': 'text/plain;charset=UTF-8'
            },
            body: this.buildLegacyJoinProjectPacket(projectId, 1),
            expect: 'text',
            timeoutMs: 5000
          });
          this.applySetCookieHeaders(joinResponse.headers['set-cookie'] as string[] | undefined);
        }
      }
    } catch {
      // Fall back to non-socket methods.
    } finally {
      if (sid) {
        try {
          const disconnectUrl =
            `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
          const disconnectResponse = await this.httpRequest(disconnectUrl, {
            method: 'POST',
            headers: {
              'Cookie': this.getCookieHeader(),
              'User-Agent': USER_AGENT,
              'Content-Type': 'text/plain;charset=UTF-8'
            },
            body: '0::',
            expect: 'text',
            timeoutMs: 5000
          });
          this.applySetCookieHeaders(disconnectResponse.headers['set-cookie'] as string[] | undefined);
        } catch {
          // Ignore cleanup failures.
        }
      }
    }

    return null;
  }

  /**
   * Get full folder tree for a project via Socket.IO.
   * Returns a map of folder path -> folder ID, e.g. { '': rootId, 'figures': figuresId }
   */
  async getFolderTreeFromSocket(projectId: string): Promise<Record<string, string> | null> {
    let sid: string | null = null;

    try {
      const handshakeUrl = `${this.baseUrl}/socket.io/1/?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
      const handshakeResponse = await this.httpRequest(handshakeUrl, {
        headers: {
          'Cookie': this.getCookieHeader(),
          'User-Agent': USER_AGENT
        },
        expect: 'text',
        timeoutMs: 5000
      });

      if (!handshakeResponse.ok) return null;
      this.applySetCookieHeaders(handshakeResponse.headers['set-cookie'] as string[] | undefined);

      const handshakeBody = (handshakeResponse.body as string).trim();
      sid = handshakeBody.split(':')[0];
      if (!sid) return null;

      const buildPollUrl = () =>
        `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;

      let sentLegacyJoin = false;
      for (let attempt = 0; attempt < 5; attempt++) {
        const pollResponse = await this.httpRequest(buildPollUrl(), {
          headers: {
            'Cookie': this.getCookieHeader(),
            'User-Agent': USER_AGENT
          },
          expect: 'text',
          timeoutMs: 5000
        });

        if (!pollResponse.ok) return null;
        this.applySetCookieHeaders(pollResponse.headers['set-cookie'] as string[] | undefined);

        const payload = pollResponse.body as string;
        const packets = this.decodeSocketIoPayload(payload);

        for (const packet of packets) {
          const folderTree = this.extractFolderTreeFromSocketPacket(packet, 1);
          if (folderTree) return folderTree;

          if (packet.startsWith('2::')) {
            const heartbeatResponse = await this.httpRequest(buildPollUrl(), {
              method: 'POST',
              headers: {
                'Cookie': this.getCookieHeader(),
                'User-Agent': USER_AGENT,
                'Content-Type': 'text/plain;charset=UTF-8'
              },
              body: '2::',
              expect: 'text',
              timeoutMs: 5000
            });
            this.applySetCookieHeaders(heartbeatResponse.headers['set-cookie'] as string[] | undefined);
          }
        }

        if (!sentLegacyJoin && attempt === 1) {
          sentLegacyJoin = true;
          const joinResponse = await this.httpRequest(buildPollUrl(), {
            method: 'POST',
            headers: {
              'Cookie': this.getCookieHeader(),
              'User-Agent': USER_AGENT,
              'Content-Type': 'text/plain;charset=UTF-8'
            },
            body: this.buildLegacyJoinProjectPacket(projectId, 1),
            expect: 'text',
            timeoutMs: 5000
          });
          this.applySetCookieHeaders(joinResponse.headers['set-cookie'] as string[] | undefined);
        }
      }
    } catch {
      // Fall back
    } finally {
      if (sid) {
        try {
          const disconnectUrl =
            `${this.baseUrl}/socket.io/1/xhr-polling/${sid}?projectId=${encodeURIComponent(projectId)}&t=${Date.now()}`;
          await this.httpRequest(disconnectUrl, {
            method: 'POST',
            headers: {
              'Cookie': this.getCookieHeader(),
              'User-Agent': USER_AGENT,
              'Content-Type': 'text/plain;charset=UTF-8'
            },
            body: '0::',
            expect: 'text',
            timeoutMs: 5000
          });
        } catch {
          // Ignore cleanup failures.
        }
      }
    }

    return null;
  }

  /**
   * Resolve a folder path to a folder ID, creating missing folders as needed.
   * folderTree is a map of path -> ID (fetched once per push session).
   * folderPath is e.g. 'figures' or 'a/b/c'.
   */
  async resolveFolderId(
    projectId: string,
    folderTree: Record<string, string>,
    folderPath: string
  ): Promise<string> {
    if (!folderPath || folderPath === '') return folderTree[''];
    if (folderTree[folderPath]) return folderTree[folderPath];

    // Create each missing segment
    const segments = folderPath.split('/');
    let currentPath = '';

    for (const segment of segments) {
      const parentPath = currentPath;
      currentPath = currentPath ? `${currentPath}/${segment}` : segment;

      if (folderTree[currentPath]) continue;

      const parentId = folderTree[parentPath];
      if (!parentId) throw new Error(`Cannot resolve parent folder for: ${currentPath}`);

      try {
        const newId = await this.createFolder(projectId, parentId, segment);
        folderTree[currentPath] = newId;
      } catch (e: any) {
        if (e.message === 'Folder already exists') {
          // Folder exists but we don't have its ID - re-fetch tree
          const freshTree = await this.getFolderTreeFromSocket(projectId);
          if (freshTree?.[currentPath]) {
            folderTree[currentPath] = freshTree[currentPath];
          } else {
            throw new Error(`Folder '${currentPath}' exists but could not resolve its ID`);
          }
        } else {
          throw e;
        }
      }
    }

    return folderTree[folderPath];
  }

  /**
   * Get root folder ID for a project (tries multiple methods)
   */
  async getRootFolderId(projectId: string): Promise<string> {
    // Method 1: Try to get from project page meta tags
    try {
      const projectInfo = await this.getProjectInfo(projectId);
      if (projectInfo.rootFolder?.[0]?._id) {
        return projectInfo.rootFolder[0]._id;
      }
    } catch {
      // Fall through to computed method
    }

    // Method 2: Ask collaboration socket (authoritative project tree)
    const socketRootFolderId = await this.getRootFolderIdFromSocket(projectId);
    if (socketRootFolderId) {
      return socketRootFolderId;
    }

    // Method 3: Compute from project ID (projectId - 1)
    return this.computeRootFolderId(projectId);
  }

  /**
   * Find root folder ID by probing multiple candidates
   * This handles cases where projectId - 1 doesn't work
   */
  async probeRootFolderId(projectId: string): Promise<string | null> {
    const candidates: string[] = [];
    
    // Method 1: Try projectId - 1 (most common)
    candidates.push(this.computeRootFolderId(projectId));
    
    const prefix = projectId.slice(0, 16);
    const suffix = parseInt(projectId.slice(16), 16);
    
    // Method 2: Try a wide range around the project ID
    // Some projects have root folder created with different offsets
    for (let i = 2; i <= 50; i++) {
      if (suffix - i >= 0) {
        candidates.push(prefix + (suffix - i).toString(16).padStart(8, '0'));
      }
    }
    for (let i = 1; i <= 50; i++) {
      candidates.push(prefix + (suffix + i).toString(16).padStart(8, '0'));
    }

    // Test each candidate with a minimal probe request
    for (const folderId of candidates) {
      try {
        // Try to create a temp file to probe the folder
        const testFileName = `.olcli-probe-${Date.now()}.tmp`;
        const formData = new FormData();
        formData.append('targetFolderId', folderId);
        formData.append('name', testFileName);
        formData.append('type', 'text/plain');
        formData.append('qqfile', new Blob(['probe']), testFileName);

        const response = await this.httpRequest(`${this.uploadUrl(projectId)}?folder_id=${folderId}`, {
          method: 'POST',
          headers: {
            'Cookie': this.getCookieHeader(),
            'User-Agent': USER_AGENT,
            'X-Csrf-Token': this.csrf
          },
          body: formData as unknown as Buffer,
          expect: 'json'
        });

        if (!response.ok) {
          continue;
        }

        this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

        const data = response.body as any;
        if (data.success !== false && data.entity_id) {
          // Success! Delete the probe file and return this folder ID
          try {
            await this.deleteEntity(projectId, data.entity_id, 'doc');
          } catch {
            // Ignore delete errors for probe file
          }
          return folderId;
        }
      } catch {
        // Continue to next candidate
      }
    }

    return null;
  }

  /**
   * Upload a file to a project.
   * If folderTree is provided and fileName contains a path (e.g. 'figures/img.png'),
   * the file will be uploaded into the correct subfolder, creating it if needed.
   */
  /**
   * Upload a file, replacing any file of the same name.
   *
   * This **overwrites**; it does not edit. Typing in the Overleaf editor sends
   * character-level operations over the collaboration socket, and those merge
   * with concurrent edits. This posts a whole file to the upload endpoint -
   * the same thing as dragging a same-named file into the web UI - so whatever
   * was there is gone.
   *
   * That is why `push` has no merge semantics and cannot grow any: there is no
   * three-way merge available, only a file replacing a file. It is also why
   * `olcli diff` exists, and why it fetches the remote fresh rather than
   * comparing against the last pull - previewing what a push will overwrite is
   * the only thing standing between a collaborator's edit and its replacement.
   * See docs/ARCHITECTURE.md.
   */
  async uploadFile(
    projectId: string,
    folderId: string | null,
    fileName: string,
    content: Buffer,
    folderTree?: Record<string, string>
  ): Promise<{ success: boolean; entityId?: string; entityType?: string }> {
    // Extract just the filename without path
    const baseName = fileName.split('/').pop() || fileName;

    // Resolve target folder: if fileName has a directory part, place the file there.
    // Lazy-load + cache the folder tree when caller didn't supply one, so external
    // callers (and our own `upload`/`sync` paths) don't silently dump files into root.
    // See: https://github.com/aloth/olcli/issues/22 follow-up + 0.3.1 upload-fix.
    const dirPart = fileName.includes('/') ? fileName.split('/').slice(0, -1).join('/') : '';
    let targetFolderId: string;
    if (dirPart) {
      const tree = folderTree || await this.getOrLoadFolderTree(projectId);
      targetFolderId = await this.resolveFolderId(projectId, tree, dirPart);
    } else {
      targetFolderId = folderId || await this.getRootFolderId(projectId);
    }

    // Determine MIME type
    const ext = baseName.split('.').pop()?.toLowerCase() || '';
    const mimeTypes: Record<string, string> = {
      'tex': 'text/x-tex',
      'bib': 'text/x-bibtex',
      'cls': 'text/x-tex',
      'sty': 'text/x-tex',
      'png': 'image/png',
      'jpg': 'image/jpeg',
      'jpeg': 'image/jpeg',
      'gif': 'image/gif',
      'pdf': 'application/pdf',
      'svg': 'image/svg+xml',
      'eps': 'application/postscript'
    };
    const mimeType = mimeTypes[ext] || 'application/octet-stream';

    // Helper function to attempt upload with a specific folder ID
    const tryUpload = async (fid: string): Promise<{ success: boolean; entityId?: string; entityType?: string; error?: string }> => {
      const formData = new FormData();
      formData.append('targetFolderId', fid);
      formData.append('name', baseName);
      formData.append('type', mimeType);
      formData.append('qqfile', new Blob([content]), baseName);

      const response = await this.httpRequest(`${this.uploadUrl(projectId)}?folder_id=${encodeURIComponent(fid)}`, {
        method: 'POST',
        headers: {
          'Cookie': this.getCookieHeader(),
          'User-Agent': USER_AGENT,
          'X-Csrf-Token': this.csrf
        },
        body: formData as unknown as Buffer,
        expect: 'text'
      });

      if (!response.ok) {
        if (isAuthStatus(response.status)) throw httpError('Failed to upload file', response.status);
        const text = response.body as string;
        // Overleaf returns folder_not_found as HTTP 422 JSON.
        // Parse the body first so caller can trigger folder probing fallback.
        try {
          const data = JSON.parse(text);
          if (data?.error === 'folder_not_found') {
            return { success: false, error: 'folder_not_found' };
          }
        } catch {
          // Ignore non-JSON responses and return generic HTTP error below.
        }
        return { success: false, error: `${response.status} - ${text}` };
      }

      this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

      const data = JSON.parse(response.body as string) as any;
      if (data.success === false && data.error === 'folder_not_found') {
        return { success: false, error: 'folder_not_found' };
      }
      return {
        success: data.success !== false,
        entityId: data.entity_id,
        entityType: data.entity_type
      };
    };

    // First attempt with computed/cached folder ID
    let result = await tryUpload(targetFolderId);

    // If cached folder ID is stale, re-resolve root folder ID and retry once.
    if (!result.success && result.error === 'folder_not_found') {
      const refreshedRootFolderId = await this.getRootFolderId(projectId);
      if (refreshedRootFolderId !== targetFolderId) {
        targetFolderId = refreshedRootFolderId;
        result = await tryUpload(targetFolderId);
      }
    }

    // If folder is still unresolved, probe for a valid root folder ID
    if (!result.success && result.error === 'folder_not_found') {
      const probedFolderId = await this.probeRootFolderId(projectId);
      if (probedFolderId && probedFolderId !== targetFolderId) {
        targetFolderId = probedFolderId;
        result = await tryUpload(targetFolderId);
      }
    }

    if (!result.success) {
      throw new Error(`Failed to upload file: ${result.error || 'unknown error'}`);
    }

    return {
      success: result.success,
      entityId: result.entityId,
      entityType: result.entityType
    };
  }

  /**
   * Delete a file or folder
   */
  async deleteEntity(
    projectId: string,
    entityId: string,
    entityType: 'doc' | 'file' | 'folder'
  ): Promise<void> {
    const url = this.deleteUrl(projectId, entityType, entityId);

    const response = await this.httpRequest(url, {
      method: 'DELETE',
      headers: this.getHeaders(),
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to delete entity', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  /**
   * Get list of entities (files/docs) with paths
   */
  async getEntities(projectId: string): Promise<{ path: string; type: 'doc' | 'file' }[]> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/entities`, {
      headers: this.getHeaders(),
      expect: 'json'
    });

    if (!response.ok) {
      throw httpError('Failed to get entities', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const data = response.body as any;
    return data.entities || [];
  }

  /**
   * The project's history, newest first, from the endpoint the History panel
   * reads. Overleaf sends one page at a time and names the next one in
   * `nextBeforeTimestamp`; despite the name it is a history version, so it is
   * passed back as `before` unchanged until there are `limit` entries or no
   * page is left.
   */
  async listHistory(projectId: string, options: ListHistoryOptions = {}): Promise<ProjectHistoryUpdate[]> {
    const { limit } = options;
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      throw new Error('History limit must be a positive integer');
    }

    const updates: ProjectHistoryUpdate[] = [];
    let before: string | undefined;
    while (limit === undefined || updates.length < limit) {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set('min_count', String(limit - updates.length));
      if (before !== undefined) query.set('before', before);
      const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/updates${query.size > 0 ? `?${query}` : ''}`, {
        headers: this.getHeaders(),
        expect: 'json'
      });

      if (!response.ok) {
        throw httpError('Failed to fetch project history', response.status);
      }

      this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

      const page: unknown[] = Array.isArray(response.body?.updates) ? response.body.updates : [];
      for (const update of page) {
        if (update && typeof update === 'object') updates.push(toHistoryUpdate(update));
      }

      // A page that is empty, has a blank cursor, or names itself as the next
      // one would otherwise repeat forever.
      const next = response.body?.nextBeforeTimestamp;
      const nextCursor = typeof next === 'number' || typeof next === 'string' ? String(next).trim() : '';
      if (page.length === 0 || !nextCursor || nextCursor === before) break;
      before = nextCursor;
    }

    return limit === undefined ? updates : updates.slice(0, limit);
  }

  /**
   * Find entity ID by path (searches through project file tree)
   */
  async findEntityByPath(projectId: string, targetPath: string): Promise<{
    id: string;
    type: 'doc' | 'file' | 'folder';
    name: string;
    /**
     * Full path of the entity found. It can differ from `targetPath`: an
     * entity also matches by its bare name in any folder.
     */
    path: string;
  } | null> {
    const projectInfo = await this.getProjectInfo(projectId);
    const normalizedTarget = targetPath.replace(/^\//, '');

    function searchFolder(folder: FolderEntry, currentPath: string): { id: string; type: 'doc' | 'file' | 'folder'; name: string; path: string } | null {
      // Check docs
      for (const doc of folder.docs || []) {
        const docPath = currentPath ? `${currentPath}/${doc.name}` : doc.name;
        if (docPath === normalizedTarget || doc.name === normalizedTarget) {
          return { id: doc._id, type: 'doc', name: doc.name, path: docPath };
        }
      }

      // Check files
      for (const file of folder.fileRefs || []) {
        const filePath = currentPath ? `${currentPath}/${file.name}` : file.name;
        if (filePath === normalizedTarget || file.name === normalizedTarget) {
          return { id: file._id, type: 'file', name: file.name, path: filePath };
        }
      }

      // Check subfolders
      for (const subfolder of folder.folders || []) {
        const folderPath = currentPath ? `${currentPath}/${subfolder.name}` : subfolder.name;
        if (folderPath === normalizedTarget || subfolder.name === normalizedTarget) {
          return { id: subfolder._id, type: 'folder', name: subfolder.name, path: folderPath };
        }
        const found = searchFolder(subfolder, folderPath);
        if (found) return found;
      }

      return null;
    }

    if (projectInfo.rootFolder?.[0]) {
      return searchFolder(projectInfo.rootFolder[0], '');
    }
    return null;
  }

  /**
   * Download a single file by ID
   */
  async downloadFile(projectId: string, fileId: string, fileType: 'doc' | 'file'): Promise<Buffer> {
    const endpoint = fileType === 'doc' ? 'doc' : 'file';
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/${endpoint}/${fileId}`, {
      headers: this.getHeaders(),
      expect: fileType === 'doc' ? 'json' : 'buffer'
    });

    if (!response.ok) {
      throw httpError('Failed to download file', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    if (fileType === 'doc') {
      // Docs return JSON with lines array
      const data = response.body as any;
      const content = (data.lines || []).join('\n');
      return Buffer.from(content, 'utf-8');
    } else {
      return response.body as Buffer;
    }
  }

  /**
   * Rename a file, doc, or folder
   */
  async renameEntity(
    projectId: string,
    entityId: string,
    entityType: 'doc' | 'file' | 'folder',
    newName: string
  ): Promise<void> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/${entityType}/${entityId}/rename`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({ name: newName }),
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to rename entity', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  /**
   * Rename the project itself (not an entity inside it).
   *
   * Distinct from renameEntity, which targets a doc/file/folder within a
   * project. Overleaf exposes the project-level rename under a different
   * path and expects `newProjectName` rather than `name`.
   */
  async renameProject(projectId: string, newName: string): Promise<void> {
    const trimmed = newName.trim();
    if (!trimmed) {
      throw new Error('Project name must not be empty');
    }

    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/rename`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({ newProjectName: trimmed }),
      expect: 'text'
    });

    if (response.status === 403) {
      // A valid session gets 403 here when it is not the project owner
      // (issue #62). An expired session is caught earlier as a redirect to
      // the login page, so 403 is not reported as an expired session.
      throw new ProjectOwnerOnlyError(undefined, 403);
    }
    if (!response.ok) {
      throw httpError('Failed to rename project', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  /**
   * Delete a file by path
   */
  async deleteByPath(projectId: string, path: string): Promise<void> {
    const entity = await this.findEntityByPath(projectId, path);
    if (!entity) {
      throw new Error(`File not found: ${path}`);
    }
    await this.deleteEntity(projectId, entity.id, entity.type);
  }

  /**
   * Move a file, doc, or folder into another folder, keeping its name.
   * Overleaf answers 400 when the name is already taken in the target folder.
   */
  async moveEntity(
    projectId: string,
    entityId: string,
    entityType: 'doc' | 'file' | 'folder',
    folderId: string
  ): Promise<void> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/${entityType}/${entityId}/move`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({ folder_id: folderId }),
      expect: 'text'
    });

    if (!response.ok) {
      const detail = typeof response.body === 'string' && response.body.trim() ? ` (${response.body.trim().slice(0, 200)})` : '';
      throw httpError('Failed to move entity', response.status, detail.trim());
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  /**
   * Work out what `rename|mv <source> <destination>` does, without writing.
   * Throws MoveRefusedError when the request is refused. See move-plan.ts.
   */
  async planMove(projectId: string, source: string, destination: string): Promise<MovePlan> {
    const projectInfo = await this.getProjectInfo(projectId);
    const root = projectInfo.rootFolder?.[0];
    if (!root?._id) throw new Error('Could not read the project file tree');
    return planEntityMove(root, source, destination);
  }

  /**
   * Carry out a plan from planMove. Missing folders are created right before
   * the move. If the second of two writes fails, the first one is undone so
   * the entity keeps its old path; folders created on the way stay.
   */
  async applyMovePlan(projectId: string, plan: MovePlan): Promise<{ from: string; to: string; createdFolders: string[] }> {
    const { entity } = plan;
    const createdFolders: string[] = [];
    if (plan.noop) return { from: plan.from, to: plan.to, createdFolders };

    const ensureTargetFolder = async (): Promise<string> => {
      if (plan.targetFolderId) return plan.targetFolderId;
      const known = { ...plan.knownFolders };
      for (const path of plan.createFolders) {
        const parentPath = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        const name = path.slice(path.lastIndexOf('/') + 1);
        known[path] = await this.createFolder(projectId, known[parentPath], name);
        createdFolders.push(path);
      }
      return known[plan.targetFolderPath];
    };

    const doRename = () => this.renameEntity(projectId, entity.id, entity.type, plan.newName);
    const doMove = async () => this.moveEntity(projectId, entity.id, entity.type, await ensureTargetFolder());

    try {
      if (!plan.move) {
        await doRename();
      } else if (!plan.rename) {
        await doMove();
      } else if (plan.order === 'rename-then-move') {
        await doRename();
        try {
          await doMove();
        } catch (error) {
          await this.renameEntity(projectId, entity.id, entity.type, entity.name).catch(() => undefined);
          throw error;
        }
      } else {
        await doMove();
        try {
          await doRename();
        } catch (error) {
          await this.moveEntity(projectId, entity.id, entity.type, plan.sourceFolderId).catch(() => undefined);
          throw error;
        }
      }
    } finally {
      this.invalidateFolderTree(projectId);
    }
    return { from: plan.from, to: plan.to, createdFolders };
  }

  /**
   * Rename and/or move an entity by path. A destination without `/` renames
   * in place; with a folder part it moves (creating missing folders); ending
   * in `/` it moves and keeps the name; `/` alone is the project root.
   */
  async moveByPath(projectId: string, source: string, destination: string): Promise<{ from: string; to: string; createdFolders: string[] }> {
    const plan = await this.planMove(projectId, source, destination);
    return this.applyMovePlan(projectId, plan);
  }

  /**
   * Rename a file by path. `newName` may be a path, see moveByPath.
   */
  async renameByPath(projectId: string, oldPath: string, newName: string): Promise<void> {
    await this.moveByPath(projectId, oldPath, newName);
  }

  /**
   * Download a file by path (uses zip as fallback if ID not available)
   */
  async downloadByPath(projectId: string, path: string): Promise<Buffer> {
    const normalizedPath = path.replace(/^\//, '');

    // First check if file exists
    const entities = await this.getEntities(projectId);
    const entityExists = entities.find(e => 
      e.path.replace(/^\//, '') === normalizedPath || 
      e.path === `/${normalizedPath}`
    );

    if (!entityExists) {
      throw new Error(`File not found: ${path}`);
    }

    // Try to find entity with ID for direct download
    try {
      const entity = await this.findEntityByPath(projectId, path);
      if (entity && entity.type !== 'folder') {
        return await this.downloadFile(projectId, entity.id, entity.type);
      }
    } catch {
      // Fall through to zip method
    }

    // Fallback: download zip and extract the file
    const zipBuffer = await this.downloadProject(projectId);
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip(zipBuffer);

    for (const entry of zip.getEntries()) {
      if (entry.entryName === normalizedPath || entry.entryName === path) {
        return entry.getData();
      }
    }

    throw new Error(`File not found in archive: ${path}`);
  }

  async getCommentThreads(projectId: string): Promise<Record<string, { messages: CommentMessage[]; resolved?: boolean; resolved_at?: string; resolved_by_user_id?: string }>> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/threads`, {
      headers: this.getHeaders(),
      expect: 'json'
    });

    if (!response.ok) {
      throw httpError('Failed to fetch comment threads', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    return response.body as Record<string, { messages: CommentMessage[]; resolved?: boolean; resolved_at?: string; resolved_by_user_id?: string }>;
  }

  /**
   * Join every doc over a small pool of sockets. One socket cannot overlap
   * requests: its long-poll hands an ack to whichever request polls first, so
   * concurrent joinDoc calls on a shared session time out.
   *
   * The first socket must open. Extra sockets that are rate limited (HTTP 429)
   * are dropped and the remaining sockets take over their share, down to one.
   * After the first join failure no socket starts another join; the error is
   * rethrown once every socket has been closed.
   */
  private async joinDocuments(projectId: string, docs: ProjectDoc[], concurrency = DEFAULT_COMMENT_CONCURRENCY): Promise<JoinedDocument[]> {
    const joined: JoinedDocument[] = new Array(docs.length);
    if (docs.length === 0) return joined;

    let next = 0;
    let failure: unknown;

    const work = async (session: ProjectSocketSession): Promise<void> => {
      try {
        while (failure === undefined && next < docs.length) {
          const index = next++;
          try {
            joined[index] = await this.joinDocument(session, docs[index].id);
          } catch (error) {
            if (failure === undefined) failure = error;
          }
        }
      } finally {
        await this.closeProjectSocket(session);
      }
    };

    const first = await this.openProjectSocket(projectId);
    const extra = Array.from({ length: Math.min(concurrency, docs.length) - 1 }, async () => {
      let session: ProjectSocketSession;
      try {
        session = await this.openProjectSocket(projectId, { retryOn429: false });
      } catch (error) {
        if ((error as { status?: number }).status === 429) return;
        if (failure === undefined) failure = error;
        return;
      }
      await work(session);
    });

    await Promise.allSettled([work(first), ...extra]);
    if (failure !== undefined) throw failure;
    return joined;
  }

  async listComments(projectId: string, options: ListCommentsOptions = {}): Promise<ProjectComment[]> {
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const threads = await this.getCommentThreads(projectId);
    const joinedDocs = await this.joinDocuments(projectId, docs, resolveCommentConcurrency(options.concurrency));
    return this.commentsFromDocs(docs, joinedDocs, threads, options.status || 'all', options.contextLines || 0);
  }

  /** Comments and tracked changes from a single pass over the project's docs. */
  async listReview(projectId: string, options: ListCommentsOptions = {}): Promise<ProjectReview> {
    const contextLines = options.contextLines || 0;
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const threads = await this.getCommentThreads(projectId);
    const joinedDocs = await this.joinDocuments(projectId, docs, resolveCommentConcurrency(options.concurrency));
    return {
      comments: this.commentsFromDocs(docs, joinedDocs, threads, options.status || 'all', contextLines),
      changes: await this.changesFromDocs(projectId, projectInfo, docs, joinedDocs, contextLines, options.surroundingChars)
    };
  }

  private commentsFromDocs(
    docs: ProjectDoc[],
    joinedDocs: JoinedDocument[],
    threads: Record<string, { messages: CommentMessage[]; resolved?: boolean }>,
    status: CommentStatus,
    contextLines: number
  ): ProjectComment[] {
    const comments: ProjectComment[] = [];
    for (const [index, doc] of docs.entries()) {
      const joinedDoc = joinedDocs[index];

      if (joinedDoc.type === 'history-ot') {
        for (const comment of joinedDoc.ranges.comments || []) {
          const ranges = comment.ranges || [];
          const firstRange = ranges[0];
          if (!firstRange) continue;
          const selectedText = ranges
            .map((range: any) => joinedDoc.content.slice(range.pos, range.pos + range.length))
            .join('');
          const location = this.positionToLineColumn(joinedDoc.content, firstRange.pos);
          const thread = threads[comment.id] || { messages: [] };
          const resolved = Boolean(comment.resolved || thread.resolved);
          comments.push({
            threadId: comment.id,
            docId: doc.id,
            path: doc.path,
            position: firstRange.pos,
            line: location.line,
            column: location.column,
            selectedText,
            resolved,
            messages: thread.messages || [],
            context: this.buildCommentContext(joinedDoc.content, location.line, contextLines)
          });
        }
        continue;
      }

      for (const comment of joinedDoc.ranges.comments || []) {
        const op = comment.op || {};
        const threadId = op.t || comment.id;
        if (!threadId || typeof op.p !== 'number') continue;
        const selectedText = typeof op.c === 'string'
          ? op.c
          : joinedDoc.content.slice(op.p, op.p + (op.c?.length || 0));
        const location = this.positionToLineColumn(joinedDoc.content, op.p);
        const thread = threads[threadId] || { messages: [] };
        const resolved = Boolean(comment.resolved || op.resolved || thread.resolved);
        comments.push({
          threadId,
          docId: doc.id,
          path: doc.path,
          position: op.p,
          line: location.line,
          column: location.column,
          selectedText,
          resolved,
          messages: thread.messages || [],
          context: this.buildCommentContext(joinedDoc.content, location.line, contextLines)
        });
      }
    }

    return comments
      .filter(comment => {
        if (status === 'all') return true;
        return status === 'resolved' ? comment.resolved : !comment.resolved;
      })
      .sort((a, b) => a.path.localeCompare(b.path) || a.position - b.position);
  }

  /**
   * Users who made tracked changes, including people no longer on the
   * project. Best effort: an error here only costs author names.
   */
  private async getChangesUsers(projectId: string): Promise<unknown[]> {
    try {
      const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/changes/users`, {
        headers: this.getHeaders(),
        expect: 'json'
      });
      if (!response.ok || !Array.isArray(response.body)) return [];
      return response.body as unknown[];
    } catch {
      return [];
    }
  }

  /** Tracked changes of one joined doc, with the visible text their positions refer to. */
  private docTrackedChanges(joinedDoc: JoinedDocument): { changes: DocTrackedChange[]; visibleContent: string } {
    if (joinedDoc.type === 'history-ot') return parseHistoryOtChanges(joinedDoc.ranges);
    return { changes: parseShareJsChanges(joinedDoc.ranges), visibleContent: joinedDoc.content };
  }

  /**
   * List tracked changes (suggested insertions and deletions) across the
   * project, sorted by path and position.
   */
  async listTrackedChanges(projectId: string, options: ListTrackedChangesOptions = {}): Promise<TrackedChange[]> {
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const joinedDocs = await this.joinDocuments(projectId, docs, resolveCommentConcurrency(options.concurrency));
    return this.changesFromDocs(projectId, projectInfo, docs, joinedDocs, options.contextLines || 0, options.surroundingChars);
  }

  private async changesFromDocs(
    projectId: string,
    projectInfo: ProjectInfo,
    docs: ProjectDoc[],
    joinedDocs: JoinedDocument[],
    contextLines: number,
    surroundingChars = 0
  ): Promise<TrackedChange[]> {
    const perDoc = joinedDocs.map(doc => this.docTrackedChanges(doc));
    const anyChanges = perDoc.some(doc => doc.changes.length > 0);
    const users = buildUserDirectory(projectInfo, anyChanges ? await this.getChangesUsers(projectId) : []);

    const result: TrackedChange[] = [];
    for (const [index, doc] of docs.entries()) {
      const { changes, visibleContent } = perDoc[index];
      for (const change of changes) {
        const location = this.positionToLineColumn(visibleContent, change.position);
        const end = change.kind === 'insert' ? change.position + change.text.length : change.position;
        result.push({
          id: change.id,
          docId: doc.id,
          path: doc.path,
          kind: change.kind,
          position: change.position,
          line: location.line,
          column: location.column,
          text: change.text,
          author: describeAuthor(change.userId, users),
          ...(change.timestamp ? { timestamp: change.timestamp } : {}),
          ...(contextLines > 0 ? { context: this.buildCommentContext(visibleContent, location.line, contextLines) } : {}),
          ...(surroundingChars > 0 ? {
            before: visibleContent.slice(Math.max(0, change.position - surroundingChars), change.position),
            after: visibleContent.slice(end, end + surroundingChars)
          } : {})
        });
      }
    }
    return result.sort((a, b) => a.path.localeCompare(b.path) || a.position - b.position);
  }

  /**
   * Accept tracked changes: the suggested text stays and the suggestion
   * markers go. Ids come from `listTrackedChanges`. Every id must resolve
   * before anything is sent; changes are accepted per doc with one request
   * each (POST /project/<id>/doc/<doc>/changes/accept, the editor's route).
   * Afterwards the project is re-read and any id still present is an error.
   *
   * With `expected` (the changes of an `AcceptancePlan` someone confirmed),
   * nothing is sent unless every selected change still has the doc, kind,
   * and text it had in that preview. history-ot ids are derived from
   * positions, so after an edit the same id can name a different change.
   */
  async acceptTrackedChanges(projectId: string, ids: string[], expected?: TrackedChange[]): Promise<TrackedChange[]> {
    const selected = this.selectTrackedChanges(await this.listTrackedChanges(projectId), ids);
    if (expected) {
      for (const change of selected) {
        const previewed = expected.find(other => other.docId === change.docId && other.id === change.id);
        if (!previewed || previewed.kind !== change.kind || previewed.text !== change.text) {
          throw new Error(`Tracked change ${change.id} in ${change.path} changed since the preview; nothing was accepted, list the changes again`);
        }
      }
    }

    const byDoc = new Map<string, TrackedChange[]>();
    for (const change of selected) byDoc.set(change.docId, [...(byDoc.get(change.docId) ?? []), change]);
    for (const [docId, changes] of byDoc) {
      await this.acceptTrackedChangesInDoc(projectId, docId, changes.map(change => change.id), changes[0].path);
    }

    const after = await this.listTrackedChanges(projectId);
    const remaining = selected.filter(change => after.some(other => other.docId === change.docId && other.id === change.id));
    if (remaining.length > 0) {
      throw new Error(`Overleaf did not accept: ${remaining.map(change => change.id).join(', ')}`);
    }
    return selected;
  }

  /**
   * Accept tracked changes of one doc with a single request, the editor's
   * route, without listing the project before or after. For callers that
   * already hold the changes and their doc id and re-read the project anyway;
   * `acceptTrackedChanges` resolves ids and checks the result for you.
   */
  async acceptTrackedChangesInDoc(projectId: string, docId: string, ids: string[], label = docId): Promise<void> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/doc/${docId}/changes/accept`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({ change_ids: ids }),
      expect: 'text'
    });
    if (!response.ok) {
      throw httpError(`Failed to accept tracked changes in ${label}`, response.status);
    }
    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
  }

  private selectTrackedChanges(all: TrackedChange[], ids: string[]): TrackedChange[] {
    const wanted = [...new Set(ids)];
    if (wanted.length === 0) throw new Error('No tracked change id given');
    const selected: TrackedChange[] = [];
    const missing: string[] = [];
    for (const id of wanted) {
      const matches = all.filter(change => change.id === id);
      if (matches.length === 0) missing.push(id);
      else if (matches.length > 1) throw new Error(`Tracked change id ${id} is ambiguous: it occurs in ${matches.map(m => m.path).join(', ')}`);
      else selected.push(matches[0]);
    }
    if (missing.length > 0) {
      const hint = all.length === 0
        ? ' (this project has no tracked changes; track changes requires the project owner to have an Overleaf premium plan)'
        : '';
      throw new Error(`Tracked change${missing.length === 1 ? '' : 's'} not found: ${missing.join(', ')}${hint}`);
    }
    return selected;
  }

  /**
   * Work out what accepting `ids` would make final, without writing
   * anything: per doc a diff from the original text to the text with only
   * the selected suggestions applied. Both sides are computed by undoing
   * tracked changes the way a rejection would: all of them for the original,
   * the unselected ones for the result. It shows which insertions stay and
   * which deletions become permanent, and nothing else.
   */
  async planTrackedChangeAcceptance(projectId: string, ids: string[]): Promise<AcceptancePlan> {
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const joinedDocs = await this.joinDocuments(projectId, docs);
    const all = await this.changesFromDocs(projectId, projectInfo, docs, joinedDocs, 0);
    const selected = this.selectTrackedChanges(all, ids);

    const plans: AcceptanceDocPlan[] = [];
    for (const [index, doc] of docs.entries()) {
      const changes = selected.filter(change => change.docId === doc.id);
      if (changes.length === 0) continue;
      // Same order rule as planTrackedChangeRejection: filter the parsed list.
      const { changes: parsed, visibleContent } = this.docTrackedChanges(joinedDocs[index]);
      const wantedIds = new Set(changes.map(change => change.id));
      const others = parsed.filter(change => !wantedIds.has(change.id));
      try {
        const original = planRejection(visibleContent, parsed).content;
        const accepted = planRejection(visibleContent, others).content;
        plans.push({ docId: doc.id, path: doc.path, changes, diff: renderRejectionDiff(doc.path, original, accepted), pendingOthers: others.length });
      } catch (error) {
        if (!(error instanceof RejectConflictError)) throw error;
        plans.push({ docId: doc.id, path: doc.path, changes, diff: null, diffError: error.message, pendingOthers: others.length });
      }
    }
    return { changes: selected, docs: plans };
  }

  /**
   * Work out what rejecting `ids` would do, without writing anything:
   * per doc the ops to send and a diff of the result. Fails with
   * RejectConflictError if a change no longer matches the text, and refuses
   * history-ot docs, whose rejection path is not implemented.
   */
  async planTrackedChangeRejection(projectId: string, ids: string[]): Promise<RejectionPlan> {
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const joinedDocs = await this.joinDocuments(projectId, docs);
    const all = await this.changesFromDocs(projectId, projectInfo, docs, joinedDocs, 0);
    const selected = this.selectTrackedChanges(all, ids);

    const plans: RejectionDocPlan[] = [];
    for (const [index, doc] of docs.entries()) {
      const changes = selected.filter(change => change.docId === doc.id);
      if (changes.length === 0) continue;
      const joinedDoc = joinedDocs[index];
      if (joinedDoc.type !== 'sharejs-text-ot') {
        throw new Error(`Rejecting tracked changes is not supported for ${doc.path} (doc type ${joinedDoc.type}); nothing was changed`);
      }
      // Keep the tracker's order: filter the parsed list rather than the sorted one.
      const wantedIds = new Set(changes.map(change => change.id));
      const ordered = parseShareJsChanges(joinedDoc.ranges).filter(change => wantedIds.has(change.id));
      const result = planRejection(joinedDoc.content, ordered);
      plans.push({
        docId: doc.id,
        path: doc.path,
        version: joinedDoc.version,
        changes,
        ops: result.ops,
        diff: renderRejectionDiff(doc.path, joinedDoc.content, result.content)
      });
    }
    return { changes: selected, docs: plans };
  }

  /**
   * Reject tracked changes: inserted text is removed, deleted text is put
   * back. The plan is recomputed per doc right before writing, and a doc
   * whose version moved since `plan` was made is refused, so the user never
   * applies something other than the preview they saw. Afterwards the
   * project is re-read and any id still present is an error.
   */
  async rejectTrackedChanges(projectId: string, plan: RejectionPlan): Promise<RejectionPlan> {
    for (const docPlan of plan.docs) {
      const session = await this.openProjectSocket(projectId);
      try {
        const joinedDoc = await this.joinDocument(session, docPlan.docId);
        if (joinedDoc.version !== docPlan.version) {
          throw new RejectConflictError(`${docPlan.path} changed since the preview (version ${docPlan.version} -> ${joinedDoc.version}); nothing more was written, run the command again`);
        }
        await this.socketRpc(session, 'applyOtUpdate', [docPlan.docId, {
          doc: docPlan.docId,
          op: docPlan.ops,
          v: docPlan.version
        }]);
      } finally {
        await this.closeProjectSocket(session);
      }
    }

    const after = await this.listTrackedChanges(projectId);
    const remaining = plan.changes.filter(change => after.some(other => other.docId === change.docId && other.id === change.id));
    if (remaining.length > 0) {
      throw new Error(`Overleaf did not reject: ${remaining.map(change => change.id).join(', ')}`);
    }
    return plan;
  }

  /**
   * Work out what `suggestChanges` would do with `edits`, without writing:
   * per edit the outcome and, for an edit that would become a suggestion or
   * is already tracked, its line and column. Refuses history-ot docs, like
   * `suggestChanges`.
   */
  async planSuggestions(projectId: string, filePath: string, edits: SuggestionEdit[]): Promise<SuggestionPlan> {
    const docs = this.collectProjectDocs(await this.getProjectInfo(projectId));
    const wanted = filePath.replace(/^\/+/, '');
    const doc = docs.find(item => item.path.replace(/^\/+/, '') === wanted);
    if (!doc) {
      throw new Error(`Doc not found: ${filePath}`);
    }
    const session = await this.openProjectSocket(projectId);
    try {
      const joinedDoc = await this.joinDocument(session, doc.id);
      if (joinedDoc.type !== 'sharejs-text-ot') {
        throw new Error(`${doc.path}: turning edits into tracked changes is not supported for history-ot docs yet`);
      }
      const changes = parseShareJsChanges(joinedDoc.ranges);
      const planned = edits.map(edit => {
        const match = matchSuggestionEdit(joinedDoc.content, changes, edit);
        const location = match.position === undefined ? undefined : this.positionToLineColumn(joinedDoc.content, match.position);
        if (match.outcome === 'suggest') {
          // A repeated edit later in the list must see this one as tracked.
          if (edit.deleted) changes.push({ id: '', kind: 'delete', position: match.position! + edit.inserted.length, text: edit.deleted, userId: null });
          if (edit.inserted) changes.push({ id: '', kind: 'insert', position: match.position!, text: edit.inserted, userId: null });
        }
        return { edit, outcome: match.outcome, ...(location ?? {}) };
      });
      return { docId: doc.id, path: doc.path, version: joinedDoc.version, permissionsLevel: session.permissionsLevel, edits: planned };
    } finally {
      await this.closeProjectSocket(session);
    }
  }

  /**
   * Delays before each read-back of a doc after `suggestChanges` wrote to it.
   * The real-time service acknowledges an update when it is queued, so the
   * new ranges can take a moment to show up.
   */
  private suggestionVerifyDelaysMs: number[] = [0, 300, 700, 1500];

  /**
   * Experimental. Turn edits that already reached Overleaf as plain text
   * (through git, `olcli push` or a sync) into tracked changes, as if they
   * had been typed in Reviewing mode: each edit is undone without tracking
   * and then redone with tracking (the update's `meta.tc`). The text ends up
   * as it was, so a git clone that pushed the edit has nothing new to pull.
   *
   * Limits: sharejs-text-ot docs only; history-ot docs are refused. Between
   * the undo and the redo, collaborators who have the doc open see the old
   * text for a short moment (about 0.2 s on overleaf.com). The account needs
   * edit access: the undo is an untracked edit, which review-only access
   * cannot send.
   *
   * One result per edit, in order (see `SuggestionResult`). Edits that are
   * invalid, unchanged, not pushed, not found or already tracked are left
   * alone. After writing, the doc is read again and an edit without a
   * tracked change is reported as `not-tracked` instead of `done`. With
   * `expectedVersion` (from `planSuggestions`), a doc that changed since is
   * refused with `RejectConflictError` and nothing is written.
   */
  async suggestChanges(projectId: string, filePath: string, edits: SuggestionEdit[], options: { expectedVersion?: number } = {}): Promise<SuggestionResult[]> {
    const docs = this.collectProjectDocs(await this.getProjectInfo(projectId));
    const wanted = filePath.replace(/^\/+/, '');
    const doc = docs.find(item => item.path.replace(/^\/+/, '') === wanted);
    if (!doc) {
      throw new Error(`Doc not found: ${filePath}`);
    }

    const results: SuggestionResult[] = [];
    const written: Array<{ index: number; seed: string; position: number; edit: SuggestionEdit }> = [];
    const session = await this.openProjectSocket(projectId);
    try {
      const joinedDoc = await this.joinDocument(session, doc.id);
      if (joinedDoc.type !== 'sharejs-text-ot') {
        throw new Error(`${doc.path}: turning edits into tracked changes is not supported for history-ot docs yet`);
      }
      if (options.expectedVersion !== undefined && joinedDoc.version !== options.expectedVersion) {
        throw new RejectConflictError(`${doc.path} changed since the preview (version ${options.expectedVersion} -> ${joinedDoc.version}); nothing was written, run it again`);
      }
      const content = joinedDoc.content;
      const changes = parseShareJsChanges(joinedDoc.ranges);
      const level = session.permissionsLevel;
      const canEdit = level === undefined || level === 'owner' || level === 'readAndWrite';
      let version = joinedDoc.version;
      const send = async (op: ShareJsTextOp[], tc?: string) => {
        await this.socketRpc(session, 'applyOtUpdate', [doc.id, { doc: doc.id, op, v: version, ...(tc ? { meta: { tc } } : {}) }]);
        version++;
      };

      for (const edit of edits) {
        const match = matchSuggestionEdit(content, changes, edit);
        if (match.outcome !== 'suggest') {
          results.push(match.outcome === 'invalid' || match.outcome === 'unchanged' || match.outcome === 'not-pushed'
            || match.outcome === 'not-found' || match.outcome === 'already-tracked' ? match.outcome : 'not-found');
          continue;
        }
        // Refuse before the first write: a review-only account can send the tracked redo but not the untracked undo.
        if (!canEdit) throw new SuggestionPermissionError(doc.path, `access level ${level}`);
        const p = match.position!;
        // Each edit leaves the text as it found it, so the offsets of the next edits stay valid.
        const undo: ShareJsTextOp[] = [...(edit.inserted ? [{ p, d: edit.inserted }] : []), ...(edit.deleted ? [{ p, i: edit.deleted }] : [])];
        const redo: ShareJsTextOp[] = [...(edit.deleted ? [{ p, d: edit.deleted }] : []), ...(edit.inserted ? [{ p, i: edit.inserted }] : [])];
        try {
          await send(undo);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/not authorized/.test(message)) {
            throw new SuggestionPermissionError(doc.path, message);
          }
          if (/did not return an acknowledgement/.test(message)) {
            // What a review-only account gets live: the server refuses the untracked undo and drops the socket.
            throw new SuggestionPermissionError(doc.path, `${message}; if the account does have edit access, check ${doc.path} on Overleaf, since the undo may have arrived without the redo`);
          }
          throw error;
        }
        const seed = generateIdSeed();
        await send(redo, seed);
        written.push({ index: results.length, seed, position: p, edit });
        results.push('done');
        // A repeated edit in the same call must see this one as tracked.
        if (edit.deleted) changes.push({ id: `${seed}-d`, kind: 'delete', position: p + edit.inserted.length, text: edit.deleted, userId: null });
        if (edit.inserted) changes.push({ id: `${seed}-i`, kind: 'insert', position: p, text: edit.inserted, userId: null });
      }
    } finally {
      await this.closeProjectSocket(session);
    }

    if (written.length > 0) {
      const unverified = await this.unverifiedSuggestions(projectId, doc.id, written);
      for (const index of unverified) results[index] = 'not-tracked';
    }
    return results;
  }

  /**
   * Read a doc again until every written suggestion shows up as a tracked
   * change, or the read-back delays run out. Returns the result indexes that
   * never showed up. A change counts when its id starts with the seed sent
   * with the redo, or, since the ranges tracker merges an insert into an
   * adjacent one by the same user, when a tracked change covers the edit.
   */
  private async unverifiedSuggestions(projectId: string, docId: string, written: Array<{ index: number; seed: string; position: number; edit: SuggestionEdit }>): Promise<number[]> {
    let missing = written;
    for (const delay of this.suggestionVerifyDelaysMs) {
      if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
      const session = await this.openProjectSocket(projectId);
      let changes: DocTrackedChange[];
      try {
        changes = parseShareJsChanges((await this.joinDocument(session, docId)).ranges);
      } finally {
        await this.closeProjectSocket(session);
      }
      missing = missing.filter(item => {
        const { deleted, inserted } = item.edit;
        const bySeed = (kind: 'insert' | 'delete') => changes.some(change => change.kind === kind && change.id.startsWith(item.seed));
        const parts = trackedParts(changes, item.position, deleted, inserted);
        const insertOk = inserted === '' || bySeed('insert') || parts.insert;
        const deleteOk = deleted === '' || bySeed('delete') || parts.delete;
        return !(insertOk && deleteOk);
      });
      if (missing.length === 0) break;
    }
    return missing.map(item => item.index);
  }

  private normalizeDocPath(filePath: string): string {
    const normalized = normalizeRemotePath(filePath);
    if (!normalized) {
      throw new Error(`Invalid document path: ${filePath}`);
    }
    return normalized;
  }

  /**
   * Look up an entity by its exact normalized project path (never falling back
   * to a bare basename in another folder).
   */
  private findExactEntity(
    projectInfo: ProjectInfo,
    targetPath: string
  ): { id: string; type: 'doc' | 'file' | 'folder'; name: string; path: string } | null {
    const wanted = normalizeRemotePath(targetPath);
    if (!wanted) return null;
    const root = projectInfo.rootFolder?.[0];
    if (!root) return null;

    const search = (
      folder: FolderEntry,
      prefix: string
    ): { id: string; type: 'doc' | 'file' | 'folder'; name: string; path: string } | null => {
      for (const doc of folder.docs || []) {
        const path = prefix ? `${prefix}/${doc.name}` : doc.name;
        if (path === wanted) return { id: doc._id, type: 'doc', name: doc.name, path };
      }
      for (const file of folder.fileRefs || []) {
        const path = prefix ? `${prefix}/${file.name}` : file.name;
        if (path === wanted) return { id: file._id, type: 'file', name: file.name, path };
      }
      for (const sub of folder.folders || []) {
        const path = prefix ? `${prefix}/${sub.name}` : sub.name;
        if (path === wanted) return { id: sub._id, type: 'folder', name: sub.name, path };
        const found = search(sub, path);
        if (found) return found;
      }
      return null;
    };

    return search(root, '');
  }

  private assertCanEditViaOt(path: string, tracked: boolean, level: string | undefined): void {
    if (level === undefined) return;
    if (level === 'readOnly') {
      throw new OtPermissionError(path, tracked, `access level ${level}`);
    }
    if (!tracked && level !== 'owner' && level !== 'readAndWrite') {
      throw new OtPermissionError(path, false, `access level ${level}`);
    }
  }

  private computeEditFromInput(
    before: string,
    input: DocEditInput,
    options: { baseContent?: string; requireBaseForExisting?: boolean; path?: string } = {}
  ): {
    ops: ShareJsTextOp[];
    after: string;
    mergedRemoteChanges?: boolean;
    matchCount?: number;
    replacedCount?: number;
    locations?: TextLocation[];
  } {
    if ('content' in input) {
      if (options.baseContent !== undefined) {
        const merged = merge3Way(options.baseContent, input.content, before);
        if (!merged.ok) {
          const ranges = merged.conflicts
            .map(c => (c.baseStartLine === c.baseEndLine ? `line ${c.baseStartLine}` : `lines ${c.baseStartLine}-${c.baseEndLine}`))
            .join(', ');
          throw new OtEditConflictError(
            `${options.path ?? 'document'}: concurrent edit conflict at base ${ranges} (both local and remote edited overlapping or adjacent lines); run \`olcli diff\` or \`olcli pull\` to resolve, or pass --force`
          );
        }
        return {
          ops: computeTextOps(before, merged.merged),
          after: merged.merged,
          mergedRemoteChanges: merged.hadRemoteChanges
        };
      }
      const after = normalizeLineEndings(input.content);
      if (options.requireBaseForExisting && before !== after) {
        throw new OtEditConflictError(
          `${options.path ?? 'document'}: no local base snapshot (.olcli-base/) to safely 3-way merge against remote edits; run \`olcli diff\` or \`olcli pull\` first, or pass --force to overwrite remote with local`
        );
      }
      return { ops: computeTextOps(before, after), after };
    }
    const plan = planSearchReplace(before, input.oldText, input.newText, {
      occurrence: input.occurrence,
      replaceAll: input.replaceAll
    });
    return {
      ops: plan.ops,
      after: plan.content,
      matchCount: plan.matchCount,
      replacedCount: plan.replacedCount,
      locations: plan.locations
    };
  }

  private extractHistoryOtSnapshot(joined: JoinedDocument): HistoryOtSnapshot {
    const raw = joined.ranges as { content?: unknown; trackedChanges?: unknown } | undefined;
    const content = typeof raw?.content === 'string' ? raw.content : joined.content;
    const trackedChanges = Array.isArray(raw?.trackedChanges)
      ? (raw.trackedChanges as HistoryOtTrackedRange[])
      : [];
    return { content, trackedChanges };
  }

  private visibleContentOf(joined: JoinedDocument): string {
    if (joined.type === 'history-ot') {
      return extractHistoryOtVisibleContent(this.extractHistoryOtSnapshot(joined));
    }
    return joined.content;
  }

  private resolveTrackingUserId(projectInfo: ProjectInfo): string | undefined {
    if (this.accountUserId) return this.accountUserId;
    if (this.accountEmail) {
      const wanted = this.accountEmail.toLowerCase();
      for (const user of buildUserDirectory(projectInfo).values()) {
        if (user.email?.toLowerCase() === wanted) return user.id;
      }
    }
    return undefined;
  }

  /**
   * Read an editable text document's live visible state over the collaboration
   * socket (supports both `sharejs-text-ot` and `history-ot`).
   */
  async readDoc(projectId: string, filePath: string, options: { projectInfo?: ProjectInfo } = {}): Promise<DocState> {
    const normalized = this.normalizeDocPath(filePath);
    const projectInfo = options.projectInfo ?? await this.getProjectInfo(projectId);
    const entity = this.findExactEntity(projectInfo, normalized);
    if (!entity) {
      throw new Error(`Doc not found: ${filePath}`);
    }
    if (entity.type !== 'doc') {
      throw new Error(`${entity.path} is a ${entity.type}, not an editable document`);
    }

    const session = await this.openProjectSocket(projectId);
    try {
      const joined = await this.joinDocument(session, entity.id);
      return {
        docId: entity.id,
        path: entity.path,
        content: this.visibleContentOf(joined),
        version: joined.version,
        type: joined.type,
        permissionsLevel: session.permissionsLevel
      };
    } finally {
      await this.closeProjectSocket(session);
    }
  }

  /**
   * Read a 1-based line slice of an editable text document over the live
   * collaboration socket. Leaves `readDoc` unchanged for backwards compatibility.
   */
  async readDocRange(
    projectId: string,
    filePath: string,
    options: ReadDocRangeOptions = {}
  ): Promise<DocRangeState> {
    const doc = await this.readDoc(projectId, filePath, { projectInfo: options.projectInfo });
    const sliced = sliceTextLines(doc.content, {
      startLine: options.startLine,
      endLine: options.endLine,
      maxLines: options.maxLines,
    });
    return {
      ...doc,
      content: sliced.content,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      totalLines: sliced.totalLines,
      truncated: sliced.truncated,
    };
  }

  /**
   * Extract editable UTF-8 text files from a project zip archive.
   * Skips binary files and files larger than 2 MB.
   */
  private async extractProjectTextFiles(projectId: string): Promise<ProjectTextFile[]> {
    const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
    const zipBuffer = await this.downloadProject(projectId);
    const AdmZip = (await import('adm-zip')).default;
    const zip = new AdmZip(zipBuffer);
    const files: ProjectTextFile[] = [];
    for (const entry of zip.getEntries()) {
      if (entry.isDirectory) continue;
      const buf = entry.getData();
      if (buf.length > MAX_TEXT_FILE_BYTES) continue;
      if (!isEditableTextBuffer(buf)) continue;
      files.push({
        path: normalizeRemotePath(entry.entryName),
        content: buf.toString('utf-8'),
      });
    }
    return files;
  }

  /**
   * Search across all editable text files in an Overleaf project.
   * Downloads the project archive once (single HTTP request).
   */
  async searchProject(
    projectId: string,
    query: string,
    options: ProjectSearchOptions = {}
  ): Promise<ProjectSearchResult> {
    const files = await this.extractProjectTextFiles(projectId);
    return searchProjectFiles(files, query, options);
  }

  /**
   * Extract the LaTeX section outline across `\input`/`\include`/`\subfile`
   * directives in an Overleaf project. Downloads the project archive once.
   */
  async getProjectOutline(
    projectId: string,
    options: ParseLatexOutlineOptions = {}
  ): Promise<LatexOutlineEntry[]> {
    const files = await this.extractProjectTextFiles(projectId);
    return parseLatexOutline(files, options);
  }

  /**
   * Compute the OT operations and unified diff for an edit without writing
   * anything to Overleaf. Supports both `sharejs-text-ot` and `history-ot`
   * documents. Useful for `--dry-run` previews and MCP confirmation dialogs.
   */
  async planDocEdit(
    projectId: string,
    filePath: string,
    input: DocEditInput,
    options: Pick<EditDocOptions, 'createIfMissing' | 'baseContent' | 'maxBatchBytes' | 'projectInfo'> = {}
  ): Promise<DocEditPlan> {
    const normalized = this.normalizeDocPath(filePath);
    const projectInfo = options.projectInfo ?? await this.getProjectInfo(projectId);
    const entity = this.findExactEntity(projectInfo, normalized);
    const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_OT_BATCH_BYTES;

    if (!entity) {
      if (!options.createIfMissing || !('content' in input)) {
        throw new Error(`Doc not found: ${filePath}`);
      }
      const after = normalizeLineEndings(input.content);
      const ops = computeTextOps('', after);
      const batches = chunkTextOps(ops, maxBatchBytes);
      return {
        docId: null,
        path: normalized,
        willCreate: true,
        version: null,
        type: 'sharejs-text-ot',
        changed: true,
        ops,
        batchCount: batches.length,
        before: '',
        after,
        diff: renderDocEditDiff(normalized, '', after)
      };
    }

    if (entity.type !== 'doc') {
      throw new Error(`${entity.path} is a ${entity.type}, not an editable document`);
    }

    const session = await this.openProjectSocket(projectId);
    try {
      const joined = await this.joinDocument(session, entity.id);
      if (joined.type !== 'sharejs-text-ot' && joined.type !== 'history-ot') {
        throw new OtUnsupportedFormatError(entity.path, joined.type);
      }
      const visibleBefore = this.visibleContentOf(joined);
      const computed = this.computeEditFromInput(visibleBefore, input, { baseContent: options.baseContent, path: entity.path });
      const batches = chunkTextOps(computed.ops, maxBatchBytes);
      let batchCount = batches.length;
      if (joined.type === 'history-ot' && batches.length > 0) {
        // Validate non-BMP characters, snapshot mapping, and history-ot wire byte caps upfront.
        const historyOps = buildHistoryOtOperations(this.extractHistoryOtSnapshot(joined), batches, undefined, maxBatchBytes);
        batchCount = historyOps.length;
      }
      return {
        docId: entity.id,
        path: entity.path,
        willCreate: false,
        version: joined.version,
        type: joined.type,
        permissionsLevel: session.permissionsLevel,
        changed: computed.ops.length > 0,
        ops: computed.ops,
        batchCount,
        before: visibleBefore,
        after: computed.after,
        diff: computed.ops.length > 0 ? renderDocEditDiff(entity.path, visibleBefore, computed.after) : '',
        ...(computed.mergedRemoteChanges !== undefined ? { mergedRemoteChanges: computed.mergedRemoteChanges } : {}),
        ...(computed.matchCount !== undefined ? { matchCount: computed.matchCount } : {}),
        ...(computed.replacedCount !== undefined ? { replacedCount: computed.replacedCount } : {}),
        ...(computed.locations !== undefined ? { locations: computed.locations } : {})
      };
    } finally {
      await this.closeProjectSocket(session);
    }
  }

  /**
   * Edit an Overleaf text document directly via Socket.IO `applyOtUpdate`
   * (non-upload). Supports both `sharejs-text-ot` and `history-ot` documents,
   * sending minimal OT operations so Overleaf records a normal collaborative
   * edit instead of a whole-file upload replacement.
   *
   * When `options.track` is true, submits edits as Tracked Changes suggestions
   * (`meta.tc` on `sharejs-text-ot`, per-op `tracking` on `history-ot`).
   */
  async editDoc(
    projectId: string,
    filePath: string,
    input: DocEditInput,
    options: EditDocOptions = {}
  ): Promise<DocEditResult> {
    const normalized = this.normalizeDocPath(filePath);
    const projectInfo = options.projectInfo ?? await this.getProjectInfo(projectId);
    const tracked = options.track === true;
    const maxBatchBytes = options.maxBatchBytes ?? DEFAULT_MAX_OT_BATCH_BYTES;

    const entity = this.findExactEntity(projectInfo, normalized);
    if (options.guardedDocId !== undefined && entity?.id !== options.guardedDocId) {
      throw new OtEditConflictError('Document replaced since preview. Nothing written');
    }
    let created = false;
    let docId: string;
    let resolvedPath = normalized;

    if (!entity) {
      if (options.expectedVersion !== undefined) {
        throw new OtEditConflictError(
          `${normalized} no longer exists on Overleaf (expected version ${options.expectedVersion}); nothing was written, run the command again`
        );
      }
      if (!options.createIfMissing || !('content' in input)) {
        throw new Error(`Doc not found: ${filePath}`);
      }
      const baseName = normalized.split('/').pop() || normalized;
      const dirPart = normalized.includes('/') ? normalized.split('/').slice(0, -1).join('/') : '';
      let targetFolderId: string;
      if (dirPart) {
        const tree = options.folderTree || await this.getOrLoadFolderTree(projectId);
        targetFolderId = await this.resolveFolderId(projectId, tree, dirPart);
      } else {
        targetFolderId = options.folderTree?.[''] || projectInfo.rootFolder?.[0]?._id || await this.getRootFolderId(projectId);
      }
      try {
        docId = await this.createDoc(projectId, targetFolderId, baseName);
      } catch (error) {
        if (error instanceof Error && error.message === 'Document already exists') {
          throw new OtEditConflictError(
            `${normalized}: document already exists on Overleaf (created concurrently); nothing was written, run the command again`
          );
        }
        throw error;
      }
      created = true;
    } else if (entity.type !== 'doc') {
      throw new Error(`${entity.path} is a ${entity.type}, not an editable document`);
    } else {
      docId = entity.id;
      resolvedPath = entity.path;
    }

    const session = await this.openProjectSocket(projectId);
    try {
      const joined = await this.joinDocument(session, docId);
      if (joined.type !== 'sharejs-text-ot' && joined.type !== 'history-ot') {
        throw new OtUnsupportedFormatError(resolvedPath, joined.type);
      }
      if (!created && options.expectedVersion !== undefined && joined.version !== options.expectedVersion) {
        throw new OtEditConflictError(
          `${resolvedPath} changed since the preview (version ${options.expectedVersion} -> ${joined.version}); nothing was written, run the command again`
        );
      }

      const visibleBefore = this.visibleContentOf(joined);
      const computed = this.computeEditFromInput(visibleBefore, input, {
        baseContent: created ? undefined : options.baseContent,
        requireBaseForExisting: !created && options.requireBaseForExisting === true,
        path: resolvedPath
      });
      if (computed.ops.length === 0) {
        return {
          docId,
          path: resolvedPath,
          docType: joined.type,
          versionBefore: joined.version,
          versionAfter: joined.version,
          created,
          changed: false,
          opCount: 0,
          batchCount: 0,
          tracked,
          mode: 'ot',
          ...(computed.mergedRemoteChanges !== undefined ? { mergedRemoteChanges: computed.mergedRemoteChanges } : {}),
          finalContent: computed.after,
          ...(computed.matchCount !== undefined ? { matchCount: computed.matchCount } : {}),
          ...(computed.replacedCount !== undefined ? { replacedCount: computed.replacedCount } : {})
        };
      }

      this.assertCanEditViaOt(resolvedPath, tracked, session.permissionsLevel);

      const batches = chunkTextOps(computed.ops, maxBatchBytes);
      // In-memory self-check: confirm chunking preserved exact sequential offsets.
      let chunkCheck = visibleBefore;
      for (const batch of batches) {
        chunkCheck = applyTextOps(chunkCheck, batch);
      }
      if (chunkCheck !== computed.after) {
        throw new Error('Internal error: chunked OT batches did not reproduce target content');
      }

      let version = joined.version;
      let concurrentEditObserved = this.hasConcurrentOpAfterJoin(session, docId, joined);
      let sentBatchCount = batches.length;

      if (options.guardedDocId !== undefined && (concurrentEditObserved || batches.length !== 1)) {
        throw new OtEditConflictError('Concurrent change or multiple batches. Nothing written');
      }

      if (joined.type === 'history-ot') {
        let tracking: { userId: string; ts: string } | undefined;
        if (tracked) {
          const userId = this.resolveTrackingUserId(projectInfo);
          if (!userId) {
            throw new Error(
              `${resolvedPath}: tracked edits on history-ot docs require the signed-in user id (ol-user_id); sign in again or omit --track`
            );
          }
          tracking = { userId, ts: new Date().toISOString() };
        }
        const historyOps = buildHistoryOtOperations(this.extractHistoryOtSnapshot(joined), batches, tracking, maxBatchBytes);
        if (options.guardedDocId !== undefined && historyOps.length !== 1) {
          throw new OtEditConflictError('Tracked edit requires multiple batches. Nothing written');
        }
        sentBatchCount = historyOps.length;
        if (historyOps.length > 1 && concurrentEditObserved) {
          throw new OtEditConflictError(
            `${resolvedPath}: a collaborator edited this document right after joining; aborted multi-batch edit before writing anything — run the command again`
          );
        }
        const realSocket = this.socketRpc === OverleafClient.prototype.socketRpc;
        for (let idx = 0; idx < historyOps.length; idx++) {
          const ack = await this.sendOtUpdate(session, docId, {
            doc: docId,
            op: [historyOps[idx]],
            v: version
          });
          let batchConcurrent = ack.sawConcurrentOp || ack.appliedVersion !== version;
          // Overleaf's HistoryOTUpdateManager does not mutate update.v on rebase,
          // so between multi-batch history-ot chunks we re-join on the same socket
          // to confirm the authoritative server version matches `version + 1`.
          if (!batchConcurrent && idx < historyOps.length - 1 && realSocket) {
            const midCheck = await this.joinDocument(session, docId);
            if (midCheck.version !== version + 1 || this.hasConcurrentOpAfterJoin(session, docId, midCheck)) {
              batchConcurrent = true;
            }
          }
          if (batchConcurrent) {
            concurrentEditObserved = true;
            if (idx < historyOps.length - 1) {
              throw new OtEditConflictError(
                `${resolvedPath}: a collaborator edited this document while batch ${idx + 1}/${historyOps.length} was being applied; stopped before sending remaining chunks to prevent offset drift — run \`olcli diff\` before retrying`
              );
            }
          }
          version = ack.appliedVersion + 1;
        }
      } else {
        if (batches.length > 1 && concurrentEditObserved) {
          throw new OtEditConflictError(
            `${resolvedPath}: a collaborator edited this document right after joining; aborted multi-batch edit before writing anything — run the command again`
          );
        }
        for (let idx = 0; idx < batches.length; idx++) {
          const tc = tracked ? generateIdSeed() : undefined;
          const ack = await this.sendOtUpdate(session, docId, {
            doc: docId,
            op: batches[idx],
            v: version,
            ...(tc ? { meta: { tc } } : {})
          });
          if (ack.sawConcurrentOp || ack.appliedVersion !== version) {
            concurrentEditObserved = true;
            if (idx < batches.length - 1) {
              throw new OtEditConflictError(
                `${resolvedPath}: a collaborator edited this document while batch ${idx + 1}/${batches.length} was being applied; stopped before sending remaining chunks to prevent offset drift — run \`olcli diff\` before retrying`
              );
            }
          }
          version = ack.appliedVersion + 1;
        }
      }

      let finalContent = computed.after;
      let finalVersion = version;
      let mergedRemoteChanges = computed.mergedRemoteChanges;

      // Re-join after writing whenever verification is requested OR a collaborator
      // edited concurrently in flight, so `finalContent` and `versionAfter` reflect
      // the true server-merged document (never clobbering `.olcli-base/`).
      const shouldRejoin = options.verify || (concurrentEditObserved && this.socketRpc === OverleafClient.prototype.socketRpc);
      if (shouldRejoin) {
        const readBack = await this.joinDocument(session, docId);
        const actualVisible = this.visibleContentOf(readBack);
        if (options.verify && !concurrentEditObserved && actualVisible !== computed.after) {
          throw new OtEditConflictError(
            `${resolvedPath}: post-write verification mismatch (expected ${computed.after.length} chars, remote has ${actualVisible.length} chars at v${readBack.version})`
          );
        }
        if (options.guardedDocId !== undefined && tracked) {
          // Reconstruct the text with all suggestions removed, in memory.
          // A successful text write alone is not proof that tracking worked.
          const original = (doc: JoinedDocument) => {
            const { changes, visibleContent } = this.docTrackedChanges(doc);
            return planRejection(visibleContent, changes).content;
          };
          if (original(joined) !== original(readBack)) {
            throw new OtEditConflictError('Tracking verification failed. The edit may have landed. Inspect before proceeding');
          }
        }
        finalContent = actualVisible;
        finalVersion = readBack.version;
        if (actualVisible !== computed.after) {
          mergedRemoteChanges = true;
        }
      }

      return {
        docId,
        path: resolvedPath,
        docType: joined.type,
        versionBefore: joined.version,
        versionAfter: finalVersion,
        created,
        changed: true,
        opCount: computed.ops.length,
        batchCount: sentBatchCount,
        tracked,
        mode: 'ot',
        ...(mergedRemoteChanges !== undefined ? { mergedRemoteChanges } : {}),
        ...(concurrentEditObserved ? { concurrentRemoteEdit: true } : {}),
        finalContent,
        ...(computed.matchCount !== undefined ? { matchCount: computed.matchCount } : {}),
        ...(computed.replacedCount !== undefined ? { replacedCount: computed.replacedCount } : {})
      };
    } finally {
      await this.closeProjectSocket(session);
    }
  }

  /**
   * Push a local file buffer using OT (`applyOtUpdate`) whenever it is an
   * editable text document (`sharejs-text-ot` or `history-ot`), avoiding
   * Overleaf's `/upload` endpoint.
   *
   * Binary files, existing stored non-doc files, or unknown OT formats either
   * fall back to `uploadFile()` (default, reporting `mode: 'upload'` and the
   * exact `reason`) or throw when `fallbackToUpload` is `false`.
   */
  async pushFileOt(
    projectId: string,
    filePath: string,
    content: Buffer,
    options: PushFileOtOptions = {}
  ): Promise<PushFileOtResult> {
    const normalized = this.normalizeDocPath(filePath);
    const fallback = options.fallbackToUpload !== false;

    if (!isEditableTextBuffer(content)) {
      if (!fallback) {
        throw new Error(`${normalized} is a binary file and cannot be edited via OT`);
      }
      const res = await this.uploadFile(projectId, options.rootFolderId ?? null, normalized, content, options.folderTree);
      return { mode: 'upload', path: normalized, reason: 'binary', ...res };
    }

    const projectInfo = options.projectInfo ?? await this.getProjectInfo(projectId);
    const existing = this.findExactEntity(projectInfo, normalized);

    if (existing && existing.type === 'file') {
      if (!fallback) {
        throw new Error(`${normalized} is a stored file on Overleaf, not an editable document`);
      }
      const res = await this.uploadFile(projectId, options.rootFolderId ?? null, normalized, content, options.folderTree);
      return { mode: 'upload', path: normalized, reason: 'stored-file', ...res };
    }

    const text = content.toString('utf-8');
    try {
      return await this.editDoc(
        projectId,
        normalized,
        { content: text },
        {
          track: options.track,
          createIfMissing: true,
          baseContent: options.baseContent,
          requireBaseForExisting: options.requireBaseForExisting,
          expectedVersion: options.expectedVersion,
          maxBatchBytes: options.maxBatchBytes,
          projectInfo,
          folderTree: options.folderTree
        }
      );
    } catch (error) {
      if (error instanceof OtUnsupportedFormatError && fallback) {
        const res = await this.uploadFile(projectId, options.rootFolderId ?? null, normalized, content, options.folderTree);
        return { mode: 'upload', path: normalized, reason: 'unsupported-ot', ...res };
      }
      throw error;
    }
  }

  async resolveComment(projectId: string, threadId: string): Promise<ProjectComment> {
    const comment = await this.findComment(projectId, threadId);

    const response = await this.httpRequest(
      `${this.baseUrl}/project/${projectId}/doc/${comment.docId}/thread/${threadId}/resolve`,
      {
        method: 'POST',
        headers: this.getHeaders(true),
        body: '',
        expect: 'text'
      }
    );

    if (!response.ok) {
      throw httpError('Failed to resolve comment', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    return comment;
  }

  async reopenComment(projectId: string, threadId: string): Promise<ProjectComment> {
    const comment = await this.findComment(projectId, threadId);

    const response = await this.httpRequest(
      `${this.baseUrl}/project/${projectId}/doc/${comment.docId}/thread/${threadId}/reopen`,
      {
        method: 'POST',
        headers: this.getHeaders(true),
        body: '',
        expect: 'text'
      }
    );

    if (!response.ok) {
      throw httpError('Failed to reopen comment', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    return comment;
  }

  async deleteComment(projectId: string, threadId: string): Promise<ProjectComment> {
    const comment = await this.findComment(projectId, threadId);

    const response = await this.httpRequest(
      `${this.baseUrl}/project/${projectId}/doc/${comment.docId}/thread/${threadId}`,
      {
        method: 'DELETE',
        headers: this.getHeaders(true),
        body: '',
        expect: 'text'
      }
    );

    if (!response.ok) {
      throw httpError('Failed to delete comment', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    return comment;
  }

  private async findComment(projectId: string, threadId: string): Promise<ProjectComment> {
    const comments = await this.listComments(projectId);
    const comment = comments.find(item => item.threadId === threadId);
    if (!comment) {
      throw new Error(`Comment thread not found: ${threadId}`);
    }
    return comment;
  }

  private resolveCommentSelection(doc: JoinedDocument, options: AddCommentOptions): { position: number; selectedText: string } {
    if (options.selectedText) {
      const occurrence = options.occurrence || 1;
      let fromIndex = 0;
      let position = -1;
      for (let index = 0; index < occurrence; index++) {
        position = doc.content.indexOf(options.selectedText, fromIndex);
        if (position === -1) break;
        fromIndex = position + options.selectedText.length;
      }
      if (position === -1) {
        throw new Error(`Selected text not found in ${options.filePath}`);
      }
      return { position, selectedText: options.selectedText };
    }

    let position = options.position;
    if (position == null) {
      if (options.line == null || options.column == null) {
        throw new Error('Add comment requires either --text, --position, or both --line and --column');
      }

      const lines = doc.content.split('\n');
      if (options.line < 1 || options.line > lines.length) {
        throw new Error(`Line out of range: ${options.line}`);
      }
      if (options.column < 1 || options.column > lines[options.line - 1].length + 1) {
        throw new Error(`Column out of range: ${options.column}`);
      }

      position = lines.slice(0, options.line - 1).reduce((sum, line) => sum + line.length + 1, 0) + options.column - 1;
    }

    const length = options.length || 1;
    if (position < 0 || position + length > doc.content.length) {
      throw new Error('Comment selection is outside the document');
    }

    return {
      position,
      selectedText: doc.content.slice(position, position + length)
    };
  }

  async addComment(projectId: string, options: AddCommentOptions): Promise<ProjectComment> {
    const projectInfo = await this.getProjectInfo(projectId);
    const docs = this.collectProjectDocs(projectInfo);
    const normalizedPath = options.filePath.replace(/^\//, '');
    const doc = docs.find(item => item.path === normalizedPath || item.path.replace(/^\//, '') === normalizedPath);
    if (!doc) {
      throw new Error(`Doc not found: ${options.filePath}`);
    }

    const session = await this.openProjectSocket(projectId);
    try {
      const joinedDoc = await this.joinDocument(session, doc.id);
      const selection = this.resolveCommentSelection(joinedDoc, options);
      const threadId = this.generateCommentThreadId();

      await this.postCommentMessage(projectId, threadId, options.content);

      const op = joinedDoc.type === 'history-ot'
        ? {
            commentId: threadId,
            ranges: [{ pos: selection.position, length: selection.selectedText.length }]
          }
        : {
            c: selection.selectedText,
            p: selection.position,
            t: threadId
          };

      await this.socketRpc(session, 'applyOtUpdate', [doc.id, {
        doc: doc.id,
        op: [op],
        v: joinedDoc.version
      }]);

      const location = this.positionToLineColumn(joinedDoc.content, selection.position);
      return {
        threadId,
        docId: doc.id,
        path: doc.path,
        position: selection.position,
        line: location.line,
        column: location.column,
        selectedText: selection.selectedText,
        resolved: false,
        messages: []
      };
    } finally {
      await this.closeProjectSocket(session);
    }
  }

  async postCommentMessage(projectId: string, threadId: string, content: string): Promise<CommentMessage | null> {
    const response = await this.httpRequest(`${this.baseUrl}/project/${projectId}/thread/${threadId}/messages`, {
      method: 'POST',
      headers: this.getHeaders(true),
      body: JSON.stringify({ content }),
      expect: 'text'
    });

    if (!response.ok) {
      throw httpError('Failed to post comment message', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);
    if (!response.body) return null;
    try {
      return JSON.parse(response.body as string) as CommentMessage;
    } catch {
      return null;
    }
  }

  /**
   * Compile project and get all output files
   */
  async compileWithOutputs(projectId: string, resourcePath?: string): Promise<{
    status: 'success' | 'failure' | 'error';
    pdfUrl?: string;
    outputFiles: { path: string; type: string; url: string }[];
    /** Set when compilation failed and a specific root document was requested. */
    failureHint?: string;
  }> {
    const response = await this.httpRequest(this.compileUrl(projectId), {
      method: 'POST',
      headers: this.getHeaders(true),
      body: this.buildCompileRequestBody(resourcePath),
      expect: 'json'
    });

    if (!response.ok) {
      throw httpError('Failed to compile project', response.status);
    }

    this.applySetCookieHeaders(response.headers['set-cookie'] as string[] | undefined);

    const data = response.body as any;
    // Prefer 'output.pdf' (the main compile output) over any other PDF.
    // See #26 — projects with figure PDFs could return the wrong file.
    const pdfFile = data.outputFiles?.find((f: any) => f.path === 'output.pdf')
      || data.outputFiles?.find((f: any) => f.type === 'pdf');

    // Overleaf's CDN requires ?clsiserverid=<id> for build-output downloads.
    // Without it every output (pdf/log/bbl/...) 404s. See issue #22.
    const qs = data.clsiServerId ? `?clsiserverid=${encodeURIComponent(data.clsiServerId)}` : '';
    return {
      status: data.status,
      pdfUrl: pdfFile ? `${this.baseUrl}${pdfFile.url}${qs}` : undefined,
      outputFiles: (data.outputFiles || []).map((f: any) => ({
        path: f.path,
        type: f.type,
        url: `${this.baseUrl}${f.url}${qs}`
      })),
      failureHint: data.status !== 'success' && resourcePath ? RESOURCE_PATH_FAILURE_HINT : undefined
    };
  }

  /**
   * Compile project, fetch the LaTeX `.log` output (when available), and return
   * structured errors and warnings alongside status, PDF URL, and output files.
   */
  async compileWithDiagnostics(projectId: string, resourcePath?: string): Promise<CompileDiagnosticsResult> {
    const compiled = await this.compileWithOutputs(projectId, resourcePath);
    const logFile = compiled.outputFiles.find((f) => f.path === 'output.log')
      || compiled.outputFiles.find((f) => f.type === 'log')
      || compiled.outputFiles.find((f) => f.path.toLowerCase().endsWith('.log'));

    let errors: LatexDiagnostic[] = [];
    let warnings: LatexDiagnostic[] = [];
    if (logFile) {
      try {
        const logBuf = await this.downloadOutputFile(logFile.url);
        const parsed = parseLatexLog(logBuf.toString('utf-8'));
        errors = parsed.errors;
        warnings = parsed.warnings;
      } catch {
        // Gracefully return empty diagnostics if log download fails
      }
    }

    return {
      status: compiled.status,
      ...(compiled.pdfUrl ? { pdfUrl: compiled.pdfUrl } : {}),
      outputFiles: compiled.outputFiles,
      errors,
      warnings,
      ...(logFile ? { logUrl: logFile.url } : {}),
      ...(compiled.failureHint ? { failureHint: compiled.failureHint } : {}),
    };
  }

  /**
   * Download a compile output file (logs, bbl, aux, etc.)
   */
  async downloadOutputFile(url: string, timeoutMs?: number): Promise<Buffer> {
    return this.downloadBuffer(url, timeoutMs);
  }
}
