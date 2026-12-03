import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { config } from './fixtures.mjs';
import { writeFixture } from './write-fixture.mjs';
import { TaskUpdateService, commentRevision } from '../dist/task-update.js';
import { WriteApi } from '../dist/write-api.js';
import { timeInterval, updateSchema } from '../dist/write-intent.js';
import { encodeDocument } from '../dist/comment-document.js';
import { withJournal } from '../dist/write-journal.js';

const document = [{ type: 'unstyled', runs: [{ text: 'Private report 😀', styles: ['BOLD'] }, { text: '', mention: { userId: 20, expectedName: 'Sam Example' } }] }];
const instruction = () => ({ operationId: 'original-001', task: 123, comment: { document }, time: { date: '2026-11-30', minutes: 15 }, status: { statusId: 4, expectedName: 'Development' }, assignee: { userId: 20, expectedName: 'Sam Example' } });
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'mooteam-write-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = { ...config, writesEnabled: true, writeRequestIntervalMs: 0, writeJournalFile: join(dir, 'operations.json.gz') };
  const fixture = writeFixture();
  const service = () => new TaskUpdateService(new WriteApi(settings, fixture.fetcher));
  return { ...fixture, settings, service, dir };
}

test('ordered Draft images, mentions and UTF-16 style offsets survive encoding', () => {
  const draft = encodeDocument([...document, { type: 'image', upload: 'a' }, { type: 'unstyled', runs: [{ text: 'between' }] }, { type: 'image', upload: 'b' }], { a: { fileId: 1, name: 'a.png' }, b: { fileId: 2, name: 'b.png' } });
  assert.deepEqual(draft.blocks.map(b => b.type), ['unstyled', 'atomic', 'unstyled', 'atomic', 'unstyled']);
  assert.equal(draft.blocks[0].entityRanges[0].offset, 'Private report 😀'.length);
  assert.deepEqual(Object.values(draft.entityMap).map(e => e.type), ['MENTION', 'IMAGE', 'IMAGE']);
});

test('write routes disabled by default, foreign routes and owner time fields rejected', async () => {
  let requests = 0;
  const api = new WriteApi(config, async () => { requests++; });
  await assert.rejects(api.request('POST', '/comments', {}), { code: 'WRITES_DISABLED' });
  await assert.rejects(api.request('PUT', '/projects/45', {}), { code: 'ROUTE_NOT_ALLOWED' });
  assert.equal(requests, 0);
  assert.throws(() => updateSchema.parse({ ...instruction(), time: { date: '2026-11-30', minutes: 15, userId: 20 } }));
  assert.throws(() => timeInterval({ date: '2026-02-30', start: '12:00', minutes: 15 }));
  assert.throws(() => timeInterval({ date: '2026-11-30', start: '23:50', minutes: 15 }));
});

test('partial completion survives service restart and resumes without duplicate comment or time', async t => {
  const f = await setup(t);
  f.controls.rejectStatus = true;
  const first = await f.service().apply(instruction());
  assert.equal(first.complete, false);
  assert.equal(first.steps.find(s => s.name === 'comment').id, 1);
  assert.match(first.steps.find(s => s.name === 'comment').commentUrl, /#comment-1$/);
  assert.equal(f.times[0].userId, 10);
  assert.equal(f.times[0].endTime - f.times[0].startTime, 900);
  f.controls.rejectStatus = false;
  assert.equal((await f.service().apply(instruction())).complete, true);
  assert.equal((await f.service().apply(instruction())).complete, true);
  assert.equal(f.comments.length, 1); assert.equal(f.times.length, 1);
  const saved = gunzipSync(await readFile(f.settings.writeJournalFile)).toString();
  assert.ok(!saved.includes('Private report'));
  assert.ok(!saved.includes(config.token));
});

for (const path of ['/comments', '/task-times']) test('commit then drop reconciles ' + path + ' without replay', async t => {
  const f = await setup(t);
  f.controls.drop = path;
  assert.equal((await f.service().apply(instruction())).complete, false);
  assert.equal((await f.service().apply(instruction())).complete, true);
  assert.equal(f.mutations.filter(m => m.path === path && m.method === 'POST').length, 1);
});

test('unknown upload stays blocked, concurrent resume runs only once', async t => {
  const f = await setup(t);
  const request = { ...instruction(), uploads: [{ key: 'a', name: 'a.txt', mimeType: 'text/plain', base64: Buffer.from('synthetic file').toString('base64') }] };
  f.controls.drop = '/files/upload';
  await f.service().apply(request);
  const retry = await f.service().apply(request);
  assert.equal(retry.steps[0].error, 'UPLOAD_OUTCOME_UNKNOWN');
  assert.equal(f.files.length, 1); assert.equal(f.comments.length, 0);
  const other = { ...instruction(), operationId: 'concurrent-002' };
  const results = await Promise.all([f.service().apply(other), f.service().apply(other)]);
  assert.ok(results.every(r => r.complete));
  assert.equal(f.comments.length, 1); assert.equal(f.times.length, 1);
});

test('append edit preserves unknown entities, old files and images; revision and deletion are scoped', async t => {
  const f = await setup(t);
  f.comments.push({ commentId: 5, createdBy: 10, entity: 'task', entityId: 123, files: [{ fileId: 999 }], newContent: { blocks: [{ key: 'old', type: 'atomic', text: ' ', depth: 0, data: {}, entityRanges: [{ offset: 0, length: 1, key: 0 }], inlineStyleRanges: [] }], entityMap: { 0: { type: 'CUSTOM', data: { fileId: 999 }, mutability: 'IMMUTABLE' } } } });
  const original = structuredClone(f.comments[0]);
  const request = { operationId: 'edit-original', task: 123, comment: { document, editCommentId: 5, expectedRevision: commentRevision(original) } };
  assert.equal((await f.service().apply(request)).complete, true);
  assert.deepEqual(f.comments[0].newContent.blocks[0], original.newContent.blocks[0]);
  assert.deepEqual(f.comments[0].newContent.entityMap[0], original.newContent.entityMap[0]);
  assert.deepEqual(f.comments[0].files, original.files);
  assert.equal((await f.service().apply(request)).complete, true);
  const revision = commentRevision(f.comments[0]);
  assert.equal((await f.service().removeComment('delete-original', 123, 5, revision)).complete, true);
  assert.equal((await f.service().removeComment('delete-original', 123, 5, revision)).complete, true);
  assert.equal(f.comments.length, 0);
});

test('mismatched identities, ambiguous results and corrupt journals prevent further writes', async t => {
  const f = await setup(t);
  f.controls.drop = '/comments';
  await f.service().apply(instruction());
  f.comments.push({ ...structuredClone(f.comments[0]), commentId: 2 });
  assert.equal((await f.service().apply(instruction())).steps[0].error, 'COMMENT_OUTCOME_UNKNOWN');
  assert.equal(f.times.length, 0);
  await assert.rejects(f.service().apply({ ...instruction(), time: { date: '2026-11-30', minutes: 30 } }), { code: 'OPERATION_MISMATCH' });
  f.actor.userId = 99;
  await assert.rejects(f.service().apply(instruction()), { code: 'OPERATION_MISMATCH' });
  await writeFile(f.settings.writeJournalFile, 'broken');
  const count = f.mutations.length;
  await assert.rejects(f.service().apply(instruction()));
  assert.equal(f.mutations.length, count);
});

test('patch replaces a chosen paragraph while retaining image order, mention and file manifest', async t => {
  const f = await setup(t);
  const bytes = Buffer.from('synthetic image').toString('base64');
  const request = { operationId: 'ordered-images-001', task: 123, uploads: ['a', 'b'].map(key => ({ key, name: key + '.png', mimeType: 'image/png', base64: bytes })), comment: { document: [...document, { type: 'image', upload: 'a' }, { type: 'unstyled', runs: [{ text: 'middle' }] }, { type: 'image', upload: 'b' }] } };
  assert.equal((await f.service().apply(request)).complete, true);
  const before = structuredClone(f.comments[0]);
  const update = { operationId: 'patch-paragraph-001', task: 123, comment: { editCommentId: before.commentId, expectedRevision: commentRevision(before), mode: 'patch', blockKeys: [before.newContent.blocks[2].key], document: [{ type: 'unstyled', runs: [{ text: 'updated paragraph' }] }] } };
  assert.equal((await f.service().apply(update)).complete, true);
  assert.equal(f.comments[0].newContent.blocks[2].text, 'updated paragraph');
  for (const index of [0, 1, 3]) assert.deepEqual(f.comments[0].newContent.blocks[index], before.newContent.blocks[index]);
  assert.deepEqual(f.comments[0].files, before.files);
  assert.equal(f.files.length, 2);
});

test('validation conflicts, incomplete source and expired auth stop before dispatch', async t => {
  const f = await setup(t);
  await assert.rejects(f.service().apply({ ...instruction(), task: 'https://new-app.moo.team/WSfixture/projects/99/tasks?taskId=123' }), { code: 'TASK_SCOPE_MISMATCH' });
  await assert.rejects(f.service().apply({ ...instruction(), assignee: { userId: 20, expectedName: 'Wrong Person' } }), { code: 'PARTICIPANT_MISMATCH' });
  f.controls.incomplete = true;
  await assert.rejects(f.service().apply(instruction()), { code: 'INCOMPLETE_SOURCE' });
  assert.equal(f.mutations.length, 0);
  const api = new WriteApi({ ...f.settings, writeRequestIntervalMs: 0 }, async () => new Response('', { status: 401 }));
  await assert.rejects(api.request('GET', '/workspaces/profile'), { code: 'AUTH_EXPIRED' });
});

test('mutation transport never retries server error or malformed success body', async () => {
  for (const response of [new Response('', { status: 500 }), new Response('invalid json')]) {
    let calls = 0;
    const api = new WriteApi({ ...config, writesEnabled: true, writeRequestIntervalMs: 0 }, async () => { calls++; return response; });
    await assert.rejects(api.request('POST', '/comments', {}), { code: 'WRITE_OUTCOME_UNKNOWN' });
    assert.equal(calls, 1);
  }
});

test('a verification GET denial cannot turn a committed POST into a retryable rejection', async t => {
  const f = await setup(t);
  let deny = true;
  const fetcher = async (input, init) => {
    if (init.method === 'GET' && new URL(input).pathname.match(/\/comments\/\d+$/) && deny) {
      deny = false;
      return new Response('', { status: 403 });
    }
    return f.fetcher(input, init);
  };
  const service = new TaskUpdateService(new WriteApi(f.settings, fetcher));
  const first = await service.apply(instruction());
  assert.equal(first.steps[0].state, 'dispatched');
  assert.equal(first.steps[0].error, 'ACCESS_DENIED');
  assert.equal((await service.apply(instruction())).complete, true);
  assert.equal(f.comments.length, 1);
});

test('bounded journal preserves unresolved receipts and a crash-left lock blocks dispatch', async t => {
  const f = await setup(t);
  f.controls.rejectStatus = true;
  await f.service().apply(instruction());
  await withJournal(f.settings.writeJournalFile, async (operations, save) => {
    operations['original-001'].at = 0;
    await save();
  });
  assert.equal((await f.service().status('original-001')).complete, false);
  const before = await readFile(f.settings.writeJournalFile);
  const mutations = f.mutations.length;
  await writeFile(f.settings.writeJournalFile + '.lock', '');
  await assert.rejects(f.service().apply(instruction()), { code: 'LOCAL_STATE_BUSY' });
  assert.deepEqual(await readFile(f.settings.writeJournalFile), before);
  assert.equal(f.mutations.length, mutations);
  await rm(f.settings.writeJournalFile + '.lock');
  f.controls.rejectStatus = false;
  assert.equal((await f.service().apply(instruction())).complete, true);
});

test('resume preflight denial returns prior receipts and can later finish without duplicates', async t => {
  const f = await setup(t);
  f.controls.rejectStatus = true;
  const request = instruction();
  const first = await f.service().apply(request);
  const originalComment = first.steps.find(s => s.name === 'comment');
  const denied = new TaskUpdateService(new WriteApi(f.settings, async (url, init) =>
    new URL(url).pathname === '/api/v2/task-statuses' ? new Response('', { status: 403 }) : f.fetcher(url, init)));
  const blocked = await denied.apply(request);
  assert.equal(blocked.complete, false);
  assert.equal(blocked.blocked.code, 'ACCESS_DENIED');
  assert.equal(blocked.blocked.httpStatus, 403);
  assert.deepEqual(blocked.steps.find(s => s.name === 'comment'), originalComment);
  assert.equal(blocked.steps.find(s => s.name === 'time').state, 'verified');
  const expiredFetch = async () => new Response('', { status: 401 });
  const expired = await new TaskUpdateService(new WriteApi(f.settings, expiredFetch)).apply(request);
  assert.equal(expired.blocked.code, 'AUTH_EXPIRED');
  assert.deepEqual(expired.steps.find(s => s.name === 'comment'), originalComment);
  await assert.rejects(new TaskUpdateService(new WriteApi({ ...f.settings, token: 'another-synthetic-token' }, expiredFetch)).apply(request), { code: 'AUTH_EXPIRED' });
  f.controls.rejectStatus = false;
  assert.equal((await f.service().apply(request)).complete, true);
  assert.equal(f.comments.length, 1);
  assert.equal(f.times.length, 1);
});

test('invalid edit keys and lossy replacement are rejected before uploading', async t => {
  const f = await setup(t);
  await f.service().apply(instruction());
  const source = f.comments[0];
  const mutations = f.mutations.length;
  const base = { task: 123, uploads: [{ key: 'note', name: 'note.txt', mimeType: 'text/plain', base64: Buffer.from('synthetic upload').toString('base64') }] };
  await assert.rejects(f.service().apply({ ...base, operationId: 'invalid-edit-key', comment: { editCommentId: source.commentId, expectedRevision: commentRevision(source), mode: 'patch', blockKeys: ['absent'], document } }), { code: 'INVALID_PATCH' });
  await assert.rejects(f.service().apply({ ...base, operationId: 'invalid-edit-mode', comment: { editCommentId: source.commentId, expectedRevision: commentRevision(source), mode: 'replace', document } }), { code: 'PRESERVATION_REQUIRED' });
  assert.equal(f.files.length, 0);
  assert.equal(f.mutations.length, mutations);
});

test('restart resumes verified uploads using metadata only and rejects altered content or metadata', async t => {
  const f = await setup(t);
  let denyComment = true;
  const api = new WriteApi(f.settings, async (url, init) =>
    new URL(url).pathname === '/api/v2/comments' && init.method === 'POST' && denyComment ? new Response('', { status: 403 }) : f.fetcher(url, init));
  const request = { ...instruction(), operationId: 'uploaded-receipt-only', uploads: [{ key: 'note', name: 'note.txt', mimeType: 'text/plain', base64: Buffer.from('synthetic upload').toString('base64') }] };
  const first = await new TaskUpdateService(api).apply(request);
  assert.equal(first.steps[0].state, 'verified');
  const resumed = { ...request, uploads: request.uploads.map(({ base64, ...metadata }) => metadata) };
  await assert.rejects(f.service().apply({ ...resumed, uploads: resumed.uploads.map(f => ({ ...f, name: 'changed.txt' })) }), { code: 'OPERATION_MISMATCH' });
  await assert.rejects(f.service().apply({ ...request, uploads: request.uploads.map(f => ({ ...f, base64: Buffer.from('changed bytes').toString('base64') })) }), { code: 'OPERATION_MISMATCH' });
  denyComment = false;
  assert.equal((await f.service().apply(resumed)).complete, true);
  assert.equal((await f.service().apply(request)).complete, true);
  assert.equal(f.files.length, 1);
  assert.deepEqual(f.comments[0].files, [{ fileId: 100 }]);
  assert.equal(f.times.length, 1);
  assert.equal((await f.service().status(request.operationId)).complete, true);
});

test('missing bytes for a new upload never dispatch a mutation', async t => {
  const f = await setup(t);
  await assert.rejects(f.service().apply({ ...instruction(), uploads: [{ key: 'new', name: 'note.txt', mimeType: 'text/plain' }] }), { code: 'MISSING_UPLOAD_BYTES' });
  assert.equal(f.mutations.length, 0);
});
