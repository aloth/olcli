import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { MAX_RETRY_AFTER_MS, OverleafClient, isCaptchaRejection, loginPageRequiresCaptcha, resolveCommentConcurrency, retryDelayMs } from '../src/client.js';
import { CaptchaRequiredError, HttpStatusError } from '../src/errors.js';

interface CapturedRequest {
  method?: string;
  url?: string;
  headers: IncomingMessage['headers'];
  body: string;
}

async function withServer(
  response: { status?: number; body: unknown; headers?: Record<string, string> },
  run: (baseUrl: string, getRequest: () => CapturedRequest | undefined) => Promise<void>
): Promise<void> {
  let request: CapturedRequest | undefined;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    request = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf-8')
    };
    res.writeHead(response.status ?? 200, {
      'Content-Type': 'application/json',
      ...response.headers
    });
    res.end(JSON.stringify(response.body));
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  try {
    await run(`http://127.0.0.1:${address.port}`, () => request);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
}

test('createProject creates a blank project and maps the response', async () => {
  await withServer(
    {
      body: { project_id: '0123456789abcdef01234567', owner_ref: 'owner-id' },
      headers: { 'Set-Cookie': 'refreshed=session; Path=/' }
    },
    async (baseUrl, getRequest) => {
      const client = new OverleafClient({
        cookies: { session: 'secret' },
        csrf: 'csrf-token',
        baseUrl
      });

      const created = await client.createProject('  My Paper  ');

      assert.deepEqual(created, {
        id: '0123456789abcdef01234567',
        name: 'My Paper',
        url: `${baseUrl}/project/0123456789abcdef01234567`,
        ownerId: 'owner-id'
      });
      assert.equal(client.getCookie('refreshed'), 'session');
      assert.deepEqual(JSON.parse(getRequest()?.body ?? ''), { projectName: 'My Paper' });
      assert.equal(getRequest()?.method, 'POST');
      assert.equal(getRequest()?.url, '/project/new');
      assert.equal(getRequest()?.headers['content-type'], 'application/json');
      assert.equal(getRequest()?.headers['x-csrf-token'], 'csrf-token');
    }
  );
});

test('createProject requests the example template', async () => {
  await withServer(
    { body: { project_id: '0123456789abcdef01234567' } },
    async (baseUrl, getRequest) => {
      const client = new OverleafClient({ cookies: {}, csrf: 'csrf-token', baseUrl });
      await client.createProject('Example Paper', { template: 'example' });
      assert.deepEqual(JSON.parse(getRequest()?.body ?? ''), {
        projectName: 'Example Paper',
        template: 'example'
      });
    }
  );
});

test('createProject rejects invalid input before making a request', async () => {
  const client = new OverleafClient({ cookies: {}, csrf: 'csrf-token' });
  await assert.rejects(client.createProject('  '), /Project name must not be empty/);
  await assert.rejects(
    client.createProject('Paper', { template: 'unsupported' as 'blank' }),
    /Unsupported project template: unsupported/
  );
});

test('createProject reports HTTP errors and malformed success responses', async () => {
  await withServer(
    { status: 403, body: { message: 'forbidden' } },
    async baseUrl => {
      const client = new OverleafClient({ cookies: {}, csrf: 'csrf-token', baseUrl });
      await assert.rejects(client.createProject('Paper'), /Session expired or invalid\. Run: olcli auth/);
    }
  );

  await withServer(
    { body: {} },
    async baseUrl => {
      const client = new OverleafClient({ cookies: {}, csrf: 'csrf-token', baseUrl });
      await assert.rejects(client.createProject('Paper'), /response did not include a project ID/);
    }
  );
});

test('listComments joins docs over several sockets, not one doc at a time on one socket', async () => {
  const client: any = new OverleafClient({ cookies: { session: 'secret' }, csrf: 'csrf-token' });
  const docs = Array.from({ length: 10 }, (_, i) => ({ _id: `doc${i}`, name: `f${i}.tex` }));
  client.getProjectInfo = async () => ({ rootFolder: [{ docs, folders: [] }] });
  client.getCommentThreads = async () => ({});

  let open = 0;
  const sessions = new Set<object>();
  const joinedBy = new Map<string, object>();
  client.openProjectSocket = async () => {
    const session = {};
    sessions.add(session);
    open++;
    return session;
  };
  client.closeProjectSocket = async () => { open--; };
  client.joinDocument = async (session: object, docId: string) => {
    joinedBy.set(docId, session);
    await new Promise(resolve => setTimeout(resolve, 5));
    const index = Number(docId.slice(3));
    return {
      docId,
      content: 'hello world',
      lines: ['hello world'],
      version: 1,
      type: 'sharejs-text-ot',
      ranges: index === 7 ? { comments: [{ op: { c: 'world', p: 6, t: 'thread7' } }] } : {}
    };
  };

  const comments = await client.listComments('project');

  assert.equal(joinedBy.size, 10);
  assert(sessions.size > 1 && sessions.size <= 4, `expected 2-4 sockets, got ${sessions.size}`);
  assert.equal(open, 0, 'every socket is closed');
  assert.deepEqual(comments.map((c: any) => [c.threadId, c.path]), [['thread7', 'f7.tex']]);
});

function poolClient(docCount: number, opts: { failDoc?: string; openStatus?: (n: number) => number | undefined } = {}) {
  const client: any = new OverleafClient({ cookies: { session: 'secret' }, csrf: 'csrf-token' });
  const docs = Array.from({ length: docCount }, (_, i) => ({ _id: `doc${i}`, name: `f${i}.tex` }));
  client.getProjectInfo = async () => ({ rootFolder: [{ docs, folders: [] }] });
  client.getCommentThreads = async () => ({});
  const stats = { open: 0, opened: 0, joins: 0, joinsAfterFailure: 0, failed: false };
  client.openProjectSocket = async () => {
    const status = opts.openStatus?.(stats.opened);
    stats.opened++;
    if (status) throw Object.assign(new Error(`Failed to open project socket: ${status}`), { status });
    stats.open++;
    return {};
  };
  client.closeProjectSocket = async () => { stats.open--; };
  client.joinDocument = async (_session: object, docId: string) => {
    stats.joins++;
    if (stats.failed) stats.joinsAfterFailure++;
    await new Promise(resolve => setTimeout(resolve, 5));
    if (docId === opts.failDoc) { stats.failed = true; throw new Error(`joinDoc failed: forbidden ${docId}`); }
    return { docId, content: '', lines: [''], version: 1, type: 'sharejs-text-ot', ranges: {} };
  };
  return { client, stats };
}

test('listComments stops joining after the first failure and closes every socket before rejecting', async () => {
  const { client, stats } = poolClient(20, { failDoc: 'doc2' });
  await assert.rejects(client.listComments('project'), /forbidden doc2/);
  assert.equal(stats.open, 0, 'every socket is closed when the error surfaces');
  assert.equal(stats.joinsAfterFailure, 0, 'no join starts after the failure');
  assert(stats.joins < 20, `expected an early stop, got ${stats.joins} joins`);
});

test('listComments drops rate-limited extra sockets and finishes on the rest', async () => {
  const { client, stats } = poolClient(10, { openStatus: n => (n > 0 ? 429 : undefined) });
  const comments = await client.listComments('project');
  assert.deepEqual(comments, []);
  assert.equal(stats.joins, 10);
  assert.equal(stats.open, 0);
});

test('listComments fails when the first socket cannot open', async () => {
  const { client, stats } = poolClient(5, { openStatus: n => (n === 0 ? 429 : undefined) });
  await assert.rejects(client.listComments('project'), /429/);
  assert.equal(stats.joins, 0);
  assert.equal(stats.open, 0);
});

test('listComments honors the concurrency option', async () => {
  const { client, stats } = poolClient(10);
  await client.listComments('project', { concurrency: 1 });
  assert.equal(stats.opened, 1);
});

test('resolveCommentConcurrency reads option, then OLCLI_CONCURRENCY, then defaults to 4', () => {
  assert.equal(resolveCommentConcurrency(undefined, {}), 4);
  assert.equal(resolveCommentConcurrency(undefined, { OLCLI_CONCURRENCY: '2' }), 2);
  assert.equal(resolveCommentConcurrency('6', { OLCLI_CONCURRENCY: '2' }), 6);
  for (const bad of ['0', '9', '1.5', 'four']) {
    assert.throws(() => resolveCommentConcurrency(bad, {}), /1 to 8/);
  }
  assert.throws(() => resolveCommentConcurrency(undefined, { OLCLI_CONCURRENCY: '12' }), /OLCLI_CONCURRENCY=12/);
});

// ---------------------------------------------------------------------------
// rename | mv: rename, move, create folders, refuse before writing
// ---------------------------------------------------------------------------

const MOVE_PROJECT = '0123456789abcdef01234567';

/**
 * A project tree:
 *   main.tex, notes.txt, figures/{a.png, old/}, sub/{x.txt, notes.txt}
 */
function moveTree() {
  return {
    _id: 'root', name: 'rootFolder',
    docs: [{ _id: 'd-main', name: 'main.tex' }, { _id: 'd-notes', name: 'notes.txt' }],
    fileRefs: [],
    folders: [
      { _id: 'f-figures', name: 'figures', docs: [], fileRefs: [{ _id: 'r-a', name: 'a.png' }],
        folders: [{ _id: 'f-old', name: 'old', docs: [], fileRefs: [], folders: [] }] },
      { _id: 'f-sub', name: 'sub', docs: [{ _id: 'd-x', name: 'x.txt' }, { _id: 'd-subnotes', name: 'notes.txt' }], fileRefs: [], folders: [] },
    ],
  };
}

/** Serves the project page with the tree and records every request. */
async function withProjectServer(run: (client: OverleafClient, requests: CapturedRequest[]) => Promise<void>): Promise<void> {
  const requests: CapturedRequest[] = [];
  let folderCounter = 0;
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString('utf-8') });
    if (req.method === 'GET' && req.url === `/project/${MOVE_PROJECT}`) {
      const meta = JSON.stringify({ _id: MOVE_PROJECT, rootFolder: [moveTree()] }).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<html><head><meta name="ol-project" content="${meta}"></head></html>`);
      return;
    }
    if (req.method === 'POST' && req.url === `/project/${MOVE_PROJECT}/folder`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ _id: `new-folder-${++folderCounter}` }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  try {
    const client = new OverleafClient({ cookies: { session: 's' }, csrf: 'csrf-token', baseUrl: `http://127.0.0.1:${address.port}` });
    await run(client, requests);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

const writes = (requests: CapturedRequest[]) =>
  requests.filter(r => r.method === 'POST').map(r => [r.url?.replace(`/project/${MOVE_PROJECT}`, ''), JSON.parse(r.body)]);

test('rename without a slash renames in place and does not move', async () => {
  await withProjectServer(async (client, requests) => {
    const result = await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'y.txt');
    assert.deepEqual(result, { from: 'sub/x.txt', to: 'sub/y.txt', createdFolders: [] });
    assert.deepEqual(writes(requests), [['/doc/d-x/rename', { name: 'y.txt' }]]);
    assert.equal(requests.at(-1)?.headers['x-csrf-token'], 'csrf-token');
  });
});

test('a destination path in an existing folder renames, then moves', async () => {
  await withProjectServer(async (client, requests) => {
    const result = await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'figures/y.txt');
    assert.equal(result.to, 'figures/y.txt');
    assert.deepEqual(writes(requests), [
      ['/doc/d-x/rename', { name: 'y.txt' }],
      ['/doc/d-x/move', { folder_id: 'f-figures' }],
    ]);
  });
});

test('a trailing slash moves and keeps the name; folders and files move too', async () => {
  await withProjectServer(async (client, requests) => {
    await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'figures/');
    await client.moveByPath(MOVE_PROJECT, 'figures/a.png', 'sub/');
    await client.moveByPath(MOVE_PROJECT, 'figures/old', 'sub/');
    assert.deepEqual(writes(requests), [
      ['/doc/d-x/move', { folder_id: 'f-figures' }],
      ['/file/r-a/move', { folder_id: 'f-sub' }],
      ['/folder/f-old/move', { folder_id: 'f-sub' }],
    ]);
  });
});

test('"/" and a leading slash target the project root', async () => {
  await withProjectServer(async (client, requests) => {
    assert.equal((await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', '/')).to, 'x.txt');
    assert.equal((await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', '/top.txt')).to, 'top.txt');
    assert.deepEqual(writes(requests), [
      ['/doc/d-x/move', { folder_id: 'root' }],
      ['/doc/d-x/rename', { name: 'top.txt' }],
      ['/doc/d-x/move', { folder_id: 'root' }],
    ]);
  });
});

test('missing folders are created, parents first, then the entity moves into the deepest one', async () => {
  await withProjectServer(async (client, requests) => {
    const result = await client.moveByPath(MOVE_PROJECT, 'main.tex', 'figures/chapters/intro/intro.tex');
    assert.deepEqual(result.createdFolders, ['figures/chapters', 'figures/chapters/intro']);
    assert.deepEqual(writes(requests), [
      ['/doc/d-main/rename', { name: 'intro.tex' }],
      ['/folder', { parent_folder_id: 'f-figures', name: 'chapters' }],
      ['/folder', { parent_folder_id: 'new-folder-1', name: 'intro' }],
      ['/doc/d-main/move', { folder_id: 'new-folder-2' }],
    ]);
  });
});

test('when the new name is taken in the source folder, it moves first and renames after', async () => {
  await withProjectServer(async (client, requests) => {
    // sub/notes.txt exists, so renaming sub/x.txt to notes.txt in place would clash.
    await client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'figures/notes.txt');
    assert.deepEqual(writes(requests), [
      ['/doc/d-x/move', { folder_id: 'f-figures' }],
      ['/doc/d-x/rename', { name: 'notes.txt' }],
    ]);
  });
});

test('refusals happen before any write request', async () => {
  await withProjectServer(async (client, requests) => {
    // Clash in the target folder, in the same folder, at the root.
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'sub/notes.txt'), /Destination already exists: sub\/notes\.txt/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'sub/x.txt', '/notes.txt'), /Destination already exists: notes\.txt/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'sub/notes.txt', '/'), /Destination already exists: notes\.txt/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'figures', 'figures/'), /: Cannot move folder figures into itself$/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'figures', 'figures/old/'), /: Cannot move folder figures into its own subfolder figures\/old$/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'figures', 'figures/new/deeper/'), /: Cannot move folder figures into its own subfolder figures\/new\/deeper$/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'missing.tex', 'sub/'), /File not found: missing\.tex/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'main.tex/y.txt'), /main\.tex is a doc, not a folder/);
    await assert.rejects(client.moveByPath(MOVE_PROJECT, 'sub/x.txt', 'a/../y.txt'), /Invalid destination path/);
    assert.deepEqual(writes(requests), []);
  });
});

test('httpRequest retries 429 (honoring Retry-After), gives up after 5 retries, and can be told not to retry', async () => {
  const cases = [
    { failures: 2, options: {}, status: 200, calls: 3 },
    { failures: 99, options: {}, status: 429, calls: 6 },
    { failures: 99, options: { retryOn429: false }, status: 429, calls: 1 }
  ];
  for (const c of cases) {
    let calls = 0;
    const server = createServer((_req, res) => {
      calls++;
      const limited = calls <= c.failures;
      res.writeHead(limited ? 429 : 200, { 'Content-Type': 'application/json', ...(limited ? { 'Retry-After': '0' } : {}) });
      res.end('{}');
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as { port: number };
      const client = new OverleafClient({ cookies: { session: 's' }, csrf: 'c', baseUrl: `http://127.0.0.1:${port}` });
      const res = await (client as any).httpRequest(`http://127.0.0.1:${port}/x`, { expect: 'json', ...c.options });
      assert.equal(res.status, c.status);
      assert.equal(calls, c.calls);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  }
});

test('a 429 with Retry-After: 3600 waits at most 60 seconds, not an hour', async () => {
  assert.equal(MAX_RETRY_AFTER_MS, 60_000);
  assert.equal(retryDelayMs('3600', 0), 60_000);
  assert.equal(retryDelayMs('61', 0), 60_000);
  assert.equal(retryDelayMs('60', 0), 60_000);
  assert.equal(retryDelayMs('2', 0), 2000);
  assert.equal(retryDelayMs('0', 3), 0);
  // Missing, non-numeric or negative values fall back to the exponential backoff.
  for (const value of [undefined, '', 'soon', '-5']) {
    assert.equal(retryDelayMs(value, 2, () => 0.5), 4000);
  }

  // End to end: the server asks for an hour, the client waits no longer than the cap.
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(calls === 1 ? 429 : 200, { 'Content-Type': 'application/json', ...(calls === 1 ? { 'Retry-After': '3600' } : {}) });
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const realSetTimeout = globalThis.setTimeout;
  const waits: number[] = [];
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    waits.push(ms ?? 0);
    return realSetTimeout(fn, 0);
  }) as typeof setTimeout;
  try {
    const { port } = server.address() as { port: number };
    const client = new OverleafClient({ cookies: { session: 's' }, csrf: 'c', baseUrl: `http://127.0.0.1:${port}` });
    const res = await (client as any).httpRequest(`http://127.0.0.1:${port}/x`, { expect: 'json' });
    assert.equal(res.status, 200);
    assert.equal(calls, 2);
    assert.ok(waits.includes(MAX_RETRY_AFTER_MS), `expected a ${MAX_RETRY_AFTER_MS} ms wait, got ${waits.join(', ')}`);
    assert.ok(waits.every(ms => ms <= MAX_RETRY_AFTER_MS), `no wait may exceed the cap, got ${waits.join(', ')}`);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    await new Promise(resolve => server.close(resolve));
  }
});

// ─── Password sign-in refused by reCAPTCHA ───
//
// Shapes measured against www.overleaf.com: the login page carries
// `recaptchaDisabled: { login: false }` and a site key in ol-ExposedSettings
// and loads recaptcha/api.js; a form post without a captcha token is answered
// with HTTP 400, JSON, `errorReason: "cannot_verify_user_not_robot"`, before
// the credentials are checked.

const CAPTCHA_SETTINGS = JSON.stringify({ isOverleaf: true, recaptchaSiteKey: 'site-key', recaptchaDisabled: { login: false, passwordReset: false, register: false, addEmail: false } });
const NO_CAPTCHA_SETTINGS = JSON.stringify({ isOverleaf: false, recaptchaDisabled: { login: true, passwordReset: true, register: true, addEmail: true } });
const CAPTCHA_REJECTION = { errorReason: 'cannot_verify_user_not_robot', message: { text: 'Sorry, we could not verify that you are not a robot. Please check that Google reCAPTCHA is not being blocked by an ad blocker or firewall.' } };

function loginPageHtml(options: { settings?: string; script?: boolean }): string {
  const attr = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  return '<html><head><meta name="ol-csrfToken" content="login-csrf">'
    + (options.settings ? `<meta name="ol-ExposedSettings" data-type="json" content="${attr(options.settings)}">` : '')
    + '</head><body>'
    + (options.script ? '<script src="https://www.recaptcha.net/recaptcha/api.js?render=explicit"></script>' : '')
    + '<form name="loginForm"><input name="email"><input name="password" type="password"></form></body></html>';
}

async function withLoginServer(
  page: string,
  answer: { status: number; contentType: string; body: string },
  run: (baseUrl: string, posts: string[]) => Promise<void>
): Promise<void> {
  const posts: string[] = [];
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    if (req.method === 'GET' && req.url === '/login') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'overleaf_session2=anon; Path=/' });
      res.end(page);
      return;
    }
    if (req.method === 'POST' && req.url === '/login') {
      posts.push(Buffer.concat(chunks).toString('utf-8'));
      res.writeHead(answer.status, { 'Content-Type': answer.contentType });
      res.end(answer.body);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');
  try {
    await run(`http://127.0.0.1:${address.port}`, posts);
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

test('password login: the measured reCAPTCHA rejection becomes CaptchaRequiredError', async () => {
  await withLoginServer(
    loginPageHtml({ settings: CAPTCHA_SETTINGS, script: true }),
    { status: 400, contentType: 'application/json; charset=utf-8', body: JSON.stringify(CAPTCHA_REJECTION) },
    async (baseUrl, posts) => {
      const host = new URL(baseUrl).host;
      await assert.rejects(
        () => OverleafClient.fromPasswordLogin('me@example.com', 'right-password', baseUrl),
        (error: unknown) => {
          assert.ok(error instanceof CaptchaRequiredError);
          assert.equal(error.status, 400);
          assert.equal(error.message, `${host} requires a captcha for password sign-in, which olcli cannot complete. Sign in with \`olcli auth --browser\`, or paste a session cookie with \`olcli auth --cookie\`.`);
          return true;
        }
      );
      assert.equal(posts.length, 1, 'exactly one sign-in attempt');
    }
  );
});

test('password login: the captcha rejection is recognized even when the page shows no markers', async () => {
  await withLoginServer(
    loginPageHtml({}),
    { status: 400, contentType: 'application/json', body: JSON.stringify(CAPTCHA_REJECTION) },
    async (baseUrl) => {
      await assert.rejects(() => OverleafClient.fromPasswordLogin('me@example.com', 'pw', baseUrl), CaptchaRequiredError);
    }
  );
});

test('password login: a bare 400 on a login page with reCAPTCHA on for login is a captcha error', async () => {
  for (const page of [loginPageHtml({ settings: CAPTCHA_SETTINGS }), loginPageHtml({ script: true })]) {
    await withLoginServer(page, { status: 400, contentType: 'text/plain', body: 'Bad Request' }, async (baseUrl) => {
      await assert.rejects(() => OverleafClient.fromPasswordLogin('me@example.com', 'pw', baseUrl), CaptchaRequiredError);
    });
  }
});

test('password login: without reCAPTCHA a bare 400 keeps the generic HTTP error', async () => {
  await withLoginServer(
    loginPageHtml({ settings: NO_CAPTCHA_SETTINGS }),
    { status: 400, contentType: 'text/plain', body: 'Bad Request' },
    async (baseUrl) => {
      await assert.rejects(
        () => OverleafClient.fromPasswordLogin('me@example.com', 'pw', baseUrl),
        (error: unknown) => {
          assert.ok(!(error instanceof CaptchaRequiredError));
          assert.ok(error instanceof HttpStatusError);
          assert.equal(error.status, 400);
          assert.equal(error.action, 'Password login failed');
          return true;
        }
      );
    }
  );
});

test('password login: a wrong password keeps its old message, also on a page with reCAPTCHA', async () => {
  // A JSON answer with a reason of its own is not second-guessed with page markers.
  await withLoginServer(
    loginPageHtml({ settings: CAPTCHA_SETTINGS, script: true }),
    { status: 401, contentType: 'application/json', body: JSON.stringify({ message: { type: 'error', text: 'Your email or password is incorrect.' } }) },
    async (baseUrl) => {
      await assert.rejects(
        () => OverleafClient.fromPasswordLogin('me@example.com', 'wrong', baseUrl),
        (error: unknown) => {
          assert.ok(!(error instanceof CaptchaRequiredError));
          assert.ok(error instanceof HttpStatusError);
          assert.equal(error.message, 'Password login failed (HTTP 401)');
          return true;
        }
      );
    }
  );
  // An HTML login form as the answer is the old "may be incorrect" case.
  await withLoginServer(
    loginPageHtml({ settings: NO_CAPTCHA_SETTINGS }),
    { status: 200, contentType: 'text/html', body: loginPageHtml({}) },
    async (baseUrl) => {
      await assert.rejects(
        () => OverleafClient.fromPasswordLogin('me@example.com', 'wrong', baseUrl),
        /^Error: Password login failed\. Email or password may be incorrect\.$/
      );
    }
  );
});

test('loginPageRequiresCaptcha and isCaptchaRejection read the measured shapes', () => {
  assert.equal(loginPageRequiresCaptcha(loginPageHtml({ settings: CAPTCHA_SETTINGS })), true);
  assert.equal(loginPageRequiresCaptcha(loginPageHtml({ script: true })), true);
  assert.equal(loginPageRequiresCaptcha(loginPageHtml({ settings: NO_CAPTCHA_SETTINGS })), false);
  // recaptchaDisabled.login is the authority when present, even with the script on the page.
  assert.equal(loginPageRequiresCaptcha(loginPageHtml({ settings: NO_CAPTCHA_SETTINGS, script: true })), false);
  assert.equal(loginPageRequiresCaptcha(loginPageHtml({})), false);
  assert.equal(isCaptchaRejection(JSON.stringify(CAPTCHA_REJECTION)), true);
  assert.equal(isCaptchaRejection(JSON.stringify({ message: { text: 'Your email or password is incorrect.' } })), false);
  assert.equal(isCaptchaRejection('<html></html>'), false);
  assert.equal(isCaptchaRejection(''), false);
});

const HISTORY_PROJECT = '0123456789abcdef01234567';

/** Answers each request with the next of `pages` (the last one repeats) and records the request URLs. */
async function withHistoryPages(
  pages: { status?: number; body: unknown; headers?: Record<string, string> }[],
  run: (client: OverleafClient, urls: string[]) => Promise<void>
): Promise<void> {
  const urls: string[] = [];
  const server = createServer((req, res) => {
    const page = pages[Math.min(urls.length, pages.length - 1)];
    urls.push(req.url ?? '');
    res.writeHead(page.status ?? 200, { 'Content-Type': 'application/json', ...page.headers });
    res.end(JSON.stringify(page.body));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    await run(new OverleafClient({ cookies: { session: 's' }, csrf: 'c', baseUrl: `http://127.0.0.1:${port}` }), urls);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

const historyUpdate = (toV: number) => ({ fromV: toV - 1, toV, meta: { users: [], start_ts: toV, end_ts: toV }, pathnames: [], project_ops: [] });

test('listHistory maps users, times, paths, project operations and origin', async () => {
  await withHistoryPages([{
    headers: { 'Set-Cookie': 'refreshed=session; Path=/' },
    body: {
      updates: [
        {
          fromV: 7, toV: 9,
          meta: {
            users: [{ id: 'u1', first_name: 'Ada', last_name: 'Example', email: 'ada@example.com' }, { id: 'u2', email: 'bob@example.com' }],
            start_ts: Date.UTC(2026, 0, 2, 3, 4, 5), end_ts: Date.UTC(2026, 0, 2, 3, 9, 5)
          },
          pathnames: ['main.tex', 'refs.bib'],
          project_ops: [],
          labels: []
        },
        {
          fromV: 5, toV: 7,
          meta: { users: [{ id: 'u1', first_name: 'Ada', last_name: '', email: 'ada@example.com' }], start_ts: 0, end_ts: 0, origin: { kind: 'upload' } },
          pathnames: [],
          project_ops: [
            { add: { pathname: 'figures/plot.png' }, atV: 5 },
            { rename: { pathname: 'old.tex', newPathname: 'new.tex' }, atV: 6 },
            { remove: { pathname: 'draft.tex' }, atV: 6 }
          ]
        }
      ]
    }
  }], async (client, urls) => {
    assert.deepEqual(await client.listHistory(HISTORY_PROJECT), [
      {
        fromVersion: 7, toVersion: 9,
        startedAt: '2026-01-02T03:04:05.000Z', endedAt: '2026-01-02T03:09:05.000Z',
        users: [{ id: 'u1', name: 'Ada Example', email: 'ada@example.com' }, { id: 'u2', email: 'bob@example.com' }],
        paths: ['main.tex', 'refs.bib'],
        operations: []
      },
      {
        fromVersion: 5, toVersion: 7,
        startedAt: '1970-01-01T00:00:00.000Z', endedAt: '1970-01-01T00:00:00.000Z',
        users: [{ id: 'u1', name: 'Ada', email: 'ada@example.com' }],
        paths: [],
        operations: [
          { type: 'add', path: 'figures/plot.png' },
          { type: 'rename', path: 'old.tex', newPath: 'new.tex' },
          { type: 'remove', path: 'draft.tex' }
        ],
        origin: 'upload'
      }
    ]);
    assert.deepEqual(urls, [`/project/${HISTORY_PROJECT}/updates`]);
    assert.equal(client.getCookie('refreshed'), 'session');
  });
});

test('listHistory returns an empty list for a project without history', async () => {
  for (const body of [{ updates: [] }, {}, { updates: null }]) {
    await withHistoryPages([{ body }], async (client, urls) => {
      assert.deepEqual(await client.listHistory(HISTORY_PROJECT, { limit: 5 }), []);
      assert.equal(urls.length, 1);
    });
  }
});

test('listHistory keeps entries with null users and missing fields, and skips entries that are not objects', async () => {
  await withHistoryPages([{
    body: {
      updates: [
        { fromV: 1, toV: 2, meta: { users: [null, { id: 'u1' }, 'u2'], start_ts: 'yesterday', end_ts: Number.MAX_VALUE }, pathnames: ['a.tex', null, ''] },
        {},
        { meta: null, pathnames: 'a.tex', project_ops: [null, { add: {} }, { rename: { pathname: 'x.tex' } }, { unknown: { pathname: 'y.tex' } }] },
        null,
        'garbage'
      ]
    }
  }], async (client) => {
    assert.deepEqual(await client.listHistory(HISTORY_PROJECT), [
      { fromVersion: 1, toVersion: 2, users: [{ id: null }, { id: 'u1' }, { id: null }], paths: ['a.tex'], operations: [] },
      { users: [], paths: [], operations: [] },
      { users: [], paths: [], operations: [{ type: 'rename', path: 'x.tex' }] }
    ]);
  });
});

test('listHistory follows nextBeforeTimestamp until the history ends or the limit is reached', async () => {
  const pages = [
    { body: { updates: [historyUpdate(9), historyUpdate(8)], nextBeforeTimestamp: 7 } },
    { body: { updates: [historyUpdate(7)], nextBeforeTimestamp: 3 } },
    { body: { updates: [historyUpdate(3)] } }
  ];
  const base = `/project/${HISTORY_PROJECT}/updates`;

  await withHistoryPages(pages, async (client, urls) => {
    const all = await client.listHistory(HISTORY_PROJECT);
    assert.deepEqual(all.map(u => u.toVersion), [9, 8, 7, 3]);
    assert.deepEqual(urls, [base, `${base}?before=7`, `${base}?before=3`]);
  });

  await withHistoryPages(pages, async (client, urls) => {
    const three = await client.listHistory(HISTORY_PROJECT, { limit: 3 });
    assert.deepEqual(three.map(u => u.toVersion), [9, 8, 7]);
    assert.deepEqual(urls, [`${base}?min_count=3`, `${base}?min_count=1&before=7`]);
  });

  await withHistoryPages(pages, async (client, urls) => {
    const one = await client.listHistory(HISTORY_PROJECT, { limit: 1 });
    assert.deepEqual(one.map(u => u.toVersion), [9]);
    assert.deepEqual(urls, [`${base}?min_count=1`]);
  });
});

test('listHistory stops when a page is empty, has a blank cursor, or names itself as the next page', async () => {
  await withHistoryPages([{ body: { updates: [historyUpdate(9)], nextBeforeTimestamp: 5 } }], async (client, urls) => {
    assert.equal((await client.listHistory(HISTORY_PROJECT)).length, 2);
    assert.equal(urls.length, 2);
  });
  await withHistoryPages([{ body: { updates: [historyUpdate(9)], nextBeforeTimestamp: '' } }], async (client, urls) => {
    assert.equal((await client.listHistory(HISTORY_PROJECT)).length, 1);
    assert.equal(urls.length, 1);
  });
  await withHistoryPages([{ body: { updates: [], nextBeforeTimestamp: 5 } }], async (client, urls) => {
    assert.deepEqual(await client.listHistory(HISTORY_PROJECT), []);
    assert.equal(urls.length, 1);
  });
});

test('listHistory reports an expired session and HTTP errors', async () => {
  for (const status of [401, 403]) {
    await withHistoryPages([{ status, body: { message: 'forbidden' } }], async (client) => {
      await assert.rejects(client.listHistory(HISTORY_PROJECT), /Session expired or invalid\. Run: olcli auth/);
    });
  }
  await withHistoryPages([{ status: 302, body: {}, headers: { Location: '/login' } }], async (client) => {
    await assert.rejects(client.listHistory(HISTORY_PROJECT), /Session expired or invalid\. Run: olcli auth/);
  });
  for (const status of [404, 500]) {
    await withHistoryPages([{ status, body: {} }], async (client) => {
      await assert.rejects(client.listHistory(HISTORY_PROJECT), (error: unknown) => {
        assert.ok(error instanceof HttpStatusError);
        assert.equal(error.status, status);
        assert.match(error.message, /Failed to fetch project history/);
        return true;
      });
    });
  }
});

test('listHistory rejects a limit that is not a positive integer before making a request', async () => {
  const client = new OverleafClient({ cookies: {}, csrf: 'c', baseUrl: 'http://127.0.0.1:9' });
  for (const limit of [0, -1, 1.5, Number.NaN]) {
    await assert.rejects(client.listHistory(HISTORY_PROJECT, { limit }), /History limit must be a positive integer/);
  }
});

test('createFolder handles plain-text HTTP 400/500 responses instead of failing JSON parse (#74)', async () => {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (parsed.name === 'existing') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('file already exists');
      } else if (parsed.name === 'badname') {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('invalid folder name');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('backend failure');
      }
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const client = new OverleafClient({ cookies: { session: 's' }, csrf: 'c', baseUrl: `http://127.0.0.1:${port}` });
    await assert.rejects(client.createFolder(HISTORY_PROJECT, 'root-id', 'existing'), /^Error: Folder already exists$/);
    await assert.rejects(client.createFolder(HISTORY_PROJECT, 'root-id', 'badname'), (err: unknown) => {
      assert.ok(err instanceof HttpStatusError);
      assert.equal(err.status, 400);
      assert.match(err.message, /invalid folder name/);
      return true;
    });
    await assert.rejects(client.createFolder(HISTORY_PROJECT, 'root-id', 'boom'), (err: unknown) => {
      assert.ok(err instanceof HttpStatusError);
      assert.equal(err.status, 500);
      assert.match(err.message, /backend failure/);
      return true;
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('getFolderTreeFromSocket and getProjectInfo fall back to legacy Socket.IO 0.9 joinProject (#74)', async () => {
  const postedPackets: string[] = [];
  let joined = false;
  const projectPayload = {
    _id: HISTORY_PROJECT,
    name: 'Legacy CollabTex Paper',
    rootFolder: [{
      _id: 'root-folder-1',
      name: 'rootFolder',
      docs: [{ _id: 'doc-1', name: 'main.tex' }],
      fileRefs: [],
      folders: [{ _id: 'fig-folder-1', name: 'figures', docs: [], fileRefs: [], folders: [] }],
    }],
  };

  const server = createServer((req, res) => {
    const url = req.url ?? '';
    if (url.startsWith('/socket.io/1/?')) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('legacy-sid-1:60:60:xhr-polling');
      return;
    }
    if (url.startsWith('/socket.io/1/xhr-polling/legacy-sid-1')) {
      if (req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          postedPackets.push(body);
          if (body.includes('"name":"joinProject"') && body.includes(HISTORY_PROJECT)) {
            joined = true;
          }
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.end('1');
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      if (joined) {
        // Legacy Socket.IO 0.9 callback ack: 6:::1+[null, project, permissionsLevel]
        res.end(`6:::1+${JSON.stringify([null, projectPayload, 'owner'])}`);
      } else {
        res.end('1::');
      }
      return;
    }
    if (url === `/project/${HISTORY_PROJECT}`) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Legacy CollabTex</title></head><body></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address() as { port: number };
    const client = new OverleafClient({ cookies: { session: 's' }, csrf: 'c', baseUrl: `http://127.0.0.1:${port}` });

    const tree = await client.getFolderTreeFromSocket(HISTORY_PROJECT);
    assert.deepEqual(tree, { '': 'root-folder-1', figures: 'fig-folder-1' });
    assert.ok(postedPackets.some(p => p.startsWith('5:1+::') && p.includes('"joinProject"')));

    joined = false;
    const info = await client.getProjectInfo(HISTORY_PROJECT);
    assert.equal(info.name, 'Legacy CollabTex Paper');
    assert.equal(info.rootFolder[0].folders[0]._id, 'fig-folder-1');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('listProjects leaves out archived and trashed projects unless asked', async () => {
  const blob = JSON.stringify({
    totalSize: 3,
    projects: [
      { id: 'a'.repeat(24), name: 'Active', lastUpdated: '2026-12-01T00:00:00.000Z', archived: false, trashed: false },
      { id: 'b'.repeat(24), name: 'Archived', lastUpdated: '2026-11-01T00:00:00.000Z', archived: true, trashed: false },
      { id: 'c'.repeat(24), name: 'Trashed', lastUpdated: '2026-10-01T00:00:00.000Z', archived: false, trashed: true }
    ]
  });
  const html = `<html><head><meta name="ol-prefetchedProjectsBlob" content="${blob.replace(/"/g, '&quot;')}"></head></html>`;
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(html);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert(address && typeof address === 'object');

  try {
    const client = new OverleafClient({ cookies: {}, csrf: 'csrf-token', baseUrl: `http://127.0.0.1:${address.port}` });
    const names = async (options?: Parameters<OverleafClient['listProjects']>[0]) =>
      (await client.listProjects(options)).map(p => p.name);

    assert.deepEqual(await names(), ['Active']);
    assert.deepEqual(await names({ includeArchived: true }), ['Active', 'Archived']);
    assert.deepEqual(await names({ includeTrashed: true }), ['Active', 'Trashed']);
    assert.deepEqual(await names({ includeArchived: true, includeTrashed: true }), ['Active', 'Archived', 'Trashed']);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }
});
