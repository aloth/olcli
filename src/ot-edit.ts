/**
 * Pure Operational Transformation (OT) text-editing helpers for Overleaf's
 * `sharejs-text-ot` documents.
 *
 * Everything here is pure data-in / data-out with no network calls, so it can
 * be unit-tested directly and reused across `OverleafClient`, the CLI, and the
 * MCP server.
 */

import { createTwoFilesPatch, diffLines, diffWordsWithSpace } from 'diff';
import { isBinary } from './diff.js';
import { applyTextOps, type ShareJsTextOp } from './tracked-changes.js';

/**
 * Default serialized payload cap per `applyOtUpdate` batch.
 * Overleaf's Socket.IO 0.9 `xhr-polling` endpoint drops sessions (`7:::1+0`)
 * when a single POST exceeds ~16 KiB, so 8 KiB leaves generous headroom for
 * JSON escaping and Socket.IO framing.
 */
export const DEFAULT_MAX_OT_BATCH_BYTES = 8 * 1024;

/** Maximum combined length of a changed hunk where `diffWordsWithSpace` is run. */
const MAX_WORD_DIFF = 4000;

/** Multi-line changes larger than this are isolated into line hunks before word-level diffing. */
const MULTILINE_HUNK_THRESHOLD = 2000;

const ASCII_WORD_RE = /[A-Za-z0-9_]/;

/** Thrown when the remote doc changed between preview and apply. */
export class OtEditConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtEditConflictError';
  }
}

/** Thrown when OT editing is requested on a document format not yet supported (e.g. `history-ot`). */
export class OtUnsupportedFormatError extends Error {
  readonly docType: string;

  constructor(path: string, docType: string) {
    super(`${path}: OT text editing is not supported for ${docType} docs yet`);
    this.name = 'OtUnsupportedFormatError';
    this.docType = docType;
  }
}

/** Thrown when the signed-in account lacks permission for the requested OT edit. */
export class OtPermissionError extends Error {
  constructor(path: string, tracked: boolean, detail?: string) {
    const needed = tracked ? 'review or edit' : 'edit';
    super(`${path}: this account needs ${needed} access to edit the document via OT${detail ? ` (${detail})` : ''}`);
    this.name = 'OtPermissionError';
  }
}

/**
 * Normalize line endings to `\n`. Overleaf represents editable docs as arrays
 * of lines joined with `\n`, so sending `\r\n` over OT introduces stray `\r`
 * characters and mismatches remote lines.
 */
export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Determine whether a local file buffer is valid UTF-8 text suitable for
 * editing as an Overleaf doc rather than uploading as a binary file.
 */
export function isEditableTextBuffer(buffer: Buffer): boolean {
  if (isBinary(buffer)) return false;
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
    return true;
  } catch {
    return false;
  }
}

/** Length of the shared prefix between two strings (UTF-16 code units). */
function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let i = 0;
  while (i < max && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return i;
}

/** Length of the shared suffix between two strings without overlapping `prefixLen`. */
function commonSuffixLength(a: string, b: string, prefixLen: number): number {
  const max = Math.min(a.length, b.length) - prefixLen;
  let i = 0;
  while (i < max && a.charCodeAt(a.length - 1 - i) === b.charCodeAt(b.length - 1 - i)) i++;
  return i;
}

/** Trim common prefix/suffix, snapping replacements to ASCII word boundaries so words are not split mid-word. */
function trimCommonBounds(a: string, b: string): { prefix: number; suffix: number; oldMid: string; newMid: string } {
  let prefix = commonPrefixLength(a, b);
  // Never split a UTF-16 surrogate pair across the prefix boundary.
  if (prefix > 0 && a.charCodeAt(prefix - 1) >= 0xd800 && a.charCodeAt(prefix - 1) <= 0xdbff) {
    prefix--;
  }
  let suffix = commonSuffixLength(a, b, prefix);
  // Never split a UTF-16 surrogate pair across the suffix boundary.
  if (suffix > 0 && a.charCodeAt(a.length - suffix) >= 0xdc00 && a.charCodeAt(a.length - suffix) <= 0xdfff) {
    suffix--;
  }
  let oldMid = a.slice(prefix, a.length - suffix);
  let newMid = b.slice(prefix, b.length - suffix);

  // Only snap on actual replacements (both sides non-empty); keep pure inserts/deletes exact (e.g. "cat" -> "cats").
  if (oldMid.length > 0 && newMid.length > 0) {
    while (
      prefix > 0
      && ASCII_WORD_RE.test(a[prefix - 1])
      && ((prefix < a.length && ASCII_WORD_RE.test(a[prefix])) || (prefix < b.length && ASCII_WORD_RE.test(b[prefix])))
    ) {
      prefix--;
    }
    while (
      suffix > 0
      && ASCII_WORD_RE.test(a[a.length - suffix])
      && ((a.length - suffix > prefix && ASCII_WORD_RE.test(a[a.length - suffix - 1]))
        || (b.length - suffix > prefix && ASCII_WORD_RE.test(b[b.length - suffix - 1])))
    ) {
      suffix--;
    }
    oldMid = a.slice(prefix, a.length - suffix);
    newMid = b.slice(prefix, b.length - suffix);
  }

  return { prefix, suffix, oldMid, newMid };
}

/**
 * Emit minimal ShareJS ops for a single differing span (`oldSpan` -> `newSpan`)
 * starting at `baseOffset` in the current document. Returns the new cursor
 * position after `newSpan`.
 */
function emitSpanOps(ops: ShareJsTextOp[], baseOffset: number, oldSpan: string, newSpan: string): number {
  if (oldSpan === newSpan) return baseOffset + newSpan.length;

  const { prefix, oldMid, newMid } = trimCommonBounds(oldSpan, newSpan);
  const start = baseOffset + prefix;

  if (oldMid.length === 0) {
    if (newMid.length > 0) ops.push({ p: start, i: newMid });
    return baseOffset + newSpan.length;
  }
  if (newMid.length === 0) {
    ops.push({ p: start, d: oldMid });
    return baseOffset + newSpan.length;
  }

  const combined = oldMid.length + newMid.length;
  if (combined <= MAX_WORD_DIFF) {
    let cursor = start;
    for (const part of diffWordsWithSpace(oldMid, newMid)) {
      if (part.removed) {
        ops.push({ p: cursor, d: part.value });
      } else if (part.added) {
        ops.push({ p: cursor, i: part.value });
        cursor += part.value.length;
      } else {
        cursor += part.value.length;
      }
    }
    return baseOffset + newSpan.length;
  }

  // Very large completely-replaced span: delete then insert cleanly.
  ops.push({ p: start, d: oldMid });
  ops.push({ p: start, i: newMid });
  return baseOffset + newSpan.length;
}

/**
 * Compute sequential ShareJS text ops transforming `before` into `after`.
 *
 * Uses word-boundary-safe prefix/suffix trimming first, then line-level diffing
 * for large spans and word-level refinement inside each changed hunk, keeping
 * both performance fast on large LaTeX files and OT diffs / Tracked Changes
 * clean and readable.
 *
 * Self-checks with `applyTextOps(before, ops) === after` so invalid offsets can
 * never be emitted.
 */
export function computeTextOps(before: string, after: string): ShareJsTextOp[] {
  if (before === after) return [];

  const { prefix, oldMid, newMid } = trimCommonBounds(before, after);

  const ops: ShareJsTextOp[] = [];

  if (oldMid.length === 0) {
    ops.push({ p: prefix, i: newMid });
  } else if (newMid.length === 0) {
    ops.push({ p: prefix, d: oldMid });
  } else if (oldMid.length + newMid.length <= MULTILINE_HUNK_THRESHOLD || (!oldMid.includes('\n') && !newMid.includes('\n'))) {
    emitSpanOps(ops, prefix, oldMid, newMid);
  } else {
    // Isolate changed line hunks first so multi-section edits in large .tex
    // files remain O(N) while still refining each hunk at char/word level.
    const lineChanges = diffLines(oldMid, newMid);
    let cursor = prefix;
    let idx = 0;
    while (idx < lineChanges.length) {
      const current = lineChanges[idx];
      if (!current.added && !current.removed) {
        cursor += current.value.length;
        idx++;
        continue;
      }

      let removed = '';
      let added = '';
      while (idx < lineChanges.length && (lineChanges[idx].added || lineChanges[idx].removed)) {
        if (lineChanges[idx].removed) removed += lineChanges[idx].value;
        else if (lineChanges[idx].added) added += lineChanges[idx].value;
        idx++;
      }

      cursor = emitSpanOps(ops, cursor, removed, added);
    }
  }

  // Merge adjacent same-kind ops at the same cursor (rare, keeps payloads tight)
  const compacted: ShareJsTextOp[] = [];
  for (const op of ops) {
    const prev = compacted[compacted.length - 1];
    if (prev && typeof prev.i === 'string' && typeof op.i === 'string' && op.p === prev.p + prev.i.length) {
      prev.i += op.i;
    } else if (prev && typeof prev.d === 'string' && typeof op.d === 'string' && op.p === prev.p) {
      prev.d += op.d;
    } else {
      compacted.push({ ...op });
    }
  }

  const applied = applyTextOps(before, compacted);
  if (applied !== after) {
    throw new Error('Internal error: computed OT ops did not reproduce target content');
  }

  return compacted;
}

/** Compute the JSON wire byte length when non-ASCII code units are escaped as `\uXXXX`. */
function wireJsonBytes(text: string): number {
  const escaped = JSON.stringify(text).replace(/[\u0080-\uffff]/g, () => '\\u0000');
  return Buffer.byteLength(escaped, 'utf-8');
}

/**
 * Split a string into wire-byte-bounded slices without splitting a UTF-16
 * surrogate pair across chunks. Uses `\uXXXX`-escaped JSON length for non-ASCII
 * code units so Socket.IO 0.9 ASCII-escaped POST packets stay strictly within cap.
 */
function splitByWireBytes(text: string, maxBytes: number): string[] {
  if (wireJsonBytes(text) <= maxBytes) return [text];

  const chunks: string[] = [];
  let start = 0;
  while (start < text.length) {
    let end = start;
    let bytes = 2; // quotes
    while (end < text.length) {
      const code = text.codePointAt(end)!;
      const charLen = code > 0xffff ? 2 : 1;
      let charBytes: number;
      if (code > 0x7f) {
        charBytes = charLen * 6; // \uXXXX per UTF-16 code unit
      } else if (code === 0x22 || code === 0x5c || code === 0x0a || code === 0x0d || code === 0x09) {
        charBytes = 2;
      } else if (code < 0x20) {
        charBytes = 6;
      } else {
        charBytes = 1;
      }
      if (bytes + charBytes > maxBytes && end > start) break;
      bytes += charBytes;
      end += charLen;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

/**
 * Split a ShareJS op list into sequential `applyOtUpdate` batches whose ASCII-
 * escaped JSON payload stays under `maxBytes`, avoiding Overleaf's `xhr-polling`
 * packet-size disconnect on big edits or newly populated files.
 */
export function chunkTextOps(ops: ShareJsTextOp[], maxBytes = DEFAULT_MAX_OT_BATCH_BYTES): ShareJsTextOp[][] {
  if (ops.length === 0) return [];
  const safeLimit = Math.max(256, maxBytes);
  const textLimit = Math.max(128, Math.floor(safeLimit * 0.75));

  // First break any single oversized insert/delete component into smaller valid ops.
  const atomic: ShareJsTextOp[] = [];
  for (const op of ops) {
    if (typeof op.i === 'string' && wireJsonBytes(op.i) > textLimit) {
      let pos = op.p;
      for (const slice of splitByWireBytes(op.i, textLimit)) {
        atomic.push({ p: pos, i: slice, ...(op.u ? { u: true } : {}) });
        pos += slice.length;
      }
    } else if (typeof op.d === 'string' && wireJsonBytes(op.d) > textLimit) {
      // Deleting chunks sequentially from the same start offset removes the full span in order.
      for (const slice of splitByWireBytes(op.d, textLimit)) {
        atomic.push({ p: op.p, d: slice, ...(op.u ? { u: true } : {}) });
      }
    } else {
      atomic.push(op);
    }
  }

  const batches: ShareJsTextOp[][] = [];
  let current: ShareJsTextOp[] = [];
  let currentBytes = 2; // "[]"

  for (const op of atomic) {
    const raw = JSON.stringify(op).replace(/[\u0080-\uffff]/g, () => '\\u0000');
    const opBytes = Buffer.byteLength(raw, 'utf-8') + 1;
    if (current.length > 0 && currentBytes + opBytes > safeLimit) {
      batches.push(current);
      current = [];
      currentBytes = 2;
    }
    current.push(op);
    currentBytes += opBytes;
  }
  if (current.length > 0) batches.push(current);

  return batches;
}

export interface TextLocation {
  position: number;
  line: number;
  column: number;
}

export function offsetToLineColumn(content: string, position: number): TextLocation {
  const prefix = content.slice(0, position);
  const lines = prefix.split('\n');
  return {
    position,
    line: lines.length,
    column: lines[lines.length - 1].length + 1
  };
}

export interface SearchReplaceOptions {
  /** 1-based occurrence to replace when `oldText` appears multiple times. */
  occurrence?: number;
  /** Replace every non-overlapping match of `oldText`. */
  replaceAll?: boolean;
}

export interface SearchReplacePlan {
  ops: ShareJsTextOp[];
  content: string;
  changed: boolean;
  matchCount: number;
  replacedCount: number;
  locations: TextLocation[];
}

/** Preserve the standard selector advice while allowing restricted callers to omit it. */
export class AmbiguousMatchError extends Error {
  constructor(readonly detail: string) {
    super(`${detail}; provide more context, pass occurrence, or use replaceAll`);
  }
}

/**
 * Plan a surgical find-and-replace over `content`, returning exact ShareJS ops.
 *
 * Requires a unique match unless `occurrence` or `replaceAll` is specified, and
 * reports line:column locations when a match is ambiguous so callers can
 * narrow it down safely.
 */
export function planSearchReplace(
  content: string,
  oldText: string,
  newText: string,
  options: SearchReplaceOptions = {}
): SearchReplacePlan {
  const needle = normalizeLineEndings(oldText);
  const replacement = normalizeLineEndings(newText);

  if (needle.length === 0) {
    throw new Error('oldText must not be empty');
  }
  if (options.replaceAll && options.occurrence !== undefined) {
    throw new Error('Cannot combine occurrence with replaceAll');
  }
  if (options.occurrence !== undefined && (!Number.isInteger(options.occurrence) || options.occurrence < 1)) {
    throw new Error(`occurrence must be a positive integer (got ${options.occurrence})`);
  }

  const matches: number[] = [];
  let from = 0;
  while (from <= content.length) {
    const at = content.indexOf(needle, from);
    if (at === -1) break;
    matches.push(at);
    from = at + needle.length;
  }

  if (matches.length === 0) {
    throw new Error('Target text not found in document');
  }

  let selected: number[];
  if (options.replaceAll) {
    selected = matches;
  } else if (options.occurrence !== undefined) {
    if (options.occurrence > matches.length) {
      throw new Error(`Requested occurrence ${options.occurrence}, but only ${matches.length} match(es) found`);
    }
    selected = [matches[options.occurrence - 1]];
  } else if (matches.length > 1) {
    const locs = matches
      .slice(0, 10)
      .map((pos, idx) => {
        const loc = offsetToLineColumn(content, pos);
        return `#${idx + 1} at line ${loc.line}:${loc.column}`;
      })
      .join(', ');
    const extra = matches.length > 10 ? ` (+${matches.length - 10} more)` : '';
    throw new AmbiguousMatchError(`Target text matched ${matches.length} times (${locs}${extra})`);
  } else {
    // Also detect overlapping occurrences (e.g. "A & A" inside "A & A & A") in unique-match mode.
    const overlapping: number[] = [matches[0]];
    let probe = matches[0] + 1;
    while (overlapping.length <= 10 && probe <= content.length) {
      const nextAt = content.indexOf(needle, probe);
      if (nextAt === -1) break;
      overlapping.push(nextAt);
      probe = nextAt + 1;
    }
    if (overlapping.length > 1) {
      const locs = overlapping
        .slice(0, 10)
        .map((pos, idx) => {
          const loc = offsetToLineColumn(content, pos);
          return `#${idx + 1} at line ${loc.line}:${loc.column}`;
        })
        .join(', ');
      const extra = overlapping.length > 10 ? ' (+more)' : '';
      throw new AmbiguousMatchError(`Target text has overlapping matches (${locs}${extra})`);
    }
    selected = matches;
  }

  const locations = selected.map(pos => offsetToLineColumn(content, pos));
  if (needle === replacement) {
    return {
      ops: [],
      content,
      changed: false,
      matchCount: matches.length,
      replacedCount: 0,
      locations
    };
  }

  // Apply replacements from left to right tracking the running delta, refining
  // each replaced occurrence so shared prefix/suffix inside oldText/newText
  // aren't deleted and re-inserted needlessly (cleaner Track Changes!).
  const ops: ShareJsTextOp[] = [];
  let delta = 0;
  for (const originalPos of selected) {
    const currentPos = originalPos + delta;
    const beforeCount = ops.length;
    emitSpanOps(ops, currentPos, needle, replacement);
    // Guardrail: every emitted op must fall strictly inside this match span.
    let runningSpanEnd = currentPos + needle.length;
    for (let i = beforeCount; i < ops.length; i++) {
      const op = ops[i];
      if (op.p < currentPos || op.p > runningSpanEnd) {
        throw new Error('Internal error: search-replace op escaped target match bounds');
      }
      if (typeof op.d === 'string') {
        if (op.p + op.d.length > runningSpanEnd) {
          throw new Error('Internal error: search-replace delete op escaped target match bounds');
        }
        runningSpanEnd -= op.d.length;
      } else if (typeof op.i === 'string') {
        runningSpanEnd += op.i.length;
      }
    }
    delta += replacement.length - needle.length;
  }

  // Independent string reconstruction cross-check so zero unintended characters can ever change.
  let expectedAfter = '';
  let srcCursor = 0;
  for (const originalPos of selected) {
    expectedAfter += content.slice(srcCursor, originalPos) + replacement;
    srcCursor = originalPos + needle.length;
  }
  expectedAfter += content.slice(srcCursor);

  const after = applyTextOps(content, ops);
  if (after !== expectedAfter) {
    throw new Error('Internal error: search-replace OT ops did not match expected replacement');
  }

  return {
    ops,
    content: after,
    changed: ops.length > 0,
    matchCount: matches.length,
    replacedCount: selected.length,
    locations
  };
}

/** Unified diff of a doc before and after an OT edit, for previews and confirmation dialogs. */
export function renderDocEditDiff(path: string, before: string, after: string, context = 3): string {
  return createTwoFilesPatch(`a/${path}`, `b/${path}`, before, after, undefined, undefined, { context });
}

// ---------------------------------------------------------------------------
// Conservative 3-way line merge (for concurrent edits during push --ot / sync --ot)
// ---------------------------------------------------------------------------

export interface MergeConflict {
  /** 1-based first base line covered by the conflict. */
  baseStartLine: number;
  /** 1-based last base line covered by the conflict. */
  baseEndLine: number;
  baseText: string;
  localText: string;
  remoteText: string;
}

export interface ThreeWayMergeResult {
  ok: boolean;
  /** Merged text when `ok` is true; empty string when `ok` is false. */
  merged: string;
  /** True when `remote` differed from `base` and remote edits were preserved. */
  hadRemoteChanges: boolean;
  conflicts: MergeConflict[];
}

interface BaseLineHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string[];
}

function splitLinesPreservingNewlines(text: string): string[] {
  if (text.length === 0) return [];
  return text.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function extractBaseLineHunks(base: string, side: string): BaseLineHunk[] {
  if (base === side) return [];
  const parts = diffLines(base, side);
  const hunks: BaseLineHunk[] = [];
  let baseIdx = 0;
  let i = 0;

  while (i < parts.length) {
    const part = parts[i];
    if (!part.added && !part.removed) {
      baseIdx += splitLinesPreservingNewlines(part.value).length;
      i++;
      continue;
    }

    const baseStart = baseIdx;
    const replacement: string[] = [];
    while (i < parts.length && (parts[i].added || parts[i].removed)) {
      const lines = splitLinesPreservingNewlines(parts[i].value);
      if (parts[i].removed) {
        baseIdx += lines.length;
      } else if (parts[i].added) {
        replacement.push(...lines);
      }
      i++;
    }
    hunks.push({ baseStart, baseEnd: baseIdx, replacement });
  }

  return hunks;
}

function stringArraysEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function applyHunksToBaseSlice(baseLines: string[], start: number, end: number, hunks: BaseLineHunk[]): string {
  const out: string[] = [];
  let cursor = start;
  for (const h of hunks) {
    for (let i = cursor; i < h.baseStart; i++) out.push(baseLines[i]);
    out.push(...h.replacement);
    cursor = h.baseEnd;
  }
  for (let i = cursor; i < end; i++) out.push(baseLines[i]);
  return out.join('');
}

/**
 * Conservative 3-way line merge between `local` and `remote` relative to a
 * shared `base` snapshot.
 *
 * Non-overlapping edits separated by at least one unchanged line are merged
 * cleanly (preserving collaborator changes while keeping local edits). Any
 * overlapping or directly adjacent changes that differ are reported as
 * conflicts so coauthors' edits are never silently clobbered.
 */
export function merge3Way(base: string, local: string, remote: string): ThreeWayMergeResult {
  const normBase = normalizeLineEndings(base);
  const normLocal = normalizeLineEndings(local);
  const normRemote = normalizeLineEndings(remote);

  if (normLocal === normRemote) {
    return { ok: true, merged: normLocal, hadRemoteChanges: normRemote !== normBase, conflicts: [] };
  }
  if (normRemote === normBase) {
    return { ok: true, merged: normLocal, hadRemoteChanges: false, conflicts: [] };
  }
  if (normLocal === normBase) {
    return { ok: true, merged: normRemote, hadRemoteChanges: true, conflicts: [] };
  }

  const baseLines = splitLinesPreservingNewlines(normBase);
  const localHunks = extractBaseLineHunks(normBase, normLocal);
  const remoteHunks = extractBaseLineHunks(normBase, normRemote);

  const out: string[] = [];
  const conflicts: MergeConflict[] = [];
  let baseCursor = 0;
  let li = 0;
  let ri = 0;

  while (li < localHunks.length || ri < remoteHunks.length) {
    const l = li < localHunks.length ? localHunks[li] : undefined;
    const r = ri < remoteHunks.length ? remoteHunks[ri] : undefined;

    if (l && (!r || l.baseEnd < r.baseStart)) {
      for (let i = baseCursor; i < l.baseStart; i++) out.push(baseLines[i]);
      out.push(...l.replacement);
      baseCursor = l.baseEnd;
      li++;
      continue;
    }

    if (r && (!l || r.baseEnd < l.baseStart)) {
      for (let i = baseCursor; i < r.baseStart; i++) out.push(baseLines[i]);
      out.push(...r.replacement);
      baseCursor = r.baseEnd;
      ri++;
      continue;
    }

    // Both l and r exist and overlap or touch at a line boundary.
    const lHunk = l!;
    const rHunk = r!;
    if (
      lHunk.baseStart === rHunk.baseStart
      && lHunk.baseEnd === rHunk.baseEnd
      && stringArraysEqual(lHunk.replacement, rHunk.replacement)
    ) {
      for (let i = baseCursor; i < lHunk.baseStart; i++) out.push(baseLines[i]);
      out.push(...lHunk.replacement);
      baseCursor = lHunk.baseEnd;
      li++;
      ri++;
      continue;
    }

    // Gather the full conflicting cluster of overlapping/touching hunks.
    const clusterStart = Math.min(lHunk.baseStart, rHunk.baseStart);
    let clusterEnd = Math.max(lHunk.baseEnd, rHunk.baseEnd);
    const clusterLocal: BaseLineHunk[] = [lHunk];
    const clusterRemote: BaseLineHunk[] = [rHunk];
    li++;
    ri++;

    let grew = true;
    while (grew) {
      grew = false;
      while (li < localHunks.length && localHunks[li].baseStart <= clusterEnd) {
        clusterLocal.push(localHunks[li]);
        clusterEnd = Math.max(clusterEnd, localHunks[li].baseEnd);
        li++;
        grew = true;
      }
      while (ri < remoteHunks.length && remoteHunks[ri].baseStart <= clusterEnd) {
        clusterRemote.push(remoteHunks[ri]);
        clusterEnd = Math.max(clusterEnd, remoteHunks[ri].baseEnd);
        ri++;
        grew = true;
      }
    }

    conflicts.push({
      baseStartLine: clusterStart + 1,
      baseEndLine: Math.max(clusterStart + 1, clusterEnd),
      baseText: baseLines.slice(clusterStart, clusterEnd).join(''),
      localText: applyHunksToBaseSlice(baseLines, clusterStart, clusterEnd, clusterLocal),
      remoteText: applyHunksToBaseSlice(baseLines, clusterStart, clusterEnd, clusterRemote)
    });
    baseCursor = clusterEnd;
  }

  if (conflicts.length > 0) {
    return { ok: false, merged: '', hadRemoteChanges: true, conflicts };
  }

  for (let i = baseCursor; i < baseLines.length; i++) out.push(baseLines[i]);
  return { ok: true, merged: out.join(''), hadRemoteChanges: true, conflicts: [] };
}

// ---------------------------------------------------------------------------
// history-ot (overleaf-editor-core TextOperation) support
// ---------------------------------------------------------------------------

/** Tracking metadata attached to a `history-ot` insert or retain scan op. */
export interface HistoryOtTrackingProps {
  type: 'insert' | 'delete';
  userId: string;
  ts: string;
}

/** One scan op in an Overleaf `history-ot` `TextOperation`. */
export type HistoryOtScanOp =
  | number
  | string
  | { i: string; tracking?: HistoryOtTrackingProps; commentIds?: string[] }
  | { r: number; tracking?: HistoryOtTrackingProps | { type: 'none' } };

/** Wire format of one text edit operation inside `applyOtUpdate` for `history-ot` docs. */
export interface HistoryOtTextOperation {
  textOperation: HistoryOtScanOp[];
}

export interface HistoryOtTrackedRange {
  range: { pos: number; length: number };
  tracking: { type: string; userId?: string; ts?: string };
}

/** Raw `StringFileData` snapshot returned by `joinDoc` for `history-ot` docs. */
export interface HistoryOtSnapshot {
  content: string;
  trackedChanges?: HistoryOtTrackedRange[];
}

/** True when `text` contains UTF-16 surrogates (non-BMP characters rejected by Overleaf's `history-ot` InsertOp). */
export function containsNonBmpChars(text: string): boolean {
  return /[\uD800-\uDFFF]/.test(text);
}

/** Extract sorted, non-overlapping tracked-delete ranges clamped to `snapshot.content`. */
export function extractHistoryOtDeletedRanges(snapshot: HistoryOtSnapshot): Array<{ pos: number; length: number }> {
  const len = snapshot.content.length;
  const raw = (snapshot.trackedChanges ?? [])
    .filter(
      change =>
        change?.tracking?.type === 'delete'
        && typeof change?.range?.pos === 'number'
        && typeof change?.range?.length === 'number'
        && change.range.length > 0
    )
    .map(change => {
      const start = Math.max(0, Math.min(len, change.range.pos));
      const end = Math.max(start, Math.min(len, change.range.pos + change.range.length));
      return { pos: start, end };
    })
    .filter(r => r.end > r.pos)
    .sort((a, b) => a.pos - b.pos || a.end - b.end);

  const merged: Array<{ pos: number; length: number }> = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev && r.pos <= prev.pos + prev.length) {
      const newEnd = Math.max(prev.pos + prev.length, r.end);
      prev.length = newEnd - prev.pos;
    } else {
      merged.push({ pos: r.pos, length: r.end - r.pos });
    }
  }
  return merged;
}

/** Compute the visible text of a `history-ot` snapshot (excluding tracked-deleted ranges). */
export function extractHistoryOtVisibleContent(snapshot: HistoryOtSnapshot): string {
  const deletes = extractHistoryOtDeletedRanges(snapshot);
  if (deletes.length === 0) return snapshot.content;
  let visible = '';
  let cursor = 0;
  for (const del of deletes) {
    visible += snapshot.content.slice(cursor, del.pos);
    cursor = del.pos + del.length;
  }
  visible += snapshot.content.slice(cursor);
  return visible;
}

interface VisibleScanStep {
  type: 'retain' | 'delete' | 'insert';
  length?: number;
  text?: string;
}

function shareJsBatchToVisibleSteps(visibleBefore: string, batch: ShareJsTextOp[]): VisibleScanStep[] {
  const steps: VisibleScanStep[] = [];
  let cursor = 0;
  let consumedBefore = 0;

  for (const op of batch) {
    if (op.p < cursor) {
      throw new Error(`Internal error: non-monotonic ShareJS op offset (${op.p} < ${cursor})`);
    }
    if (op.p > cursor) {
      const skip = op.p - cursor;
      steps.push({ type: 'retain', length: skip });
      cursor += skip;
      consumedBefore += skip;
    }
    if (typeof op.d === 'string') {
      if (op.d.length > 0) {
        steps.push({ type: 'delete', length: op.d.length });
        consumedBefore += op.d.length;
      }
    } else if (typeof op.i === 'string') {
      if (op.i.length > 0) {
        steps.push({ type: 'insert', text: op.i });
        cursor += op.i.length;
      }
    } else {
      throw new Error('Unknown ShareJS op component');
    }
  }

  const tail = visibleBefore.length - consumedBefore;
  if (tail < 0) {
    throw new Error('Internal error: ShareJS op batch exceeded visible document length');
  }
  if (tail > 0) {
    steps.push({ type: 'retain', length: tail });
  }
  return steps;
}

function sameTracking(
  a: HistoryOtTrackingProps | { type: 'none' } | undefined,
  b: HistoryOtTrackingProps | { type: 'none' } | undefined
): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.type === 'none' || b.type === 'none') return a.type === b.type;
  return a.type === b.type && a.userId === b.userId && a.ts === b.ts;
}

function pushScanOp(ops: HistoryOtScanOp[], op: HistoryOtScanOp): void {
  if (typeof op === 'number') {
    if (op === 0) return;
    const prev = ops[ops.length - 1];
    if (typeof prev === 'number' && ((prev > 0 && op > 0) || (prev < 0 && op < 0))) {
      ops[ops.length - 1] = prev + op;
      return;
    }
    ops.push(op);
    return;
  }
  if (typeof op === 'string') {
    if (op.length === 0) return;
    const prev = ops[ops.length - 1];
    if (typeof prev === 'string') {
      ops[ops.length - 1] = prev + op;
      return;
    }
    ops.push(op);
    return;
  }
  if ('i' in op) {
    if (op.i.length === 0) return;
    const prev = ops[ops.length - 1];
    if (prev && typeof prev === 'object' && 'i' in prev && !prev.commentIds && !op.commentIds && sameTracking(prev.tracking, op.tracking)) {
      prev.i += op.i;
      return;
    }
    ops.push({ ...op });
    return;
  }
  if ('r' in op) {
    if (op.r <= 0) return;
    const prev = ops[ops.length - 1];
    if (prev && typeof prev === 'object' && 'r' in prev && sameTracking(prev.tracking, op.tracking)) {
      prev.r += op.r;
      return;
    }
    ops.push({ ...op });
  }
}

/**
 * Apply a `history-ot` `HistoryOtTextOperation` to a `HistoryOtSnapshot` in
 * memory (mirroring `overleaf-editor-core`'s `TextOperation.apply` and
 * `TrackedChangeList.applyTextOperation`). Used both for self-verification and
 * unit tests.
 */
export function applyHistoryOtTextOperation(
  snapshot: HistoryOtSnapshot,
  operation: HistoryOtTextOperation
): HistoryOtSnapshot {
  const content = snapshot.content;
  let tracked: HistoryOtTrackedRange[] = (snapshot.trackedChanges ?? []).map(c => ({
    range: { pos: c.range.pos, length: c.range.length },
    tracking: { ...c.tracking }
  }));

  let inCursor = 0;
  let outCursor = 0;
  let outContent = '';

  const splitAndFilterForRetain = (start: number, length: number, newTracking?: HistoryOtTrackingProps | { type: 'none' }) => {
    if (!newTracking) return;
    const end = start + length;
    const next: HistoryOtTrackedRange[] = [];
    for (const tc of tracked) {
      const tcStart = tc.range.pos;
      const tcEnd = tcStart + tc.range.length;
      if (tcEnd <= start || tcStart >= end) {
        next.push(tc);
      } else {
        if (tcStart < start) {
          next.push({ range: { pos: tcStart, length: start - tcStart }, tracking: { ...tc.tracking } });
        }
        if (tcEnd > end) {
          next.push({ range: { pos: end, length: tcEnd - end }, tracking: { ...tc.tracking } });
        }
      }
    }
    if (newTracking.type !== 'none') {
      next.push({ range: { pos: start, length }, tracking: { ...newTracking } });
    }
    tracked = next;
  };

  const applyDeleteToTracked = (start: number, length: number) => {
    const end = start + length;
    const next: HistoryOtTrackedRange[] = [];
    for (const tc of tracked) {
      const tcStart = tc.range.pos;
      const tcEnd = tcStart + tc.range.length;
      if (tcEnd <= start) {
        next.push(tc);
      } else if (tcStart >= end) {
        next.push({ range: { pos: tcStart - length, length: tc.range.length }, tracking: { ...tc.tracking } });
      } else {
        const leftLen = Math.max(0, start - tcStart);
        const rightLen = Math.max(0, tcEnd - end);
        const remaining = leftLen + rightLen;
        if (remaining > 0) {
          next.push({
            range: { pos: Math.min(tcStart, start), length: remaining },
            tracking: { ...tc.tracking }
          });
        }
      }
    }
    tracked = next;
  };

  const applyInsertToTracked = (start: number, length: number, newTracking?: HistoryOtTrackingProps) => {
    const next: HistoryOtTrackedRange[] = [];
    for (const tc of tracked) {
      const tcStart = tc.range.pos;
      const tcEnd = tcStart + tc.range.length;
      if (tcEnd <= start) {
        next.push(tc);
      } else if (tcStart >= start) {
        next.push({ range: { pos: tcStart + length, length: tc.range.length }, tracking: { ...tc.tracking } });
      } else {
        next.push({ range: { pos: tcStart, length: start - tcStart }, tracking: { ...tc.tracking } });
        next.push({ range: { pos: start + length, length: tcEnd - start }, tracking: { ...tc.tracking } });
      }
    }
    if (newTracking) {
      next.push({ range: { pos: start, length }, tracking: { ...newTracking } });
    }
    tracked = next;
  };

  for (const scanOp of operation.textOperation) {
    if (typeof scanOp === 'number') {
      if (scanOp > 0) {
        if (inCursor + scanOp > content.length) {
          throw new Error(`history-ot retain ${scanOp} exceeds remaining content length`);
        }
        outContent += content.slice(inCursor, inCursor + scanOp);
        inCursor += scanOp;
        outCursor += scanOp;
      } else if (scanOp < 0) {
        const delLen = -scanOp;
        if (inCursor + delLen > content.length) {
          throw new Error(`history-ot remove ${delLen} exceeds remaining content length`);
        }
        applyDeleteToTracked(outCursor, delLen);
        inCursor += delLen;
      }
    } else if (typeof scanOp === 'string') {
      if (containsNonBmpChars(scanOp)) {
        throw new Error('history-ot documents on Overleaf do not support non-BMP characters (such as 4-byte emoji)');
      }
      outContent += scanOp;
      applyInsertToTracked(outCursor, scanOp.length);
      outCursor += scanOp.length;
    } else if ('i' in scanOp) {
      if (containsNonBmpChars(scanOp.i)) {
        throw new Error('history-ot documents on Overleaf do not support non-BMP characters (such as 4-byte emoji)');
      }
      outContent += scanOp.i;
      applyInsertToTracked(outCursor, scanOp.i.length, scanOp.tracking);
      outCursor += scanOp.i.length;
    } else if ('r' in scanOp) {
      if (inCursor + scanOp.r > content.length) {
        throw new Error(`history-ot tracked retain ${scanOp.r} exceeds remaining content length`);
      }
      outContent += content.slice(inCursor, inCursor + scanOp.r);
      splitAndFilterForRetain(outCursor, scanOp.r, scanOp.tracking);
      inCursor += scanOp.r;
      outCursor += scanOp.r;
    } else {
      throw new Error(`Unknown history-ot scan op: ${JSON.stringify(scanOp)}`);
    }
  }

  if (inCursor !== content.length) {
    throw new Error(`history-ot operation base length mismatch (${inCursor} !== ${content.length})`);
  }

  tracked.sort((a, b) => a.range.pos - b.range.pos);
  return { content: outContent, trackedChanges: tracked };
}

function wireJsonObjectBytes(value: unknown): number {
  const escaped = JSON.stringify(value).replace(/[\u0080-\uffff]/g, () => '\\u0000');
  return Buffer.byteLength(escaped, 'utf-8');
}

function buildSingleHistoryOtOperation(
  currentSnap: HistoryOtSnapshot,
  currentVisible: string,
  batch: ShareJsTextOp[],
  tracking?: { userId: string; ts: string }
): { textOp: HistoryOtTextOperation; nextSnap: HistoryOtSnapshot; nextVisible: string } {
  const nextVisible = applyTextOps(currentVisible, batch);
  const steps = shareJsBatchToVisibleSteps(currentVisible, batch);
  const deletes = extractHistoryOtDeletedRanges(currentSnap);

  const scanOps: HistoryOtScanOp[] = [];
  let snapCursor = 0;
  let delIdx = 0;

  const skipDeletesAtCursor = () => {
    while (delIdx < deletes.length && deletes[delIdx].pos === snapCursor) {
      pushScanOp(scanOps, deletes[delIdx].length);
      snapCursor += deletes[delIdx].length;
      delIdx++;
    }
  };

  for (const step of steps) {
    if (step.type === 'insert') {
      const text = step.text!;
      if (containsNonBmpChars(text)) {
        throw new Error('history-ot documents on Overleaf do not support non-BMP characters (such as 4-byte emoji)');
      }
      if (tracking) {
        pushScanOp(scanOps, {
          i: text,
          tracking: { type: 'insert', userId: tracking.userId, ts: tracking.ts }
        });
      } else {
        pushScanOp(scanOps, text);
      }
      continue;
    }

    let rem = step.length!;
    while (rem > 0) {
      skipDeletesAtCursor();
      const nextDelPos = delIdx < deletes.length ? deletes[delIdx].pos : currentSnap.content.length;
      const avail = nextDelPos - snapCursor;
      if (avail <= 0) {
        throw new Error('Internal error: ran out of visible snapshot characters while building history-ot operation');
      }
      const take = Math.min(rem, avail);
      if (step.type === 'retain') {
        pushScanOp(scanOps, take);
      } else if (tracking) {
        pushScanOp(scanOps, {
          r: take,
          tracking: { type: 'delete', userId: tracking.userId, ts: tracking.ts }
        });
      } else {
        pushScanOp(scanOps, -take);
      }
      snapCursor += take;
      rem -= take;
    }
  }

  skipDeletesAtCursor();

  const textOp: HistoryOtTextOperation = { textOperation: scanOps };
  const nextSnap = applyHistoryOtTextOperation(currentSnap, textOp);
  const actualVisible = extractHistoryOtVisibleContent(nextSnap);
  if (actualVisible !== nextVisible) {
    throw new Error('Internal error: history-ot operation did not reproduce target visible content');
  }
  return { textOp, nextSnap, nextVisible };
}

/**
 * Convert sequential ShareJS visible-text op batches into sequential Overleaf
 * `history-ot` `TextOperation` payloads, preserving any existing tracked-delete
 * ranges inside the snapshot and optionally marking edits as tracked changes.
 *
 * Also enforces `maxBatchBytes` on the serialized ASCII-escaped `history-ot`
 * payload (which is larger than the equivalent ShareJS batch when per-op
 * tracking metadata is attached), splitting oversized batches automatically.
 *
 * Self-verifies every batch in memory against `applyHistoryOtTextOperation` so
 * `baseLength` and visible content always match Overleaf's server rules.
 */
export function buildHistoryOtOperations(
  snapshot: HistoryOtSnapshot,
  shareJsBatches: ShareJsTextOp[][],
  tracking?: { userId: string; ts: string },
  maxBatchBytes = DEFAULT_MAX_OT_BATCH_BYTES
): HistoryOtTextOperation[] {
  if (shareJsBatches.length === 0) return [];
  const safeLimit = Math.max(256, maxBatchBytes);

  let currentSnap: HistoryOtSnapshot = {
    content: snapshot.content,
    trackedChanges: (snapshot.trackedChanges ?? []).map(c => ({
      range: { pos: c.range.pos, length: c.range.length },
      tracking: { ...c.tracking }
    }))
  };
  let currentVisible = extractHistoryOtVisibleContent(currentSnap);

  const result: HistoryOtTextOperation[] = [];
  const queue: ShareJsTextOp[][] = shareJsBatches.map(b => [...b]);

  while (queue.length > 0) {
    const batch = queue.shift()!;
    if (batch.length === 0) continue;

    const built = buildSingleHistoryOtOperation(currentSnap, currentVisible, batch, tracking);
    if (wireJsonObjectBytes(built.textOp) > safeLimit) {
      if (batch.length > 1) {
        const mid = Math.floor(batch.length / 2);
        queue.unshift(batch.slice(mid));
        queue.unshift(batch.slice(0, mid));
        continue;
      }
      // Single oversized insert/delete op (e.g. pushed over cap by tracking metadata): split the op text.
      const only = batch[0];
      const text = typeof only.i === 'string' ? only.i : (typeof only.d === 'string' ? only.d : '');
      if (text.length > 1) {
        const halfLimit = Math.max(128, Math.floor(wireJsonBytes(text) / 2));
        const slices = splitByWireBytes(text, halfLimit);
        if (slices.length > 1) {
          const subBatches: ShareJsTextOp[][] = [];
          if (typeof only.i === 'string') {
            let pos = only.p;
            for (const slice of slices) {
              subBatches.push([{ p: pos, i: slice, ...(only.u ? { u: true } : {}) }]);
              pos += slice.length;
            }
          } else {
            for (const slice of slices) {
              subBatches.push([{ p: only.p, d: slice, ...(only.u ? { u: true } : {}) }]);
            }
          }
          for (let i = subBatches.length - 1; i >= 0; i--) {
            queue.unshift(subBatches[i]);
          }
          continue;
        }
      }
    }

    result.push(built.textOp);
    currentSnap = built.nextSnap;
    currentVisible = built.nextVisible;
  }

  return result;
}

