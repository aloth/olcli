import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  OverleafClient,
  OtEditConflictError,
  OtPermissionError,
  OtUnsupportedFormatError,
  applyHistoryOtTextOperation,
  buildHistoryOtOperations,
  computeTextOps,
  chunkTextOps,
  extractHistoryOtVisibleContent,
  merge3Way,
  planSearchReplace,
  normalizeLineEndings,
  isEditableTextBuffer,
  type HistoryOtSnapshot,
  type HistoryOtTextOperation
} from '../src/index.js';
import { applyTextOps } from '../src/tracked-changes.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function runOlcli(args: string[]) {
  const home = mkdtempSync(join(tmpdir(), 'olcli-ot-'));
  const base: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('OVERLEAF_') || k.startsWith('OLCLI_')) continue;
    base[k] = v;
  }
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), join(ROOT, 'src', 'cli.ts'), ...args], {
    encoding: 'utf-8',
    cwd: home,
    env: { ...base, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), NODE_NO_WARNINGS: '1', NO_COLOR: '1' }
  });
}

// ---------------------------------------------------------------------------
// Pure OT diff & chunking helpers
// ---------------------------------------------------------------------------

test('computeTextOps returns empty array for identical text', () => {
  assert.deepEqual(computeTextOps('hello\nworld', 'hello\nworld'), []);
});

test('computeTextOps computes minimal ops for ASCII, Chinese, and LaTeX edits', () => {
  const cases: Array<[string, string]> = [
    ['', '\\documentclass{article}\n'],
    ['\\section{Intro}\n', ''],
    ['foo bar baz', 'foo quux baz'],
    ['本文研究深度学习方法。', '本文研究大语言模型推理方法。'],
    ['\\begin{equation}\nx = y + 1\n\\end{equation}\n', '\\begin{equation}\nx = z + 2\n\\end{equation}\n'],
    ['alpha 😀 beta', 'alpha 🚀 gamma']
  ];

  for (const [before, after] of cases) {
    const ops = computeTextOps(before, after);
    assert.equal(applyTextOps(before, ops), after);
    assert.ok(ops.length > 0);
  }
});

test('computeTextOps handles large multi-section documents via line-level hunk isolation', () => {
  const section = (n: number, body: string) => `\\section{Section ${n}}\n${body}\n${'Lorem ipsum dolor sit amet, consectetur adipiscing elit.\n'.repeat(12)}`;
  const before = Array.from({ length: 12 }, (_, i) => section(i + 1, `Original paragraph ${i + 1}.`)).join('\n');
  const after = Array.from({ length: 12 }, (_, i) =>
    section(i + 1, i === 2 || i === 9 ? `Revised paragraph ${i + 1} with citations \\cite{ref${i}}.` : `Original paragraph ${i + 1}.`)
  ).join('\n');

  assert.ok(before.length > 6000);
  const ops = computeTextOps(before, after);
  assert.equal(applyTextOps(before, ops), after);
  // Only the two edited paragraphs should be touched, far smaller than replacing the whole doc.
  const totalTouched = ops.reduce((sum, op) => sum + (op.i?.length ?? 0) + (op.d?.length ?? 0), 0);
  assert.ok(totalTouched < 200, `expected minimal OT diff, got ${totalTouched} chars`);
});

test('chunkTextOps splits oversized inserts and deletes without breaking surrogate pairs', () => {
  const bigUnicode = '实验结果🚀'.repeat(400);
  const insertOps = computeTextOps('', bigUnicode);
  const insertBatches = chunkTextOps(insertOps, 512);
  assert.ok(insertBatches.length > 3);

  let doc = '';
  for (const batch of insertBatches) {
    doc = applyTextOps(doc, batch);
  }
  assert.equal(doc, bigUnicode);

  const deleteOps = computeTextOps(bigUnicode, '');
  const deleteBatches = chunkTextOps(deleteOps, 512);
  assert.ok(deleteBatches.length > 3);

  for (const batch of deleteBatches) {
    doc = applyTextOps(doc, batch);
  }
  assert.equal(doc, '');
});

test('planSearchReplace handles unique match, shared prefix/suffix trimming, occurrence, replaceAll, and ambiguity', () => {
  const doc = 'line 1: old value here\nline 2: keep\nline 3: old value here\n';

  // Ambiguous without occurrence/replaceAll
  assert.throws(() => planSearchReplace(doc, 'old value', 'new value'), /matched 2 times.*line 1:9.*line 3:9/);

  // Specific occurrence
  const second = planSearchReplace(doc, 'old value here', 'new value here', { occurrence: 2 });
  assert.equal(second.changed, true);
  assert.equal(second.replacedCount, 1);
  assert.equal(second.content, 'line 1: old value here\nline 2: keep\nline 3: new value here\n');
  // Shared suffix " value here" should not be deleted/reinserted
  assert.deepEqual(second.ops, [
    { p: 44, d: 'old' },
    { p: 44, i: 'new' }
  ]);
  assert.equal(applyTextOps(doc, second.ops), second.content);

  // Replace all with length change
  const all = planSearchReplace(doc, 'old', 'updated', { replaceAll: true });
  assert.equal(all.replacedCount, 2);
  assert.equal(all.content, 'line 1: updated value here\nline 2: keep\nline 3: updated value here\n');
  assert.equal(applyTextOps(doc, all.ops), all.content);

  // Unchanged
  const noop = planSearchReplace(doc, 'keep', 'keep');
  assert.equal(noop.changed, false);
  assert.deepEqual(noop.ops, []);
});

test('computeTextOps avoids splitting English words mid-word while keeping Chinese and pure inserts tight', () => {
  assert.deepEqual(computeTextOps('original line', 'edited line via OT'), [
    { p: 0, d: 'original' },
    { p: 0, i: 'edited' },
    { p: 11, i: ' via OT' }
  ]);
  assert.deepEqual(computeTextOps('cat', 'cats'), [{ p: 3, i: 's' }]);
  assert.deepEqual(computeTextOps('本文研究深度学习方法。', '本文研究大语言模型推理方法。'), [
    { p: 4, d: '深度学习' },
    { p: 4, i: '大语言模型推理' }
  ]);
});

test('normalizeLineEndings and isEditableTextBuffer classify text vs binary accurately', () => {
  assert.equal(normalizeLineEndings('a\r\nb\rc\n'), 'a\nb\nc\n');
  assert.equal(isEditableTextBuffer(Buffer.from('\\section{中文测试}\n', 'utf-8')), true);
  assert.equal(isEditableTextBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a])), false);
  assert.equal(isEditableTextBuffer(Buffer.from([0xff, 0xfe, 0xfd])), false);
});

// ---------------------------------------------------------------------------
// OverleafClient OT methods (mocked socket & HTTP)
// ---------------------------------------------------------------------------

function makeOtClient(
  initialContent: string,
  opts: {
    type?: 'sharejs-text-ot' | 'history-ot' | string;
    trackedChanges?: HistoryOtSnapshot['trackedChanges'];
    permissionsLevel?: string;
    version?: number;
    accountUserId?: string;
    accountEmail?: string;
    owner?: { _id: string; email: string };
  } = {}
) {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'csrf-tok' });
  if (opts.accountUserId !== undefined) client.accountUserId = opts.accountUserId;
  if (opts.accountEmail !== undefined) client.accountEmail = opts.accountEmail;
  const docs: Record<
    string,
    {
      content: string;
      trackedChanges: NonNullable<HistoryOtSnapshot['trackedChanges']>;
      version: number;
      type: string;
    }
  > = {
    d1: {
      content: initialContent,
      trackedChanges: (opts.trackedChanges ?? []).map(c => ({
        range: { ...c.range },
        tracking: { ...c.tracking }
      })),
      version: opts.version ?? 10,
      type: opts.type ?? 'sharejs-text-ot'
    }
  };
  const state = {
    docs,
    otUpdates: [] as any[],
    uploads: [] as any[],
    createdDocs: [] as any[],
    createdFolders: [] as any[],
    rootFolder: {
      _id: 'root1',
      name: 'rootFolder',
      docs: [{ _id: 'd1', name: 'main.tex' }],
      fileRefs: [{ _id: 'f1', name: 'fig.png' }],
      folders: [] as any[]
    }
  };

  client.getProjectInfo = async () => ({
    id: 'p1',
    name: 'Paper',
    ...(opts.owner ? { owner: opts.owner } : {}),
    rootFolder: [state.rootFolder]
  });
  client.getFolderTreeFromSocket = async () => ({ '': 'root1' });
  client.openProjectSocket = async () => ({ sid: 'sid1', projectId: 'p1', permissionsLevel: opts.permissionsLevel ?? 'owner' });
  client.closeProjectSocket = async () => {};
  client.joinDocument = async (_s: object, docId: string) => {
    const d = docs[docId];
    if (!d) throw new Error(`Unknown doc ${docId}`);
    if (d.type === 'history-ot') {
      return {
        docId,
        content: d.content,
        lines: d.content.split('\n'),
        version: d.version,
        type: d.type,
        ranges: { content: d.content, trackedChanges: d.trackedChanges }
      };
    }
    return { docId, content: d.content, lines: d.content.split('\n'), version: d.version, type: d.type, ranges: {} };
  };
  client.socketRpc = async (_s: object, name: string, args: any[]) => {
    if (name === 'applyOtUpdate') {
      const [docId, payload] = args;
      const d = docs[docId];
      assert.equal(payload.v, d.version, 'version must match current doc version');
      state.otUpdates.push({ docId, payload });
      if (d.type === 'history-ot') {
        let snap: HistoryOtSnapshot = { content: d.content, trackedChanges: d.trackedChanges };
        for (const op of payload.op as HistoryOtTextOperation[]) {
          snap = applyHistoryOtTextOperation(snap, op);
        }
        d.content = snap.content;
        d.trackedChanges = snap.trackedChanges ?? [];
      } else {
        d.content = applyTextOps(d.content, payload.op);
      }
      d.version++;
      return [];
    }
    throw new Error(`Unexpected socketRpc: ${name}`);
  };
  client.uploadFile = async (_projectId: string, _folderId: string | null, fileName: string, content: Buffer) => {
    state.uploads.push({ fileName, content });
    return { success: true, entityId: 'up1', entityType: 'file' };
  };
  client.createFolder = async (_projectId: string, parentId: string, name: string) => {
    const id = `folder_${state.createdFolders.length + 1}`;
    state.createdFolders.push({ parentId, name, id });
    return id;
  };
  client.createDoc = async (_projectId: string, parentId: string, name: string) => {
    const id = `newdoc_${state.createdDocs.length + 1}`;
    state.createdDocs.push({ parentId, name, id });
    docs[id] = { content: '', trackedChanges: [], version: 0, type: 'sharejs-text-ot' };
    return id;
  };

  return { client: client as OverleafClient, state };
}

test('editDoc applies minimal OT ops without calling uploadFile', async () => {
  const { client, state } = makeOtClient('\\section{Intro}\nOld sentence.\n');
  const res = await client.editDoc('p1', 'main.tex', { content: '\\section{Intro}\nNew sentence.\n' });

  assert.equal(res.mode, 'ot');
  assert.equal(res.changed, true);
  assert.equal(res.created, false);
  assert.equal(res.tracked, false);
  assert.equal(res.versionBefore, 10);
  assert.equal(res.versionAfter, 11);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.otUpdates.length, 1);
  assert.equal(state.otUpdates[0].payload.meta, undefined);
  assert.equal(state.docs.d1.content, '\\section{Intro}\nNew sentence.\n');
});

test('editDoc with track=true sends meta.tc seed for Tracked Changes', async () => {
  const { client, state } = makeOtClient('We propose method A.\n');
  const res = await client.editDoc('p1', 'main.tex', { oldText: 'method A', newText: 'method B' }, { track: true });

  assert.equal(res.tracked, true);
  assert.equal(state.otUpdates.length, 1);
  assert.match(state.otUpdates[0].payload.meta.tc, /^[0-9a-f]{18}$/);
  assert.deepEqual(state.otUpdates[0].payload.op, [
    { p: 18, d: 'A' },
    { p: 18, i: 'B' }
  ]);
  assert.equal(state.docs.d1.content, 'We propose method B.\n');
});

test('editDoc sends nothing when content is unchanged', async () => {
  const { client, state } = makeOtClient('same\n');
  const res = await client.editDoc('p1', 'main.tex', { content: 'same\r\n' });
  assert.equal(res.changed, false);
  assert.equal(res.opCount, 0);
  assert.equal(state.otUpdates.length, 0);
  assert.equal(state.uploads.length, 0);
});

test('editDoc refuses stale expectedVersion with OtEditConflictError', async () => {
  const { client, state } = makeOtClient('hello\n', { version: 7 });
  const plan = await client.planDocEdit('p1', 'main.tex', { oldText: 'hello', newText: 'world' });
  assert.equal(plan.version, 7);
  state.docs.d1.version = 8;

  await assert.rejects(
    client.editDoc('p1', 'main.tex', { oldText: 'hello', newText: 'world' }, { expectedVersion: plan.version! }),
    OtEditConflictError
  );
  assert.equal(state.otUpdates.length, 0);
});

test('editDoc supports history-ot docs for both untracked and tracked edits, preserving existing tracked deletions', async () => {
  // Snapshot holds "foo bar baz\n" where "bar" [4, 7) is a collaborator's pending tracked deletion.
  // Visible text is therefore "foo  baz\n".
  const existingDelete = [{ range: { pos: 4, length: 3 }, tracking: { type: 'delete', userId: 'coauthor-1', ts: '2026-10-01T00:00:00.000Z' } }];
  const { client, state } = makeOtClient('foo bar baz\n', {
    type: 'history-ot',
    trackedChanges: existingDelete,
    accountUserId: 'user-me'
  });

  // readDoc returns visible content (not raw snapshot)
  const doc = await client.readDoc('p1', 'main.tex');
  assert.equal(doc.type, 'history-ot');
  assert.equal(doc.content, 'foo  baz\n');

  // Untracked edit on history-ot: replace visible "baz" -> "quux", leaving collaborator's tracked delete "bar" intact
  const untracked = await client.editDoc('p1', 'main.tex', { oldText: 'baz', newText: 'quux' });
  assert.equal(untracked.mode, 'ot');
  assert.equal(untracked.docType, 'history-ot');
  assert.equal(untracked.tracked, false);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.otUpdates.length, 1);
  assert.deepEqual(state.otUpdates[0].payload.op, [{ textOperation: [8, -3, 'quux', 1] }]);
  assert.equal(state.docs.d1.content, 'foo bar quux\n');
  assert.equal(extractHistoryOtVisibleContent({ content: state.docs.d1.content, trackedChanges: state.docs.d1.trackedChanges }), 'foo  quux\n');
  assert.equal(state.docs.d1.trackedChanges.length, 1);
  assert.equal(state.docs.d1.trackedChanges[0].tracking.userId, 'coauthor-1');

  // Tracked edit on history-ot: emits { r, tracking: delete } and { i, tracking: insert }, no meta.tc
  // Word-level diff keeps "foo" -> "hello" as one clean whole-word replacement.
  const tracked = await client.editDoc('p1', 'main.tex', { oldText: 'foo', newText: 'hello' }, { track: true });
  assert.equal(tracked.tracked, true);
  assert.equal(tracked.docType, 'history-ot');
  assert.equal(state.otUpdates.length, 2);
  assert.equal(state.otUpdates[1].payload.meta, undefined);
  const scanOps = state.otUpdates[1].payload.op[0].textOperation;
  assert.equal(scanOps[0].r, 3);
  assert.equal(scanOps[0].tracking.type, 'delete');
  assert.equal(scanOps[0].tracking.userId, 'user-me');
  assert.equal(scanOps[1].i, 'hello');
  assert.equal(scanOps[1].tracking.type, 'insert');
  assert.equal(scanOps[1].tracking.userId, 'user-me');
  // Snapshot keeps deleted "foo" + inserted "hello" + existing deleted "bar" + " quux\n"
  assert.equal(extractHistoryOtVisibleContent({ content: state.docs.d1.content, trackedChanges: state.docs.d1.trackedChanges }), 'hello  quux\n');
});

test('history-ot edits spanning an embedded tracked-delete preserve the existing deletion and support multi-batch chunking', async () => {
  const snap: HistoryOtSnapshot = {
    content: 'A B[DEL]C D\n',
    trackedChanges: [{ range: { pos: 3, length: 5 }, tracking: { type: 'delete', userId: 'u2', ts: '2026-10-01T00:00:00.000Z' } }]
  };
  assert.equal(extractHistoryOtVisibleContent(snap), 'A BC D\n');

  // Deleting visible "BC" straddles the embedded "[DEL]" range, preserving "[DEL]" untouched
  const ops = computeTextOps('A BC D\n', 'A X D\n');
  const histOps = buildHistoryOtOperations(snap, [ops]);
  assert.deepEqual(histOps, [{ textOperation: [2, -1, 5, -1, 'X', 3] }]);
  const after = applyHistoryOtTextOperation(snap, histOps[0]);
  assert.equal(after.content, 'A [DEL]X D\n');
  assert.equal(extractHistoryOtVisibleContent(after), 'A X D\n');

  // Chunked tracked edit over history-ot
  const big = '中文段落测试。\n'.repeat(120);
  const { client, state } = makeOtClient('', {
    type: 'history-ot',
    accountEmail: 'me@example.org',
    owner: { _id: 'owner-id-1', email: 'me@example.org' }
  });
  const res = await client.editDoc('p1', 'main.tex', { content: big }, { track: true, maxBatchBytes: 512 });
  assert.ok(res.batchCount > 2);
  assert.equal(res.docType, 'history-ot');
  assert.equal(extractHistoryOtVisibleContent({ content: state.docs.d1.content, trackedChanges: state.docs.d1.trackedChanges }), big);

  // Non-BMP characters (4-byte emoji) are rejected cleanly for history-ot
  await assert.rejects(
    client.editDoc('p1', 'main.tex', { content: 'bad 🚀 emoji\n' }),
    /non-BMP/
  );
});

test('editDoc on history-ot requires a user id when track=true and refuses unknown future OT formats', async () => {
  const noUser = makeOtClient('hello\n', { type: 'history-ot' });
  await assert.rejects(
    noUser.client.editDoc('p1', 'main.tex', { content: 'world\n' }, { track: true }),
    /ol-user_id/
  );

  const unknownFmt = makeOtClient('hello\n', { type: 'future-ot-v9' });
  await assert.rejects(
    unknownFmt.client.editDoc('p1', 'main.tex', { content: 'world\n' }),
    OtUnsupportedFormatError
  );
});

test('editDoc enforces permissions for untracked vs tracked edits', async () => {
  const reviewOnly = makeOtClient('hello\n', { permissionsLevel: 'readAndReview' });
  await assert.rejects(reviewOnly.client.editDoc('p1', 'main.tex', { content: 'world\n' }), OtPermissionError);
  const trackedRes = await reviewOnly.client.editDoc('p1', 'main.tex', { content: 'world\n' }, { track: true });
  assert.equal(trackedRes.changed, true);

  const readOnly = makeOtClient('hello\n', { permissionsLevel: 'readOnly' });
  await assert.rejects(readOnly.client.editDoc('p1', 'main.tex', { content: 'world\n' }, { track: true }), OtPermissionError);
});

test('editDoc with createIfMissing creates folders + empty doc via POST /doc and populates via OT', async () => {
  const { client, state } = makeOtClient('main\n');
  const res = await client.editDoc('p1', 'sections/method.tex', { content: '\\section{Method}\n' }, { createIfMissing: true });

  assert.equal(res.created, true);
  assert.equal(res.changed, true);
  assert.equal(state.uploads.length, 0);
  assert.equal(state.createdFolders.length, 1);
  assert.equal(state.createdFolders[0].name, 'sections');
  assert.equal(state.createdDocs.length, 1);
  assert.equal(state.createdDocs[0].name, 'method.tex');
  assert.equal(state.docs.newdoc_1.content, '\\section{Method}\n');
});

test('editDoc chunks large edits across sequential applyOtUpdate versions', async () => {
  const { client, state } = makeOtClient('', { version: 3 });
  const big = 'LaTeX line content.\n'.repeat(200);
  const res = await client.editDoc('p1', 'main.tex', { content: big }, { maxBatchBytes: 512 });

  assert.ok(res.batchCount > 2);
  assert.equal(res.versionBefore, 3);
  assert.equal(res.versionAfter, 3 + res.batchCount);
  assert.equal(state.docs.d1.content, big);
});

test('pushFileOt edits text docs via OT and falls back to upload only for binary / stored-file / history-ot', async () => {
  const { client, state } = makeOtClient('before\n');

  // Editable text doc -> OT, zero upload calls
  const textRes = await client.pushFileOt('p1', 'main.tex', Buffer.from('after\n', 'utf-8'));
  assert.equal(textRes.mode, 'ot');
  assert.equal(state.uploads.length, 0);
  assert.equal(state.docs.d1.content, 'after\n');

  // Binary file -> upload fallback
  const binRes = await client.pushFileOt('p1', 'figures/new.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  assert.equal(binRes.mode, 'upload');
  if (binRes.mode === 'upload') assert.equal(binRes.reason, 'binary');
  assert.equal(state.uploads.length, 1);

  // Strict binary -> throws
  await assert.rejects(
    client.pushFileOt('p1', 'figures/new.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), { fallbackToUpload: false }),
    /binary/
  );

  // Existing stored non-doc file -> upload fallback
  const storedRes = await client.pushFileOt('p1', 'fig.png', Buffer.from('text bytes', 'utf-8'));
  assert.equal(storedRes.mode, 'upload');
  if (storedRes.mode === 'upload') assert.equal(storedRes.reason, 'stored-file');

  // history-ot doc -> handled natively via OT (no upload fallback!)
  const hist = makeOtClient('before\n', { type: 'history-ot' });
  const histRes = await hist.client.pushFileOt('p1', 'main.tex', Buffer.from('after\n', 'utf-8'));
  assert.equal(histRes.mode, 'ot');
  if (histRes.mode === 'ot') assert.equal(histRes.docType, 'history-ot');
  assert.equal(hist.state.uploads.length, 0);
  assert.equal(hist.state.docs.d1.content, 'after\n');

  // Unknown future OT format -> upload fallback when allowed, throws when strict
  const unknown = makeOtClient('before\n', { type: 'future-ot-v9' });
  const unknownRes = await unknown.client.pushFileOt('p1', 'main.tex', Buffer.from('after\n', 'utf-8'));
  assert.equal(unknownRes.mode, 'upload');
  if (unknownRes.mode === 'upload') assert.equal(unknownRes.reason, 'unsupported-ot');
  await assert.rejects(
    unknown.client.pushFileOt('p1', 'main.tex', Buffer.from('after\n', 'utf-8'), { fallbackToUpload: false }),
    OtUnsupportedFormatError
  );
});

test('socketRpc surfaces otUpdateError packets immediately', async () => {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  client.postProjectSocketPacket = async () => {};
  client.pollProjectSocket = async () => ['5:::{"name":"otUpdateError","args":["update is too large"]}'];

  await assert.rejects(
    client.socketRpc({ sid: '1', projectId: 'p1', pollUrl: () => '' }, 'applyOtUpdate', ['d1', {}]),
    /otUpdateError.*update is too large/
  );
});

// ---------------------------------------------------------------------------
// CLI validation tests (offline)
// ---------------------------------------------------------------------------

test('olcli edit validates flag combinations with exit code 2 before authentication', () => {
  assert.equal(runOlcli(['edit', 'main.tex']).status, 2);
  assert.equal(runOlcli(['edit', 'main.tex', '--old', 'a']).status, 2);
  assert.equal(runOlcli(['edit', 'main.tex', '--from', 'a.tex', '--old', 'a', '--new', 'b']).status, 2);
  assert.equal(runOlcli(['edit', 'main.tex', '--old', 'a', '--new', 'b', '--occurrence', '1', '--all']).status, 2);
  assert.equal(runOlcli(['edit', 'main.tex', '--old', 'a', '--new', 'b', '--create']).status, 2);
  assert.equal(runOlcli(['edit', 'main.tex', '--old', 'a', '--new', 'b', '--occurrence', '0']).status, 2);

  // Valid edit args without session exit 4 (not signed in)
  assert.equal(runOlcli(['edit', 'main.tex', '--old', 'a', '--new', 'b']).status, 4);

  // Empty --old is refused upfront with exit 2
  assert.equal(runOlcli(['edit', 'main.tex', '--old', '', '--new', 'b']).status, 2);

  // Binary file passed to --from is refused upfront with exit 2
  const tmpDir = mkdtempSync(join(tmpdir(), 'olcli-bin-'));
  const binPath = join(tmpDir, 'pic.png');
  writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a]));
  const binRes = runOlcli(['edit', 'main.tex', '--from', binPath]);
  assert.equal(binRes.status, 2);
  assert.match(binRes.stderr, /binary/i);

  // --track without --ot is refused on push, sync, upload; --folder cannot combine with --ot
  assert.equal(runOlcli(['push', '--track']).status, 2);
  assert.equal(runOlcli(['sync', '--track']).status, 2);
  assert.equal(runOlcli(['upload', 'main.tex', '--track']).status, 2);
  assert.equal(runOlcli(['upload', 'main.tex', '--ot', '--folder', 'abc']).status, 2);
});

test('editDoc normalizes paths (./, //, backslashes), rejects empty paths, and supports verify=true read-back', async () => {
  const { client, state } = makeOtClient('hello world\n');
  const res = await client.editDoc('p1', './main.tex', { oldText: 'world', newText: 'Overleaf' }, { verify: true });
  assert.equal(res.path, 'main.tex');
  assert.equal(state.docs.d1.content, 'hello Overleaf\n');

  const readSlash = await client.readDoc('p1', '//main.tex');
  assert.equal(readSlash.content, 'hello Overleaf\n');

  await assert.rejects(client.editDoc('p1', '///', { content: 'x' }), /Invalid document path/);
});

// ---------------------------------------------------------------------------
// Concurrent editing & 3-way merge tests
// ---------------------------------------------------------------------------

test('merge3Way merges non-overlapping edits cleanly and flags overlapping or adjacent edits as conflicts', () => {
  const base = 'L1: title\nL2: intro\nL3: anchor\nL4: method\nL5: end\n';

  // Non-overlapping: coauthor edits L1, local edits L4 (separated by unchanged L2 & L3)
  const local = 'L1: title\nL2: intro\nL3: anchor\nL4: improved method\nL5: end\n';
  const remote = 'L1: revised title\nL2: intro\nL3: anchor\nL4: method\nL5: end\n';
  const ok = merge3Way(base, local, remote);
  assert.equal(ok.ok, true);
  assert.equal(ok.hadRemoteChanges, true);
  assert.equal(ok.merged, 'L1: revised title\nL2: intro\nL3: anchor\nL4: improved method\nL5: end\n');

  // Identical edit on both sides -> deduplicated cleanly
  const same = merge3Way(base, remote, remote);
  assert.equal(same.ok, true);
  assert.equal(same.merged, remote);

  // Same-line conflict (both edit L2 differently)
  const sameLine = merge3Way(
    base,
    base.replace('L2: intro', 'L2: local intro'),
    base.replace('L2: intro', 'L2: remote intro')
  );
  assert.equal(sameLine.ok, false);
  assert.equal(sameLine.conflicts.length, 1);
  assert.equal(sameLine.conflicts[0].baseStartLine, 2);

  // Adjacent-line conflict (remote edits L2, local edits L3 right next to it -> conservative conflict)
  const adjacent = merge3Way(
    base,
    base.replace('L3: anchor', 'L3: local'),
    base.replace('L2: intro', 'L2: remote')
  );
  assert.equal(adjacent.ok, false);
  assert.equal(adjacent.conflicts.length, 1);
  assert.equal(adjacent.conflicts[0].baseStartLine, 2);
  assert.equal(adjacent.conflicts[0].baseEndLine, 3);
});

test('editDoc with baseContent preserves coauthor edits on non-overlapping sections and refuses overlapping conflicts', async () => {
  const base = 'Sec 1: old\n\nSec 2: old\n';
  const remoteWithCoauthor = 'Sec 1: coauthor edit\n\nSec 2: old\n';
  const localWithMine = 'Sec 1: old\n\nSec 2: my edit\n';

  const { client, state } = makeOtClient(remoteWithCoauthor);
  const res = await client.editDoc('p1', 'main.tex', { content: localWithMine }, { baseContent: base });
  assert.equal(res.changed, true);
  assert.equal(res.mergedRemoteChanges, true);
  assert.equal(res.finalContent, 'Sec 1: coauthor edit\n\nSec 2: my edit\n');
  assert.equal(state.docs.d1.content, 'Sec 1: coauthor edit\n\nSec 2: my edit\n');
  // Only Sec 2 should be sent in the OT op (Sec 1 coauthor edit untouched!)
  assert.deepEqual(state.otUpdates[0].payload.op, [
    { p: 29, d: 'old' },
    { p: 29, i: 'my edit' }
  ]);

  // Overlapping conflict on Sec 1 -> refuses with OtEditConflictError, writes nothing
  const conflictLocal = 'Sec 1: my conflicting edit\n\nSec 2: old\n';
  const beforeCount = state.otUpdates.length;
  await assert.rejects(
    client.editDoc('p1', 'main.tex', { content: conflictLocal }, { baseContent: base }),
    OtEditConflictError
  );
  assert.equal(state.otUpdates.length, beforeCount);
});

test('sendOtUpdate waits for otUpdateApplied, catches delayed otUpdateError, and stops multi-batch on mid-flight concurrent ops', async () => {
  // 1. Delayed otUpdateError arriving on poll #2 after RPC ack on poll #1
  const errClient: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let lastId = 0;
  errClient.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) lastId = Number(m[1]);
  };
  let pollNum = 0;
  errClient.pollProjectSocket = async () => {
    pollNum++;
    if (pollNum === 1) return [`6:::${lastId}`];
    return ['5:::{"name":"otUpdateError","args":["Delete component does not match"]}'];
  };
  await assert.rejects(
    errClient.sendOtUpdate({ sid: '1', projectId: 'p1', pollUrl: () => '' }, 'd1', { doc: 'd1', op: [], v: 5 }),
    /otUpdateError.*Delete component does not match/
  );

  // 2. Multi-batch edit stops cleanly if a collaborator op lands during batch 1
  const multiClient: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let postedBatches = 0;
  multiClient.getProjectInfo = async () => ({ id: 'p1', name: 'Paper', rootFolder: [{ _id: 'r', name: 'root', docs: [{ _id: 'd1', name: 'main.tex' }], fileRefs: [], folders: [] }] });
  multiClient.openProjectSocket = async () => ({ sid: '1', projectId: 'p1', permissionsLevel: 'owner' });
  multiClient.closeProjectSocket = async () => {};
  multiClient.joinDocument = async () => ({ docId: 'd1', content: '', lines: [''], version: 5, type: 'sharejs-text-ot', ranges: {} });
  multiClient.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) {
      lastId = Number(m[1]);
      postedBatches++;
    }
  };
  multiClient.pollProjectSocket = async () => [
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":5,"op":[{"p":0,"i":"coauthor "}]}]}',
    `6:::${lastId}`,
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":6}]}'
  ];

  const big = 'LaTeX paragraph text.\n'.repeat(100);
  await assert.rejects(
    multiClient.editDoc('p1', 'main.tex', { content: big }, { maxBatchBytes: 512 }),
    OtEditConflictError
  );
  assert.equal(postedBatches, 1, 'must stop after batch 1 and never send stale batch 2');
});

test('encodeSocketIoEvent escapes non-ASCII as \\uXXXX and sendOtUpdate fails fast on 7::: session disconnect', async () => {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  const encoded: string = client.encodeSocketIoEvent(42, 'applyOtUpdate', ['d1', { op: [{ p: 0, i: '中文论文' }] }]);
  assert.match(encoded, /^5:42\+::/);
  assert.ok(/^[\x20-\x7e]+$/.test(encoded), 'encoded Socket.IO packet must be pure 7-bit ASCII');
  assert.equal(JSON.parse(encoded.slice('5:42+::'.length)).args[1].op[0].i, '中文论文');

  let polls = 0;
  client.postProjectSocketPacket = async () => {};
  client.pollProjectSocket = async () => {
    polls++;
    return ['7:::1+0'];
  };
  await assert.rejects(
    client.sendOtUpdate({ sid: '1', projectId: 'p1', pollUrl: () => '' }, 'd1', { doc: 'd1', op: [], v: 1 }),
    /closed the Socket\.IO session/
  );
  assert.equal(polls, 1, 'must fail immediately on 7:::1+0 without spinning extra polls');
});

test('planSearchReplace rejects overlapping matches in unique-match mode', () => {
  const doc = 'Col: A & A & A\\\\\n';
  assert.throws(
    () => planSearchReplace(doc, 'A & A', 'B & B'),
    /overlapping matches.*line 1:6.*line 1:10/
  );
  // Explicit occurrence or replaceAll still works deterministically
  const occ1 = planSearchReplace(doc, 'A & A', 'B & B', { occurrence: 1 });
  assert.equal(occ1.content, 'Col: B & B & A\\\\\n');
  const all = planSearchReplace(doc, 'A & A', 'B & B', { replaceAll: true });
  assert.equal(all.content, 'Col: B & B & A\\\\\n');
});

test('buildHistoryOtOperations enforces wire-byte cap even with per-op tracking metadata', () => {
  const words = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
  const revised = Array.from({ length: 60 }, (_, i) => (i % 2 === 0 ? `revised${i}` : `word${i}`)).join(' ');
  const snapshot: HistoryOtSnapshot = {
    content: words,
    trackedChanges: [{ range: { pos: 6, length: 5 }, tracking: { type: 'delete', userId: 'u-other', ts: '2026-01-01T00:00:00.000Z' } }]
  };
  const visibleBefore = extractHistoryOtVisibleContent(snapshot);
  const target = visibleBefore.replaceAll('word', 'term');
  const shareBatches = chunkTextOps(computeTextOps(visibleBefore, target), 4096);
  // ShareJS ops fit in 1 batch, but adding tracking metadata per op exceeds 900 bytes.
  assert.equal(shareBatches.length, 1);

  const historyOps = buildHistoryOtOperations(
    snapshot,
    shareBatches,
    { userId: '68edf6a68fd76ae269823cdd', ts: '2026-12-07T00:00:00.000Z' },
    900
  );
  assert.ok(historyOps.length > 2, `expected tracked history-ot ops to split under 900B cap, got ${historyOps.length}`);

  let snap = snapshot;
  for (const op of historyOps) {
    const wire = JSON.stringify(op).replace(/[\u0080-\uffff]/g, () => '\\u0000');
    assert.ok(Buffer.byteLength(wire, 'utf-8') <= 900, `history-ot batch exceeded cap: ${Buffer.byteLength(wire, 'utf-8')} bytes`);
    snap = applyHistoryOtTextOperation(snap, op);
  }
  assert.equal(extractHistoryOtVisibleContent(snap), target);
  // Existing collaborator tracked delete must still be preserved untouched
  assert.ok(snap.trackedChanges?.some(c => c.tracking.userId === 'u-other' && c.tracking.type === 'delete'));

  // Also test a single oversized tracked insert pushed over cap
  const bigInsertSnap: HistoryOtSnapshot = { content: '' };
  const bigInsert = '中文测试内容'.repeat(80);
  const singleShareBatch = [[{ p: 0, i: bigInsert }]];
  const splitHistory = buildHistoryOtOperations(
    bigInsertSnap,
    singleShareBatch,
    { userId: '68edf6a68fd76ae269823cdd', ts: '2026-12-07T00:00:00.000Z' },
    600
  );
  assert.ok(splitHistory.length > 3);
  let snap2 = bigInsertSnap;
  for (const op of splitHistory) {
    const wire = JSON.stringify(op).replace(/[\u0080-\uffff]/g, () => '\\u0000');
    assert.ok(Buffer.byteLength(wire, 'utf-8') <= 600);
    snap2 = applyHistoryOtTextOperation(snap2, op);
  }
  assert.equal(extractHistoryOtVisibleContent(snap2), bigInsert);
  void revised;
});

test('editDoc reconciles single-batch in-flight concurrent collaborator edits by re-joining for true finalContent', async () => {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let lastId = 0;
  let joinCount = 0;
  client.getProjectInfo = async () => ({
    id: 'p1',
    name: 'Paper',
    rootFolder: [{ _id: 'r', name: 'root', docs: [{ _id: 'd1', name: 'main.tex' }], fileRefs: [], folders: [] }]
  });
  client.openProjectSocket = async () => ({ sid: '1', projectId: 'p1', permissionsLevel: 'owner' });
  client.closeProjectSocket = async () => {};
  client.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) lastId = Number(m[1]);
  };
  client.joinDocument = async () => {
    joinCount++;
    if (joinCount === 1) {
      return { docId: 'd1', content: 'Sec 1: orig\n\nSec 2: old\n', lines: ['Sec 1: orig', '', 'Sec 2: old', ''], version: 10, type: 'sharejs-text-ot', ranges: {} };
    }
    // After server-side OT merge, remote has BOTH collaborator's Sec 1 edit and our Sec 2 edit at v12!
    return {
      docId: 'd1',
      content: 'Sec 1: coauthor live edit\n\nSec 2: mine\n',
      lines: ['Sec 1: coauthor live edit', '', 'Sec 2: mine', ''],
      version: 12,
      type: 'sharejs-text-ot',
      ranges: {}
    };
  };
  client.pollProjectSocket = async () => [
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":10,"op":[{"p":7,"d":"orig"},{"p":7,"i":"coauthor live edit"}]}]}',
    `6:::${lastId}`,
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":11}]}'
  ];

  const res = await client.editDoc('p1', 'main.tex', { oldText: 'Sec 2: old', newText: 'Sec 2: mine' });
  assert.equal(joinCount, 2, 'must re-join once to capture true post-OT-merge content');
  assert.equal(res.concurrentRemoteEdit, true);
  assert.equal(res.mergedRemoteChanges, true);
  assert.equal(res.versionBefore, 10);
  assert.equal(res.versionAfter, 12);
  assert.equal(res.finalContent, 'Sec 1: coauthor live edit\n\nSec 2: mine\n');
});

test('editDoc aborts multi-batch edit before batch 1 if a collaborator op arrives in the joinDoc poll frame', async () => {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let lastId = 0;
  let applyPosts = 0;
  client.getProjectInfo = async () => ({
    id: 'p1',
    name: 'Paper',
    rootFolder: [{ _id: 'r', name: 'root', docs: [{ _id: 'd1', name: 'main.tex' }], fileRefs: [], folders: [] }]
  });
  client.openProjectSocket = async () => ({ sid: '1', projectId: 'p1', permissionsLevel: 'owner' });
  client.closeProjectSocket = async () => {};
  client.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) lastId = Number(m[1]);
    if (packet.includes('"applyOtUpdate"')) applyPosts++;
  };
  client.pollProjectSocket = async () => [
    `6:::${lastId}+[null,[""],5,[],{},"sharejs-text-ot"]`,
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":5,"op":[{"p":0,"i":"coauthor"}]}]}'
  ];

  const big = 'LaTeX line.\n'.repeat(120);
  await assert.rejects(
    client.editDoc('p1', 'main.tex', { content: big }, { maxBatchBytes: 512 }),
    OtEditConflictError
  );
  assert.equal(applyPosts, 0, 'must abort before sending batch 1 when concurrent op arrived during joinDoc');
});

test('history-ot multi-batch edit detects concurrent edit via inter-batch version check even when update.v is echoed', async () => {
  const client: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let lastId = 0;
  let applyPosts = 0;
  let joinCalls = 0;
  client.getProjectInfo = async () => ({
    id: 'p1',
    name: 'Paper',
    rootFolder: [{ _id: 'r', name: 'root', docs: [{ _id: 'd1', name: 'main.tex' }], fileRefs: [], folders: [] }]
  });
  client.openProjectSocket = async () => ({ sid: '1', projectId: 'p1', permissionsLevel: 'owner' });
  client.closeProjectSocket = async () => {};
  client.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) lastId = Number(m[1]);
    if (packet.includes('"applyOtUpdate"')) applyPosts++;
  };
  client.joinDocument = async () => {
    joinCalls++;
    if (joinCalls === 1) {
      return { docId: 'd1', content: '', lines: [''], version: 5, type: 'history-ot', ranges: { content: '', trackedChanges: [] } };
    }
    // Collaborator edited concurrently -> server version jumped to 7 instead of expected 6!
    return { docId: 'd1', content: 'coauthor + batch1', lines: ['coauthor + batch1'], version: 7, type: 'history-ot', ranges: { content: 'coauthor + batch1', trackedChanges: [] } };
  };
  // HistoryOTUpdateManager echoes submitted v=5 without mutating update.v
  client.pollProjectSocket = async () => [
    `6:::${lastId}`,
    '5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":5}]}'
  ];

  const big = 'History OT paragraph.\n'.repeat(80);
  await assert.rejects(
    client.editDoc('p1', 'main.tex', { content: big }, { maxBatchBytes: 512 }),
    OtEditConflictError
  );
  assert.equal(applyPosts, 1, 'must stop after batch 1 when inter-batch joinDocument reveals version jump');
  assert.equal(joinCalls, 2);
});

test('requireBaseForExisting refuses overwriting existing differing docs without baseContent, allows unchanged and new docs', async () => {
  const { client, state } = makeOtClient('Remote coauthor edits\n', { version: 4 });

  // Existing differing doc without baseContent -> OtEditConflictError, zero writes
  await assert.rejects(
    client.editDoc('p1', 'main.tex', { content: 'Stale local version\n' }, { requireBaseForExisting: true }),
    OtEditConflictError
  );
  assert.equal(state.otUpdates.length, 0);

  // Existing identical doc without baseContent -> allowed no-op
  const same = await client.editDoc('p1', 'main.tex', { content: 'Remote coauthor edits\n' }, { requireBaseForExisting: true });
  assert.equal(same.changed, false);
  assert.equal(state.otUpdates.length, 0);

  // Brand-new doc without baseContent -> creates and populates cleanly
  const created = await client.editDoc('p1', 'new.tex', { content: 'Brand new\n' }, { createIfMissing: true, requireBaseForExisting: true });
  assert.equal(created.created, true);
  assert.equal(created.changed, true);
});

test('editDoc converts concurrent createDoc 400 and missing expectedVersion into OtEditConflictError', async () => {
  const { client } = makeOtClient('', { version: 0 });
  // Missing doc with expectedVersion -> conflict, must not create
  let createCalled = false;
  (client as any).createDoc = async () => {
    createCalled = true;
    throw new Error('Document already exists');
  };
  await assert.rejects(
    client.editDoc('p1', 'missing.tex', { content: 'hi' }, { createIfMissing: true, expectedVersion: 2 }),
    OtEditConflictError
  );
  assert.equal(createCalled, false);

  // Concurrent creation race (400 Document already exists) -> OtEditConflictError
  await assert.rejects(
    client.editDoc('p1', 'missing.tex', { content: 'hi' }, { createIfMissing: true }),
    OtEditConflictError
  );
  assert.equal(createCalled, true);
});

test('precision stress: surgical replace and Unicode/surrogate diffs never alter untouched lines', () => {
  const lines = Array.from({ length: 80 }, (_, i) =>
    `% Line ${i + 1}: \\textbf{模型 𝕏} achieves $${(80 + i * 0.1).toFixed(1)}\\%$ on Table~${i + 1} (中文测试 ${i + 1}).`
  );
  const doc = `${lines.join('\n')}\n`;
  const targetLine = lines[41];
  const updatedLine = targetLine.replace('𝕏', '𝕐').replace('84.1', '89.7');

  const plan = planSearchReplace(doc, targetLine, updatedLine);
  assert.equal(plan.replacedCount, 1);
  const outLines = plan.content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (i === 41) {
      assert.equal(outLines[i], updatedLine);
    } else {
      assert.equal(outLines[i], lines[i], `line ${i + 1} must be bit-for-bit untouched`);
    }
  }
  // Every emitted op must stay within line 42's byte range
  const lineStart = lines.slice(0, 41).join('\n').length + 1;
  const lineEnd = lineStart + Math.max(targetLine.length, updatedLine.length);
  for (const op of plan.ops) {
    assert.ok(op.p >= lineStart && op.p <= lineEnd, `op offset ${op.p} outside [${lineStart}, ${lineEnd}]`);
  }
});

test('sendOtUpdate tolerates heavy collaborator cursor traffic and fails fast on forceReconnect', async () => {
  const busyClient: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let lastId = 0;
  let polls = 0;
  busyClient.postProjectSocketPacket = async (_s: object, packet: string) => {
    const m = packet.match(/^5:(\d+)\+::/);
    if (m) lastId = Number(m[1]);
  };
  busyClient.pollProjectSocket = async () => {
    polls++;
    if (polls <= 20) {
      return ['5:::{"name":"clientTracking.clientUpdated","args":[{"id":"c2","row":1,"column":5}]}'];
    }
    if (polls === 21) return [`6:::${lastId}`];
    return ['5:::{"name":"otUpdateApplied","args":[{"doc":"d1","v":8}]}'];
  };
  const ack = await busyClient.sendOtUpdate({ sid: '1', projectId: 'p1', pollUrl: () => '' }, 'd1', { doc: 'd1', op: [], v: 8 });
  assert.equal(ack.appliedVersion, 8);
  assert.equal(ack.sawConcurrentOp, false);

  const reconnClient: any = new OverleafClient({ cookies: { session: 's' }, csrf: 'c' });
  let reconnPolls = 0;
  reconnClient.postProjectSocketPacket = async () => {};
  reconnClient.pollProjectSocket = async () => {
    reconnPolls++;
    return ['5:::{"name":"forceReconnect","args":["server restart"]}'];
  };
  await assert.rejects(
    reconnClient.sendOtUpdate({ sid: '1', projectId: 'p1', pollUrl: () => '' }, 'd1', { doc: 'd1', op: [], v: 1 }),
    /forceReconnect/
  );
  assert.equal(reconnPolls, 1);
});

test('olcli edit validates --expected-version and documents non-upload OT flags in --help', () => {
  const badVer = runOlcli(['edit', 'main.tex', '--old', 'a', '--new', 'b', '--expected-version', '-1']);
  assert.equal(badVer.status, 2);
  assert.match(badVer.stderr, /--expected-version must be a non-negative integer/);

  const help = runOlcli(['edit', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--from <path>/);
  assert.match(help.stdout, /--old <text>/);
  assert.match(help.stdout, /--new <text>/);
  assert.match(help.stdout, /--track/);
  assert.match(help.stdout, /--create/);
  assert.match(help.stdout, /--expected-version <n>/);
  assert.match(help.stdout, /--dry-run/);
  assert.match(help.stdout, /--json/);
  assert.doesNotMatch(help.stdout, /\u2014/);
});

test('guarded edits refuse replacement documents and multiple batches before sending', async () => {
  const { client, state } = makeOtClient('hello there');
  for (const options of [{ guardedDocId: 'other' }, { guardedDocId: 'd1', maxBatchBytes: 256 }]) {
    await assert.rejects(client.editDoc('p1', 'main.tex', { oldText: 'hello', newText: 'z'.repeat(1000) }, {
      expectedVersion: 10, verify: true, ...options,
    }), OtEditConflictError);
  }
  assert.equal(state.otUpdates.length, 0);
});

test('guarded suggestion verifies tracking, not just visible text', async () => {
  const options = { guardedDocId: 'd1', expectedVersion: 10, verify: true, track: true };
  const edit = { oldText: 'hello', newText: 'hello world' };
  // The ShareJS fake applies the text without recording any ranges.
  const plain = makeOtClient('hello there');
  await assert.rejects(plain.client.editDoc('p1', 'main.tex', edit, options), /Tracking verification failed/);
  assert.equal(plain.state.otUpdates.length, 1);
  const history = makeOtClient('hello there', { type: 'history-ot', accountUserId: 'me' });
  const result = await history.client.editDoc('p1', 'main.tex', edit, options);
  assert.equal(result.finalContent, 'hello world there');
  assert.equal(result.versionAfter, 11);
});
