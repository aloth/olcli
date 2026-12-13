/**
 * Pure LaTeX log diagnostics, line slicing, section outline extraction, and
 * project-wide text search helpers.
 *
 * Every function here is synchronous, zero-dependency, and side-effect free so
 * it can be unit-tested offline without Overleaf or TeX installed.
 */

import { declaresDocumentClass, isTexPath } from './latexdiff.js';

// ---------------------------------------------------------------------------
// 1. LaTeX log diagnostics
// ---------------------------------------------------------------------------

export interface LatexDiagnostic {
  severity: 'error' | 'warning';
  file?: string;
  line?: number;
  message: string;
  source?: string;
}

export interface LatexLogDiagnostics {
  errors: LatexDiagnostic[];
  warnings: LatexDiagnostic[];
  rawLength: number;
}

const MAX_DIAGNOSTICS_PER_KIND = 500;

/** Normalize a file path extracted from a TeX/Overleaf compile log. */
function normalizeLogFilePath(raw: string): string {
  let cleaned = raw.trim().replace(/\\/g, '/');
  // Strip wrapping quotes if TeX printed ("path with spaces.tex")
  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  cleaned = cleaned.replace(/^\/compile\//, '');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  return cleaned;
}

/** Collapse whitespace into a single concise line. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Check whether a token right after `(` in a TeX log looks like a source file path. */
function looksLikeTexLogFile(token: string): boolean {
  if (!token) return false;
  // Reject tokens that are obviously parenthetical prose/numbers/TeX metadata
  if (/^[0-9.,:;!?-]+$/.test(token)) return false;
  if (token.startsWith('/compile/') || token.startsWith('./') || token.startsWith('../') || token.startsWith('/')) {
    return /\.[a-zA-Z0-9]{1,8}$/.test(token);
  }
  return /\.(tex|ltx|sty|cls|bib|bbl|aux|toc|lof|lot|def|clo|fd|cfg|dtx|ins|out|nav|snm|vrb)$/i.test(token);
}

/**
 * Update the TeX open-file stack from a log line.
 *
 * TeX prints `(./main.tex ... (./sections/intro.tex ...) ... )` as files open
 * and close. We push a marker for every `(` (either a normalized file path or
 * `null` for non-file parentheses like `(see the transcript file...)`) and pop
 * on every `)`, so mismatched prose parens never corrupt the active file stack.
 */
function updateFileStack(line: string, stack: Array<string | null>): void {
  let i = 0;
  while (i < line.length) {
    const ch = line[i];
    if (ch === '(') {
      let end = i + 1;
      let token = '';
      if (line[end] === '"') {
        const closeQuote = line.indexOf('"', end + 1);
        if (closeQuote !== -1) {
          token = line.slice(end, closeQuote + 1);
          end = closeQuote + 1;
        }
      } else {
        while (end < line.length && !/[\s()[\]<>]/.test(line[end])) {
          end++;
        }
        token = line.slice(i + 1, end);
      }
      if (looksLikeTexLogFile(token)) {
        stack.push(normalizeLogFilePath(token));
      } else {
        stack.push(null);
      }
      i = end;
      continue;
    }
    if (ch === ')') {
      if (stack.length > 0) stack.pop();
    }
    i++;
  }
}

/** Return the innermost active file from the TeX file stack, preferring project files. */
function currentStackFile(stack: Array<string | null>): string | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    const entry = stack[i];
    if (entry) return entry;
  }
  return undefined;
}

/** Extract line number from standard LaTeX warning suffixes. */
function extractLineNumber(text: string): number | undefined {
  const match =
    text.match(/\bon input line (\d+)\b/i) ||
    text.match(/\bat lines? (\d+)(?:--\d+)?\b/i) ||
    text.match(/\bline (\d+)\b/i);
  if (!match) return undefined;
  const num = Number.parseInt(match[1], 10);
  return Number.isFinite(num) && num > 0 ? num : undefined;
}

function isSameDiagnostic(a: LatexDiagnostic, b: LatexDiagnostic): boolean {
  return (
    a.severity === b.severity &&
    a.file === b.file &&
    a.line === b.line &&
    a.message === b.message &&
    a.source === b.source
  );
}

function pushDiagnostic(list: LatexDiagnostic[], diag: LatexDiagnostic): void {
  if (list.length >= MAX_DIAGNOSTICS_PER_KIND) return;
  const prev = list[list.length - 1];
  if (prev && isSameDiagnostic(prev, diag)) return;
  list.push(diag);
}

/**
 * Parse a TeX / Overleaf compile log (pdflatex, xelatex, lualatex, biber,
 * bibtex, latexmk) into structured errors and warnings.
 */
export function parseLatexLog(logText: string): LatexLogDiagnostics {
  const rawLength = logText.length;
  const errors: LatexDiagnostic[] = [];
  const warnings: LatexDiagnostic[] = [];

  if (!logText) {
    return { errors, warnings, rawLength };
  }

  const lines = logText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const fileStack: Array<string | null> = [];

  // Track the most recent `! ...` error so a subsequent `l.<num> <context>`
  // line can attach line number and source context to it.
  let pendingError: LatexDiagnostic | null = null;
  let pendingErrorLinesRemaining = 0;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // If we have a pending `!` error, look for `l.<num> <context>`
    if (pendingError) {
      const lineMatch = line.match(/^l\.(\d+)\s*(.*)$/);
      if (lineMatch) {
        const lineNum = Number.parseInt(lineMatch[1], 10);
        if (Number.isFinite(lineNum) && lineNum > 0) {
          pendingError.line = lineNum;
        }
        const ctx = collapseWhitespace(lineMatch[2]);
        // Also peek at the next line if TeX split the offending token across two lines
        if (ctx) {
          pendingError.source = ctx;
        }
        pendingError = null;
        pendingErrorLinesRemaining = 0;
        i++;
        continue;
      }
      pendingErrorLinesRemaining--;
      if (pendingErrorLinesRemaining <= 0) {
        pendingError = null;
      }
    }

    // 1. Classic TeX error: `! <message>`
    if (line.startsWith('! ')) {
      const rawMsg = line.slice(2);
      const parts = [rawMsg];
      // LaTeX/Package errors often continue on indented lines until an empty line or `l.<num>`
      let lookahead = i + 1;
      while (lookahead < lines.length && lookahead <= i + 4) {
        const next = lines[lookahead];
        if (!next || next.startsWith('l.') || next.startsWith('! ') || next.startsWith('See the ') || next.startsWith('Type  H ')) {
          break;
        }
        if (/^\s+\S/.test(next) && !/^\s*\\/.test(next) && !next.startsWith('<')) {
          parts.push(next.trim());
          lookahead++;
        } else {
          break;
        }
      }

      const message = collapseWhitespace(parts.join(' '));
      const diag: LatexDiagnostic = {
        severity: 'error',
        ...(currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        message,
      };
      pushDiagnostic(errors, diag);
      // Only attach l.<num> if it was not deduplicated away
      if (errors[errors.length - 1] === diag) {
        pendingError = diag;
        pendingErrorLinesRemaining = 12;
      }
      i = lookahead;
      continue;
    }

    // 2. File:line:style error (e.g. `./foo.tex:42: Undefined control sequence.` or `/compile/main.tex:12: LaTeX Error: ...`)
    const fileLineMatch = line.match(
      /^((?:\/compile\/|\.\.?\/|\/)?[^\s:()<>]+\.(?:tex|ltx|sty|cls|bib|bbl|aux|dtx|def)):(\d+):\s*(.+)$/i,
    );
    if (fileLineMatch) {
      const file = normalizeLogFilePath(fileLineMatch[1]);
      const lineNum = Number.parseInt(fileLineMatch[2], 10);
      const message = collapseWhitespace(fileLineMatch[3]);
      let source: string | undefined;
      if (i + 1 < lines.length) {
        const nextLineMatch = lines[i + 1].match(/^l\.(\d+)\s*(.*)$/);
        if (nextLineMatch) {
          const ctx = collapseWhitespace(nextLineMatch[2]);
          if (ctx) source = ctx;
          i++;
        }
      }
      pushDiagnostic(errors, {
        severity: 'error',
        file,
        ...(Number.isFinite(lineNum) && lineNum > 0 ? { line: lineNum } : {}),
        message,
        ...(source ? { source } : {}),
      });
      i++;
      continue;
    }

    // 3. Biber / BibTeX errors and warnings
    const biberError = line.match(/^ERROR\s*-\s*(.+)$/);
    if (biberError) {
      const msg = collapseWhitespace(biberError[1]);
      const lineNum = extractLineNumber(msg);
      const fileMatch = msg.match(/\bin file ['"]?([^'"\s]+)['"]?/i);
      pushDiagnostic(errors, {
        severity: 'error',
        ...(fileMatch ? { file: normalizeLogFilePath(fileMatch[1]) } : currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        message: msg,
      });
      i++;
      continue;
    }

    const biberWarn = line.match(/^WARN\s*-\s*(.+)$/);
    if (biberWarn) {
      const msg = collapseWhitespace(biberWarn[1]);
      const lineNum = extractLineNumber(msg);
      pushDiagnostic(warnings, {
        severity: 'warning',
        ...(currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        message: msg,
      });
      i++;
      continue;
    }

    const bibtexWarn = line.match(/^Warning--(.+)$/);
    if (bibtexWarn) {
      const msg = collapseWhitespace(bibtexWarn[1]);
      const lineNum = extractLineNumber(msg);
      pushDiagnostic(warnings, {
        severity: 'warning',
        ...(currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        message: `BibTeX Warning: ${msg}`,
      });
      i++;
      continue;
    }

    // 4. LaTeX / Package / Class / Font warnings (may span continuation lines)
    const warnMatch = line.match(
      /^(LaTeX Warning|LaTeX Font Warning|Package [^\s:]+ Warning|Class [^\s:]+ Warning):\s*(.*)$/,
    );
    if (warnMatch) {
      const prefix = warnMatch[1];
      const parts = [warnMatch[2]];
      // Package/Class warnings continue on lines prefixed with `(pkg)` or leading spaces
      const pkgMatch = prefix.match(/^(?:Package|Class)\s+([^\s:]+)\s+Warning$/);
      const contPrefix = pkgMatch ? `(${pkgMatch[1]})` : undefined;

      let lookahead = i + 1;
      while (lookahead < lines.length && lookahead <= i + 6) {
        const next = lines[lookahead];
        if (!next.trim()) break;
        if (contPrefix && next.startsWith(contPrefix)) {
          parts.push(next.slice(contPrefix.length).trim());
          lookahead++;
        } else if (!contPrefix && /^\s+\S/.test(next) && !/^(LaTeX|Package|Class|Overfull|Underfull|!)/.test(next.trim())) {
          parts.push(next.trim());
          lookahead++;
        } else {
          break;
        }
      }

      const fullBody = collapseWhitespace(parts.join(' '));
      const lineNum = extractLineNumber(fullBody);
      pushDiagnostic(warnings, {
        severity: 'warning',
        ...(currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        message: `${prefix}: ${fullBody}`,
      });
      i = lookahead;
      continue;
    }

    // 5. Overfull / Underfull \hbox (or \vbox) warnings
    const boxMatch = line.match(/^((?:Overfull|Underfull) \\[hv]box\b.+)$/);
    if (boxMatch) {
      const msg = collapseWhitespace(boxMatch[1]);
      const lineNum = extractLineNumber(msg);
      pushDiagnostic(warnings, {
        severity: 'warning',
        ...(currentStackFile(fileStack) ? { file: currentStackFile(fileStack) } : {}),
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        message: msg,
      });
      i++;
      continue;
    }

    // Update TeX file stack for all other lines
    updateFileStack(line, fileStack);
    i++;
  }

  return { errors, warnings, rawLength };
}

// ---------------------------------------------------------------------------
// 2. Line slicing
// ---------------------------------------------------------------------------

export interface SliceTextLinesOptions {
  startLine?: number;
  endLine?: number;
  maxLines?: number;
}

export interface TextSliceResult {
  content: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
}

/**
 * Slice text by 1-based inclusive line bounds with optional `maxLines` cap.
 */
export function sliceTextLines(content: string, options: SliceTextLinesOptions = {}): TextSliceResult {
  const { startLine, endLine, maxLines } = options;

  if (startLine !== undefined && (!Number.isInteger(startLine) || startLine < 1)) {
    throw new Error(`startLine must be a positive integer (got ${startLine})`);
  }
  if (endLine !== undefined && (!Number.isInteger(endLine) || endLine < 1)) {
    throw new Error(`endLine must be a positive integer (got ${endLine})`);
  }
  if (maxLines !== undefined && (!Number.isInteger(maxLines) || maxLines < 1)) {
    throw new Error(`maxLines must be a positive integer (got ${maxLines})`);
  }

  const effectiveStart = startLine ?? 1;
  if (endLine !== undefined && endLine < effectiveStart) {
    throw new Error(`endLine (${endLine}) must be greater than or equal to startLine (${effectiveStart})`);
  }

  if (content === '') {
    return {
      content: '',
      startLine: effectiveStart,
      endLine: effectiveStart - 1,
      totalLines: 0,
      truncated: false,
    };
  }

  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const rawLines = normalized.split('\n');
  const lines = hadTrailingNewline ? rawLines.slice(0, -1) : rawLines;
  const totalLines = lines.length;

  if (effectiveStart > totalLines) {
    return {
      content: '',
      startLine: effectiveStart,
      endLine: effectiveStart - 1,
      totalLines,
      truncated: false,
    };
  }

  const requestedEnd = endLine !== undefined ? Math.min(endLine, totalLines) : totalLines;
  let actualEnd = requestedEnd;

  if (maxLines !== undefined) {
    const cappedEnd = effectiveStart + maxLines - 1;
    if (cappedEnd < actualEnd) {
      actualEnd = cappedEnd;
    }
  }

  // `truncated` is true when lines exist after `actualEnd` in the document
  const truncated = actualEnd < totalLines;

  const sliced = lines.slice(effectiveStart - 1, actualEnd);
  let out = sliced.join('\n');
  if (sliced.length > 0 && (hadTrailingNewline || actualEnd < totalLines)) {
    out += '\n';
  }

  return {
    content: out,
    startLine: effectiveStart,
    endLine: actualEnd,
    totalLines,
    truncated,
  };
}

// ---------------------------------------------------------------------------
// 3. LaTeX section outline
// ---------------------------------------------------------------------------

export interface ProjectTextFile {
  path: string;
  content: string;
}

export interface LatexOutlineEntry {
  level: number;
  command: string;
  title: string;
  file: string;
  line: number;
}

export interface ParseLatexOutlineOptions {
  rootFile?: string;
}

const SECTION_LEVELS: Record<string, number> = {
  part: 0,
  chapter: 1,
  section: 2,
  subsection: 3,
  subsubsection: 4,
  paragraph: 5,
};

/** Strip TeX comment from a single line, honoring escaped `\%` vs `\\%`. */
function stripTexLineComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== '%') continue;
    let backslashes = 0;
    for (let j = i - 1; j >= 0 && line[j] === '\\'; j--) backslashes++;
    if (backslashes % 2 === 0) return line.slice(0, i);
  }
  return line;
}

/**
 * Read a balanced `{...}` group starting at `openIndex` (which must point to `{`).
 * Returns the inner text and the index immediately after the closing `}`, or null.
 */
function readBalancedBraces(text: string, openIndex: number): { value: string; nextIndex: number } | null {
  if (text[openIndex] !== '{') return null;
  let depth = 0;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++; // skip escaped character
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { value: text.slice(openIndex + 1, i), nextIndex: i + 1 };
      }
    }
  }
  return null;
}

/**
 * Read an optional balanced `[...]` group starting at `openIndex` (if present).
 */
function skipOptionalBrackets(text: string, startIndex: number): number {
  let idx = startIndex;
  while (idx < text.length && /\s/.test(text[idx])) idx++;
  if (text[idx] !== '[') return idx;
  let depth = 0;
  for (let i = idx; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '[') {
      depth++;
    } else if (ch === ']') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return idx;
}

function normalizeProjectPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
}

/** Resolve an `\input{target}` / `\include{target}` / `\subfile{target}` reference against known project files. */
function resolveIncludePath(
  rawTarget: string,
  currentFile: string,
  fileMap: Map<string, string>,
): string | undefined {
  const target = rawTarget.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!target) return undefined;

  const currentDir = currentFile.includes('/') ? currentFile.slice(0, currentFile.lastIndexOf('/')) : '';
  const candidates: string[] = [];

  const addVariants = (base: string) => {
    const normalized = normalizeProjectPath(base);
    if (!normalized) return;
    candidates.push(normalized);
    if (!normalized.toLowerCase().endsWith('.tex') && !normalized.toLowerCase().endsWith('.ltx')) {
      candidates.push(`${normalized}.tex`);
      candidates.push(`${normalized}.ltx`);
    }
  };

  // LaTeX resolves `\input` relative to the project root first, and `\subfile` or
  // relative paths may also resolve relative to the current file's directory.
  addVariants(target);
  if (currentDir) {
    // Handle simple `../` segments relative to currentDir
    const joinedParts = `${currentDir}/${target}`.split('/');
    const resolved: string[] = [];
    for (const part of joinedParts) {
      if (!part || part === '.') continue;
      if (part === '..') resolved.pop();
      else resolved.push(part);
    }
    addVariants(resolved.join('/'));
  }

  for (const candidate of candidates) {
    if (fileMap.has(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Extract the LaTeX section outline across a project's text files.
 *
 * When `rootFile` is given, or when a root `.tex` file declaring
 * `\documentclass` is auto-detected, entries are emitted in document reading
 * order by recursively following `\input`, `\include`, and `\subfile`
 * directives (with cycle protection). If no root file is specified and
 * unreferenced `.tex` files remain (or no `\documentclass` is found), remaining
 * `.tex` files are appended in sorted path order so nothing is silently hidden.
 */
export function parseLatexOutline(
  files: ProjectTextFile[],
  options: ParseLatexOutlineOptions = {},
): LatexOutlineEntry[] {
  const fileMap = new Map<string, string>();
  for (const file of files) {
    fileMap.set(normalizeProjectPath(file.path), file.content);
  }

  const texPaths = [...fileMap.keys()].filter((p) => isTexPath(p)).sort();
  if (texPaths.length === 0) return [];

  const entries: LatexOutlineEntry[] = [];
  const visited = new Set<string>();

  const commandRe = /\\(part|chapter|section|subsection|subsubsection|paragraph|input|include|subfile)(\*)?/g;

  const visitFile = (filePath: string): void => {
    if (visited.has(filePath)) return;
    visited.add(filePath);

    const content = fileMap.get(filePath);
    if (content === undefined) return;

    const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const stripped = stripTexLineComment(lines[idx]);
      if (!stripped.includes('\\')) continue;

      commandRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = commandRe.exec(stripped)) !== null) {
        const cmd = match[1];
        const starred = Boolean(match[2]);
        let cursor = match.index + match[0].length;

        if (cmd === 'input' || cmd === 'include' || cmd === 'subfile') {
          while (cursor < stripped.length && /\s/.test(stripped[cursor])) cursor++;
          const arg = readBalancedBraces(stripped, cursor);
          if (arg) {
            const target = resolveIncludePath(arg.value, filePath, fileMap);
            if (target) visitFile(target);
            commandRe.lastIndex = arg.nextIndex;
          }
          continue;
        }

        const level = SECTION_LEVELS[cmd];
        if (level === undefined) continue;

        cursor = skipOptionalBrackets(stripped, cursor);
        while (cursor < stripped.length && /\s/.test(stripped[cursor])) cursor++;
        const titleGroup = readBalancedBraces(stripped, cursor);
        if (!titleGroup) continue;

        entries.push({
          level,
          command: starred ? `${cmd}*` : cmd,
          title: collapseWhitespace(titleGroup.value),
          file: filePath,
          line: idx + 1,
        });
        commandRe.lastIndex = titleGroup.nextIndex;
      }
    }
  };

  if (options.rootFile) {
    const requested = normalizeProjectPath(options.rootFile);
    const resolved = fileMap.has(requested)
      ? requested
      : fileMap.has(`${requested}.tex`)
        ? `${requested}.tex`
        : undefined;
    if (!resolved) {
      throw new Error(`Root file not found in project: ${options.rootFile}`);
    }
    visitFile(resolved);
    return entries;
  }

  // Auto-detect root files declaring \documentclass
  const roots = texPaths.filter((p) => declaresDocumentClass(Buffer.from(fileMap.get(p)!, 'utf-8')));
  // Prefer main.tex if among multiple roots
  roots.sort((a, b) => {
    if (a === 'main.tex') return -1;
    if (b === 'main.tex') return 1;
    return a.localeCompare(b);
  });

  for (const root of roots) {
    visitFile(root);
  }
  // Include any remaining unreferenced .tex files in deterministic sorted order
  for (const texPath of texPaths) {
    if (!visited.has(texPath)) {
      visitFile(texPath);
    }
  }

  return entries;
}

// ---------------------------------------------------------------------------
// 4. Project-wide text search
// ---------------------------------------------------------------------------

export interface ProjectSearchOptions {
  regex?: boolean;
  caseSensitive?: boolean;
  pathGlob?: string;
  maxMatches?: number;
  contextLines?: number;
}

export interface ProjectSearchMatch {
  file: string;
  line: number;
  column: number;
  text: string;
  before?: string[];
  after?: string[];
}

export interface ProjectSearchResult {
  query: string;
  regex: boolean;
  caseSensitive: boolean;
  totalMatches: number;
  truncated: boolean;
  filesSearched: number;
  matches: ProjectSearchMatch[];
}

const DEFAULT_MAX_MATCHES = 50;
const HARD_MAX_MATCHES = 200;
const MAX_CONTEXT_LINES = 3;

/** Compile a simple path glob (`*`, `**`, `?`) into a RegExp. */
function compilePathGlob(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // `**/` matches zero or more directories; `**` matches anything
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i++;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if (/[.+^${}()|[\]\\]/.test(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

/** Match a path against a simple glob; bare patterns like `*.tex` match basenames in any folder too. */
function matchesPathGlob(filePath: string, glob: string): boolean {
  const normalized = normalizeProjectPath(filePath);
  const re = compilePathGlob(glob);
  if (re.test(normalized)) return true;
  if (!glob.includes('/')) {
    const base = normalized.includes('/') ? normalized.slice(normalized.lastIndexOf('/') + 1) : normalized;
    return re.test(base);
  }
  return false;
}

/**
 * Search across a project's text files using a literal substring or regular
 * expression, with optional glob filtering and context lines.
 */
export function searchProjectFiles(
  files: ProjectTextFile[],
  query: string,
  options: ProjectSearchOptions = {},
): ProjectSearchResult {
  if (!query) {
    throw new Error('Search query must not be empty');
  }

  const useRegex = Boolean(options.regex);
  const caseSensitive = Boolean(options.caseSensitive);
  const requestedMax = options.maxMatches ?? DEFAULT_MAX_MATCHES;
  if (!Number.isInteger(requestedMax) || requestedMax < 1) {
    throw new Error(`maxMatches must be a positive integer (got ${options.maxMatches})`);
  }
  const maxMatches = Math.min(requestedMax, HARD_MAX_MATCHES);

  const requestedContext = options.contextLines ?? 0;
  if (!Number.isInteger(requestedContext) || requestedContext < 0) {
    throw new Error(`contextLines must be a non-negative integer (got ${options.contextLines})`);
  }
  const contextLines = Math.min(requestedContext, MAX_CONTEXT_LINES);

  let matcher: RegExp | null = null;
  if (useRegex) {
    try {
      matcher = new RegExp(query, caseSensitive ? 'g' : 'gi');
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(`Invalid search regex "${query}": ${detail}`);
    }
  }
  const literalNeedle = caseSensitive ? query : query.toLowerCase();

  const sortedFiles = [...files]
    .map((f) => ({ path: normalizeProjectPath(f.path), content: f.content }))
    .filter((f) => !options.pathGlob || matchesPathGlob(f.path, options.pathGlob))
    .sort((a, b) => a.path.localeCompare(b.path));

  const matches: ProjectSearchMatch[] = [];
  let totalMatches = 0;

  for (const file of sortedFiles) {
    const lines = file.content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      let matchCol: number | null = null;

      if (matcher) {
        matcher.lastIndex = 0;
        const m = matcher.exec(lineText);
        if (m) {
          matchCol = m.index + 1;
        }
      } else {
        const haystack = caseSensitive ? lineText : lineText.toLowerCase();
        const found = haystack.indexOf(literalNeedle);
        if (found !== -1) {
          matchCol = found + 1;
        }
      }

      if (matchCol !== null) {
        totalMatches++;
        if (matches.length < maxMatches) {
          const entry: ProjectSearchMatch = {
            file: file.path,
            line: idx + 1,
            column: matchCol,
            text: lineText,
          };
          if (contextLines > 0) {
            const beforeStart = Math.max(0, idx - contextLines);
            const afterEnd = Math.min(lines.length, idx + 1 + contextLines);
            entry.before = lines.slice(beforeStart, idx);
            entry.after = lines.slice(idx + 1, afterEnd);
          }
          matches.push(entry);
        }
      }
    }
  }

  return {
    query,
    regex: useRegex,
    caseSensitive,
    totalMatches,
    truncated: totalMatches > matches.length,
    filesSearched: sortedFiles.length,
    matches,
  };
}
