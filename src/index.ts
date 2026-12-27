/**
 * @aloth/olcli — Programmatic API
 *
 * Re-exports the public surface of OverleafClient and all associated
 * interfaces/types so consumers can import directly from the package root.
 *
 * @example
 * ```ts
 * import { OverleafClient } from '@aloth/olcli';
 *
 * const client = await OverleafClient.fromSessionCookie(cookie);
 * const projects = await client.listProjects();
 * ```
 */

// Core client class + all public interfaces/types
export {
  OverleafClient,
  // Interfaces
  type Project,
  type ListProjectsOptions,
  type ProjectInfo,
  type ProjectTemplate,
  type CreateProjectOptions,
  type CreatedProject,
  type ProjectHistoryUpdate,
  type ProjectHistoryOperation,
  type ListHistoryOptions,
  type FolderEntry,
  type DocEntry,
  type FileEntry,
  type CommentMessage,
  type ProjectComment,
  type CommentContext,
  type ListCommentsOptions,
  resolveCommentConcurrency,
  DEFAULT_COMMENT_CONCURRENCY,
  MAX_COMMENT_CONCURRENCY,
  type AddCommentOptions,
  type SuggestionEdit,
  type SuggestionResult,
  SuggestionPermissionError,
  type SuggestionPlan,
  type SuggestionOutcome,
  type DocState,
  type ReadDocRangeOptions,
  type DocRangeState,
  type CompileDiagnosticsResult,
  type DocEditInput,
  type EditDocOptions,
  type DocEditPlan,
  type DocEditResult,
  type PushFileOtOptions,
  type PushFileOtResult,
  OtEditConflictError,
  OtPermissionError,
  OtUnsupportedFormatError,
  type TrackedChange,
  type ListTrackedChangesOptions,
  type ProjectReview,
  type RejectionPlan,
  type RejectionDocPlan,
  type AcceptancePlan,
  type AcceptanceDocPlan,
  RejectConflictError,
  type Credentials,
  type SessionCookiePair,
  // Type aliases
  type CommentStatus,
} from './client.js';

// Password sign-in refused because the instance requires a captcha
export { CaptchaRequiredError } from './errors.js';

// Tracked changes: kinds, authors and the ShareJS op format
export {
  type TrackedChangeKind,
  type TrackedChangeAuthor,
  type ShareJsTextOp
} from './tracked-changes.js';

// Pure OT text-editing helpers (sharejs-text-ot and history-ot)
export {
  DEFAULT_MAX_OT_BATCH_BYTES,
  computeTextOps,
  chunkTextOps,
  planSearchReplace,
  normalizeLineEndings,
  isEditableTextBuffer,
  renderDocEditDiff,
  offsetToLineColumn,
  containsNonBmpChars,
  extractHistoryOtDeletedRanges,
  extractHistoryOtVisibleContent,
  applyHistoryOtTextOperation,
  buildHistoryOtOperations,
  merge3Way,
  type MergeConflict,
  type ThreeWayMergeResult,
  type HistoryOtTrackingProps,
  type HistoryOtScanOp,
  type HistoryOtTextOperation,
  type HistoryOtTrackedRange,
  type HistoryOtSnapshot,
  type SearchReplaceOptions,
  type SearchReplacePlan,
  type TextLocation
} from './ot-edit.js';

// Configuration utilities
export {
  getBaseUrl,
  setBaseUrl,
  getSessionCookieName,
  setSessionCookieName,
  getSessionCookie,
  setSessionCookie,
  getTimeout,
  setTimeout,
  getPasswordCredentials,
  setPasswordCredentials,
  clearPasswordCredentials,
  type PasswordCredentials,
  getCsrf,
  setCsrf,
  getLastProject,
  setLastProject,
  clearConfig,
  getConfigPath,
  saveOlAuth,
} from './config.js';

// Ignore subsystem
export {
  DEFAULT_IGNORE_PATTERNS,
  loadIgnore,
  shouldIgnore,
  buildTexSiblingSet,
  type IgnoreContext,
  type LoadIgnoreOptions,
} from './ignore.js';

// LaTeX diagnostics, line slicing, section outline, and project search
export {
  parseLatexLog,
  sliceTextLines,
  parseLatexOutline,
  searchProjectFiles,
  type LatexDiagnostic,
  type LatexLogDiagnostics,
  type SliceTextLinesOptions,
  type TextSliceResult,
  type ProjectTextFile,
  type LatexOutlineEntry,
  type ParseLatexOutlineOptions,
  type ProjectSearchOptions,
  type ProjectSearchMatch,
  type ProjectSearchResult,
} from './latex-diagnostics.js';
