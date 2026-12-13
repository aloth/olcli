import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseLatexLog,
  sliceTextLines,
  parseLatexOutline,
  searchProjectFiles,
} from '../src/latex-diagnostics.js';

// ---------------------------------------------------------------------------
// parseLatexLog
// ---------------------------------------------------------------------------

test('parseLatexLog returns empty arrays for a clean compile log', () => {
  const log = [
    'This is pdfTeX, Version 3.141592653-2.6-1.40.25 (TeX Live 2023)',
    'entering extended mode',
    '(/compile/main.tex',
    'LaTeX2e <2023-06-01>',
    '(/usr/share/texlive/texmf-dist/tex/latex/base/article.cls',
    'Document Class: article 2023/05/17 v1.4n Standard LaTeX document class',
    ') [1] (./output.aux) )',
    'Output written on output.pdf (1 page, 12345 bytes).',
  ].join('\n');

  const res = parseLatexLog(log);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.warnings, []);
  assert.equal(res.rawLength, log.length);
});

test('parseLatexLog tracks TeX file stack, strips /compile/ and ./, and parses ! errors with l.<num>', () => {
  const log = [
    '(/compile/main.tex',
    '(/usr/share/texlive/article.cls)',
    '(./sections/intro.tex',
    '! Undefined control sequence.',
    'l.42 \\badmacro',
    '              {arg}',
    'The control sequence at the end of the top line',
    '! LaTeX Error: Environment foo undefined.',
    'See the LaTeX manual or LaTeX Companion for explanation.',
    'Type  H <return>  for immediate help.',
    ' ...',
    'l.55 \\begin{foo}',
    ')',
    '! Emergency stop.',
    'l.90 \\end{document}',
    ')',
  ].join('\n');

  const res = parseLatexLog(log);
  assert.equal(res.errors.length, 3);
  assert.deepEqual(res.errors[0], {
    severity: 'error',
    file: 'sections/intro.tex',
    line: 42,
    message: 'Undefined control sequence.',
    source: '\\badmacro',
  });
  assert.deepEqual(res.errors[1], {
    severity: 'error',
    file: 'sections/intro.tex',
    line: 55,
    message: 'LaTeX Error: Environment foo undefined.',
    source: '\\begin{foo}',
  });
  assert.deepEqual(res.errors[2], {
    severity: 'error',
    file: 'main.tex',
    line: 90,
    message: 'Emergency stop.',
    source: '\\end{document}',
  });
});

test('parseLatexLog handles file:line:style errors, missing files, and package errors', () => {
  const log = [
    '/compile/chapters/methods.tex:18: Undefined control sequence.',
    'l.18 \\unknowncmd',
    './main.tex:77: LaTeX Error: File `missing.png\' not found.',
    '(/compile/main.tex',
    '! Package graphicx Error: File `plot.pdf\' not found:',
    '                using draft setting.',
    'l.102 \\includegraphics{plot.pdf}',
    ')',
  ].join('\n');

  const res = parseLatexLog(log);
  assert.equal(res.errors.length, 3);
  assert.deepEqual(res.errors[0], {
    severity: 'error',
    file: 'chapters/methods.tex',
    line: 18,
    message: 'Undefined control sequence.',
    source: '\\unknowncmd',
  });
  assert.deepEqual(res.errors[1], {
    severity: 'error',
    file: 'main.tex',
    line: 77,
    message: "LaTeX Error: File `missing.png' not found.",
  });
  assert.equal(res.errors[2].file, 'main.tex');
  assert.equal(res.errors[2].line, 102);
  assert.match(res.errors[2].message, /Package graphicx Error: File `plot\.pdf' not found: using draft setting\./);
  assert.equal(res.errors[2].source, '\\includegraphics{plot.pdf}');
});

test('parseLatexLog extracts LaTeX, Package, Class, Font, box, and biber/bibtex warnings and errors', () => {
  const log = [
    '(/compile/main.tex',
    "LaTeX Warning: Citation `smith2020' on page 2 undefined on input line 31.",
    'Package hyperref Warning: Token not allowed in a PDF string (Unicode):',
    '(hyperref)                removing `\\textbf\' on input line 44.',
    'Class acmart Warning: Sample class warning on input line 5.',
    'LaTeX Font Warning: Font shape `OT1/cmr/bx/sc\' undefined',
    '              using `OT1/cmr/bx/n\' instead on input line 60.',
    'Overfull \\hbox (14.2pt too wide) in paragraph at lines 88--92',
    'Underfull \\hbox (badness 10000) in paragraph at lines 101--105',
    'WARN - BibTeX subsystem: entry foo has missing year on line 12',
    'ERROR - BibTeX subsystem: syntax error in file references.bib line 99',
    'Warning--empty journal in doe2021',
    ')',
  ].join('\n');

  const res = parseLatexLog(log);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].file, 'references.bib');
  assert.equal(res.errors[0].line, 99);
  assert.match(res.errors[0].message, /syntax error/);

  assert.equal(res.warnings.length, 8);
  assert.equal(res.warnings[0].file, 'main.tex');
  assert.equal(res.warnings[0].line, 31);
  assert.match(res.warnings[0].message, /Citation `smith2020'/);

  assert.equal(res.warnings[1].line, 44);
  assert.match(res.warnings[1].message, /Package hyperref Warning:.*removing `\\textbf'/);

  assert.equal(res.warnings[2].line, 5);
  assert.match(res.warnings[2].message, /Class acmart Warning:/);

  assert.equal(res.warnings[3].line, 60);
  assert.match(res.warnings[3].message, /LaTeX Font Warning:.*using/);

  assert.equal(res.warnings[4].line, 88);
  assert.match(res.warnings[4].message, /Overfull \\hbox/);

  assert.equal(res.warnings[5].line, 101);
  assert.match(res.warnings[5].message, /Underfull \\hbox/);

  assert.equal(res.warnings[6].line, 12);
  assert.match(res.warnings[6].message, /missing year/);

  assert.match(res.warnings[7].message, /BibTeX Warning: empty journal in doe2021/);
});

test('parseLatexLog deduplicates identical consecutive diagnostics and keeps single-line messages', () => {
  const log = [
    '(/compile/main.tex',
    'Overfull \\hbox (5.0pt too wide) in paragraph at lines 10--12',
    'Overfull \\hbox (5.0pt too wide) in paragraph at lines 10--12',
    'Overfull \\hbox (6.0pt too wide) in paragraph at lines 20--22',
    ')',
  ].join('\n');

  const res = parseLatexLog(log);
  assert.equal(res.warnings.length, 2);
  assert.equal(res.warnings[0].line, 10);
  assert.equal(res.warnings[1].line, 20);
  for (const w of res.warnings) {
    assert.ok(!w.message.includes('\n'));
  }
});

// ---------------------------------------------------------------------------
// sliceTextLines
// ---------------------------------------------------------------------------

test('sliceTextLines returns full content when no bounds are given', () => {
  const text = 'line 1\nline 2\nline 3\n';
  const res = sliceTextLines(text);
  assert.deepEqual(res, {
    content: 'line 1\nline 2\nline 3\n',
    startLine: 1,
    endLine: 3,
    totalLines: 3,
    truncated: false,
  });
});

test('sliceTextLines handles startLine, endLine, maxLines, empty input, and past-EOF start', () => {
  const text = 'a\nb\nc\nd\ne\n';

  assert.deepEqual(sliceTextLines(text, { startLine: 2, endLine: 4 }), {
    content: 'b\nc\nd\n',
    startLine: 2,
    endLine: 4,
    totalLines: 5,
    truncated: true,
  });

  assert.deepEqual(sliceTextLines(text, { startLine: 2, maxLines: 2 }), {
    content: 'b\nc\n',
    startLine: 2,
    endLine: 3,
    totalLines: 5,
    truncated: true,
  });

  assert.deepEqual(sliceTextLines(text, { startLine: 4, maxLines: 10 }), {
    content: 'd\ne\n',
    startLine: 4,
    endLine: 5,
    totalLines: 5,
    truncated: false,
  });

  assert.deepEqual(sliceTextLines(text, { startLine: 10 }), {
    content: '',
    startLine: 10,
    endLine: 9,
    totalLines: 5,
    truncated: false,
  });

  assert.deepEqual(sliceTextLines(''), {
    content: '',
    startLine: 1,
    endLine: 0,
    totalLines: 0,
    truncated: false,
  });

  // Preserves absence of trailing newline at EOF
  assert.equal(sliceTextLines('x\ny', { startLine: 1, endLine: 2 }).content, 'x\ny');
});

test('sliceTextLines rejects invalid bounds', () => {
  assert.throws(() => sliceTextLines('a\nb', { startLine: 0 }), /startLine/);
  assert.throws(() => sliceTextLines('a\nb', { startLine: -1 }), /startLine/);
  assert.throws(() => sliceTextLines('a\nb', { startLine: 3, endLine: 2 }), /endLine/);
  assert.throws(() => sliceTextLines('a\nb', { maxLines: 0 }), /maxLines/);
});

// ---------------------------------------------------------------------------
// parseLatexOutline
// ---------------------------------------------------------------------------

test('parseLatexOutline follows \\input, \\include, and \\subfile in reading order with cycle protection', () => {
  const files = [
    {
      path: 'main.tex',
      content: [
        '\\documentclass{book}',
        '\\begin{document}',
        '\\part{Foundations}',
        '\\chapter[Short]{Introduction \\& Motivation}',
        '\\input{sections/bg}',
        '% \\section{Commented Out}',
        '\\include{sections/methods}',
        '\\subfile{sections/eval.tex}',
        '\\end{document}',
      ].join('\n'),
    },
    {
      path: 'sections/bg.tex',
      content: [
        '\\section{Background}',
        'Text with 50\\% rate \\subsection*{Related Work}',
        '\\input{main}', // cycle back to root!
      ].join('\n'),
    },
    {
      path: 'sections/methods.tex',
      content: [
        '\\section{Methods}',
        '\\subsubsection{Algorithm}',
        '\\paragraph{Complexity}',
      ].join('\n'),
    },
    {
      path: 'sections/eval.tex',
      content: '\\section[Eval]{Evaluation}\n',
    },
    {
      path: 'appendix_orphan.tex',
      content: '\\section{Orphan Appendix}\n',
    },
  ];

  const autoOutline = parseLatexOutline(files);
  assert.deepEqual(
    autoOutline.map((e) => `${e.level}:${e.command}:${e.title}@${e.file}:${e.line}`),
    [
      '0:part:Foundations@main.tex:3',
      '1:chapter:Introduction \\& Motivation@main.tex:4',
      '2:section:Background@sections/bg.tex:1',
      '3:subsection*:Related Work@sections/bg.tex:2',
      '2:section:Methods@sections/methods.tex:1',
      '4:subsubsection:Algorithm@sections/methods.tex:2',
      '5:paragraph:Complexity@sections/methods.tex:3',
      '2:section:Evaluation@sections/eval.tex:1',
      '2:section:Orphan Appendix@appendix_orphan.tex:1',
    ],
  );

  // Explicit rootFile emits only what is reachable from that root
  const explicitOutline = parseLatexOutline(files, { rootFile: 'main.tex' });
  assert.equal(explicitOutline.some((e) => e.file === 'appendix_orphan.tex'), false);
  assert.equal(explicitOutline.length, 8);

  // Missing explicit rootFile throws
  assert.throws(() => parseLatexOutline(files, { rootFile: 'missing.tex' }), /Root file not found/);
});

// ---------------------------------------------------------------------------
// searchProjectFiles
// ---------------------------------------------------------------------------

test('searchProjectFiles supports literal, regex, case sensitivity, pathGlob, contextLines, and maxMatches', () => {
  const files = [
    { path: 'main.tex', content: 'Line 1\nSee \\cite{alpha2025}\nLine 3\nAlpha test\n' },
    { path: 'sections/intro.tex', content: 'Intro line\nALPHA appears here\nLast line\n' },
    { path: 'references.bib', content: '@article{alpha2025,\n  title={Alpha Paper}\n}\n' },
  ];

  // Literal case-insensitive default
  const ci = searchProjectFiles(files, 'alpha');
  assert.equal(ci.regex, false);
  assert.equal(ci.caseSensitive, false);
  assert.equal(ci.filesSearched, 3);
  assert.equal(ci.totalMatches, 5);
  assert.equal(ci.truncated, false);
  assert.equal(ci.matches[0].file, 'main.tex');
  assert.equal(ci.matches[0].line, 2);
  assert.equal(ci.matches[0].column, 11);

  // Case-sensitive
  const cs = searchProjectFiles(files, 'ALPHA', { caseSensitive: true });
  assert.equal(cs.totalMatches, 1);
  assert.equal(cs.matches[0].file, 'sections/intro.tex');
  assert.equal(cs.matches[0].line, 2);

  // Regex + pathGlob + contextLines
  const rx = searchProjectFiles(files, '\\\\cite\\{[a-z0-9]+\\}', {
    regex: true,
    pathGlob: '*.tex',
    contextLines: 1,
  });
  assert.equal(rx.filesSearched, 2);
  assert.equal(rx.totalMatches, 1);
  assert.deepEqual(rx.matches[0].before, ['Line 1']);
  assert.deepEqual(rx.matches[0].after, ['Line 3']);

  // Directory glob
  const dirGlob = searchProjectFiles(files, 'alpha', { pathGlob: 'sections/*' });
  assert.equal(dirGlob.filesSearched, 1);
  assert.equal(dirGlob.totalMatches, 1);

  // Truncation via maxMatches
  const capped = searchProjectFiles(files, 'alpha', { maxMatches: 2 });
  assert.equal(capped.totalMatches, 5);
  assert.equal(capped.matches.length, 2);
  assert.equal(capped.truncated, true);

  // Invalid regex throws clear error
  assert.throws(() => searchProjectFiles(files, '[unclosed', { regex: true }), /Invalid search regex/);
  assert.throws(() => searchProjectFiles(files, ''), /must not be empty/);
});
