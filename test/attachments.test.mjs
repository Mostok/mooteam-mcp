import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiClient } from '../dist/api-client.js';
import { TaskContextService } from '../dist/task-context.js';
import { AttachmentService } from '../dist/attachments.js';
import { config, fixtureFetch, file, png } from './fixtures.mjs';
import { zip } from './binary-fixtures.mjs';

test('verified task and comment files use fresh per-file v2 tokens without exposing links or tokens', async () => {
  const calls = [], logs = [];
  const api = new ApiClient({ ...config, fileToken: 'stale-configured-token' }, (...args) => logs.push(args), fixtureFetch({ onRequest: (url, init) => calls.push({ url, init }) }));
  const context = new TaskContextService(api);
  const initial = await context.getContext(123);
  const attachments = new AttachmentService(context);
  for (const fileId of [900, 901]) {
    const result = await attachments.read(123, fileId);
    assert.equal(result.kind, 'image');
    assert.deepEqual(Buffer.from(result.data, 'base64'), png);
    const request = calls.find(c => c.url.pathname === `/api/v2/files/${fileId}`);
    assert.ok(request);
    assert.equal(request.url.origin, 'https://api.moo.team');
    assert.equal(request.url.searchParams.get('token'), `synthetic-file-${fileId}-token`);
    assert.equal(request.url.searchParams.get('download'), '1');
    assert.equal(request.init.headers.Authorization, `Bearer ${config.token}`);
    assert.equal(request.init.headers['X-MT-Company'], config.company);
    assert.equal(request.init.method, 'GET');
    assert.equal(request.init.redirect, 'manual');
    assert.doesNotMatch(JSON.stringify({ initial, result, logs }), /sharedLink|synthetic-file-\d+-token|stale-configured-token/);
  }
  assert.equal(calls.filter(c => /\/files\//.test(c.url.pathname)).length, 2);
});

test('v2 download reconstructs its fixed route and supports missing legacy metadata', async () => {
  for (const settings of [config, { ...config, fileToken: 'legacy-file-token' }]) {
    const calls = [];
    const api = new ApiClient(settings, () => {}, fixtureFetch({ onRequest: url => calls.push(url) }));
    await api.file(900);
    assert.equal(calls[0].pathname, '/api/v2/files/900');
    assert.equal(calls[0].searchParams.get('token'), settings.fileToken ?? null);
  }
  const calls = [];
  const api = new ApiClient(config, () => {}, fixtureFetch({ onRequest: url => calls.push(url) }));
  await api.file(900, 'https://api.moo.team/api/v2/files/900?token=file-specific&download=0&redirect=https://evil.test');
  assert.deepEqual([...calls[0].searchParams], [['download', '1'], ['token', 'file-specific']]);
  await assert.rejects(api.json('/files/900'), { code: 'ROUTE_NOT_ALLOWED' });
  await assert.rejects(api.json('/v2/files/upload'), { code: 'ROUTE_NOT_ALLOWED' });
});

test('untrusted download references cannot change origin, identity or token selection', async () => {
  let requests = 0;
  const api = new ApiClient({ ...config, fileToken: 'configured-token' }, () => {}, async () => { requests++; return new Response(png); });
  for (const link of [
    'not-a-url',
    'http://api.moo.team/api/v2/files/900?token=secret',
    'https://evil.test/api/v2/files/900?token=secret',
    'https://api.moo.team.evil.test/api/v2/files/900?token=secret',
    'https://user:pass@api.moo.team/api/v2/files/900?token=secret',
    'https://api.moo.team/api/v2/files/901?token=secret',
    'https://api.moo.team/api/v2/tasks/900?token=secret',
    'https://api.moo.team/api/v2/files/900',
    'https://api.moo.team/api/v2/files/900?token=',
    'https://api.moo.team/api/v2/files/900?token=one&token=two',
    'https://api.moo.team/api/v2/files/900?token=secret%0Avalue',
    'https://api.moo.team/api/v2/files/900?token=secret#fragment',
  ]) await assert.rejects(api.file(900, link), { code: 'INVALID_RESPONSE' });
  assert.equal(requests, 0);
});

test('file redirects and HTTP errors never retry with an unrelated token', async () => {
  for (const [status, code] of [[302, 'REDIRECT_BLOCKED'], [401, 'AUTH_EXPIRED'], [403, 'ACCESS_DENIED'], [500, 'API_ERROR']]) {
    let requests = 0;
    const api = new ApiClient({ ...config, fileToken: 'unrelated-token' }, () => {}, async () => {
      requests++;
      return new Response('private backend error', { status, headers: { location: 'https://evil.test' } });
    });
    await assert.rejects(api.file(900, file(900, 'task', 123).sharedLink), error => {
      assert.equal(error.code, code); assert.equal(error.status, status);
      assert.doesNotMatch(error.message, /synthetic-file|unrelated-token|private backend|evil/);
      return true;
    });
    assert.equal(requests, 1);
  }
});

test('v2 attachment bytes retain declared and streaming size limits', async () => {
  for (const headers of [{ 'content-length': '30' }, {}]) {
    const api = new ApiClient({ ...config, maxAttachmentBytes: 10 }, () => {}, async () => new Response(new Uint8Array(30), { headers }));
    await assert.rejects(api.file(900, file(900, 'task', 123).sharedLink), { code: 'SIZE_LIMIT' });
  }
});

test('task context flows through ZIP inventory and explicit JavaScript and Markdown members', async () => {
  const members = { 'worker.js': 'self.addEventListener("fetch", () => {});', 'GUIDE.md': '# Synthetic instructions\nRead as text only.' };
  const bytes = zip(members);
  const context = new TaskContextService(new ApiClient({ ...config, timeoutMs: process.env.CI ? 60000 : 10000 }, () => {}, fixtureFetch({ fileBytes: bytes, fileMime: 'application/zip' })));
  assert.ok((await context.getContext(123)).attachments.some(f => f.fileId === 900));
  const attachments = new AttachmentService(context);
  const inventory = await attachments.read(123, 900);
  assert.equal(inventory.kind, 'zip'); assert.equal(inventory.complete, true);
  assert.deepEqual(inventory.entries.map(e => e.name).sort(), Object.keys(members).sort());
  assert.equal(inventory.text, undefined);
  for (const [archiveMember, text] of Object.entries(members)) {
    const result = await attachments.read(123, 900, 15000, 30, { archiveMember });
    assert.equal(result.kind, 'zip'); assert.equal(result.complete, true);
    assert.equal(result.text, text);
    assert.equal(result.downloadedBytes, bytes.length);
  }
});

test('attachment fetch HTTP 500 and corrupt ZIP inventory return different errors', async () => {
  for (const [downloadFails, code] of [[true, 'API_ERROR'], [false, 'DOCUMENT_EXTRACTION_FAILED']]) {
    const fixture = fixtureFetch({ fileBytes: Buffer.from([0x50, 0x4b, 3, 4, 0, 0]), fileMime: 'application/zip' });
    const api = new ApiClient({ ...config, timeoutMs: process.env.CI ? 60000 : 10000 }, () => {}, (url, init) => downloadFails && url.pathname === '/api/v2/files/900' ? Promise.resolve(new Response('private body', { status: 500 })) : fixture(url, init));
    await assert.rejects(new AttachmentService(new TaskContextService(api)).read(123, 900), { code });
  }
});
