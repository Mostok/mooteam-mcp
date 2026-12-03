import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('standalone stdio process exposes GET-only remote tools and returns text and image content', async () => {
  const client = new Client({ name: 'synthetic-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['test/server-fixture.mjs'], stderr: 'pipe' }));
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(t => t.name).sort(), ['apply_task_update', 'delete_own_comment', 'get_task_update_status', 'get_task_write_context', 'get_related_tasks', 'get_task_changes', 'get_task_context', 'list_participants', 'list_projects', 'read_attachment', 'search_tasks', 'set_participant_role'].sort());
    assert.ok(tools.filter(t => t.name !== 'delete_own_comment').every(t => !t.annotations.destructiveHint));
    assert.equal(tools.find(t => t.name === 'set_participant_role').annotations.readOnlyHint, false);
    assert.equal(tools.find(t => t.name === 'search_tasks').annotations.readOnlyHint, true);
    const context = await client.callTool({ name: 'get_task_context', arguments: { task: '123' } });
    assert.notEqual(context.isError, true);
    assert.equal(context.structuredContent.comments.loaded, 21);
    const file = await client.callTool({ name: 'read_attachment', arguments: { task: '123', fileId: 900 } });
    assert.notEqual(file.isError, true);
    assert.equal(file.content[1].type, 'image');
    const rejected = await client.callTool({ name: 'get_task_context', arguments: { task: 'https://evil.test/123' } });
    assert.equal(rejected.isError, true);
  } finally { await client.close(); }
});

test('stdio workflow resumes after process restart without another comment or time entry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mooteam-write-stdio-'));
  const { readFile } = await import('node:fs/promises');
  const request = { operationId: 'stdio-resume-01', task: 123, comment: { document: [{ type: 'unstyled', runs: [{ text: 'Synthetic process report' }] }] }, time: { date: '2026-11-30', minutes: 15 }, status: { statusId: 4, expectedName: 'Development' } };
  const open = async (reject, rejectComment = false) => {
    const client = new Client({ name: 'write-stdio', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['test/write-server-fixture.mjs'], stderr: 'pipe', env: { ...process.env, SYNTHETIC_STATE_DIR: dir, SYNTHETIC_REJECT_STATUS: reject ? 'yes' : 'no', SYNTHETIC_REJECT_COMMENT: rejectComment ? 'yes' : 'no' } }));
    return client;
  };
  let client;
  try {
    client = await open(true);
    const first = await client.callTool({ name: 'apply_task_update', arguments: request });
    assert.notEqual(first.isError, true);
    assert.equal(first.structuredContent.complete, false);
    assert.equal(first.structuredContent.steps.find(s => s.name === 'status').error, 'ACCESS_DENIED');
    await client.close();
    client = await open(false);
    for (let i = 0; i < 2; i++) {
      const resumed = await client.callTool({ name: 'apply_task_update', arguments: request });
      assert.notEqual(resumed.isError, true);
      assert.equal(resumed.structuredContent.complete, true);
    }
    const remote = JSON.parse(await readFile(join(dir, 'synthetic-remote.json'), 'utf8'));
    assert.equal(remote.comments.length, 1);
    assert.equal(remote.times.length, 1);
    const competitor = await open(false);
    try {
      const competingRequest = { ...request, operationId: 'stdio-competing-01' };
      const results = await Promise.all([client.callTool({ name: 'apply_task_update', arguments: competingRequest }), competitor.callTool({ name: 'apply_task_update', arguments: competingRequest })]);
      assert.ok(results.every(r => !r.isError && r.structuredContent.complete));
      const afterRace = JSON.parse(await readFile(join(dir, 'synthetic-remote.json'), 'utf8'));
      assert.equal(afterRace.comments.length, 2);
      assert.equal(afterRace.times.length, 2);
    } finally { await competitor.close(); }
    await client.close();
    client = await open(false, true);
    const uploadRequest = { ...request, operationId: 'stdio-file-receipt-01', uploads: [{ key: 'note', name: 'note.txt', mimeType: 'text/plain', base64: Buffer.from('synthetic file bytes').toString('base64') }] };
    const uploaded = await client.callTool({ name: 'apply_task_update', arguments: uploadRequest });
    assert.equal(uploaded.structuredContent.steps[0].state, 'verified');
    assert.equal(uploaded.structuredContent.steps[1].error, 'ACCESS_DENIED');
    await client.close();
    client = await open(false);
    const resumedWithMetadata = await client.callTool({ name: 'apply_task_update', arguments: { ...uploadRequest, uploads: uploadRequest.uploads.map(({ base64, ...metadata }) => metadata) } });
    assert.notEqual(resumedWithMetadata.isError, true);
    assert.equal(resumedWithMetadata.structuredContent.complete, true);
    const afterUploadResume = JSON.parse(await readFile(join(dir, 'synthetic-remote.json'), 'utf8'));
    assert.equal(afterUploadResume.files.length, 1);
    assert.equal(afterUploadResume.comments.length, 3);
    assert.equal(afterUploadResume.times.length, 3);
  } finally { await client?.close(); await rm(dir, { recursive: true, force: true }); }
});

test('stdio tools integrate compact history, local roles, search and in-memory PDF rendering', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mooteam-protocol-'));
  const client = new Client({ name: 'synthetic-expanded-test', version: '1.0.0' });
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    return result;
  };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['test/server-fixture.mjs'], stderr: 'pipe', env: { ...process.env, SYNTHETIC_STATE_DIR: dir } }));
    const first = (await call('get_task_context', { task: 123, commentsLimit: 1 })).structuredContent;
    assert.equal(first.changesSincePreviousRead.baselineCreated, true);
    const again = (await call('get_task_changes', { task: 123 })).structuredContent;
    assert.equal(again.changed, false);
    assert.equal((await call('list_projects')).structuredContent.items[0].projectId, 45);
    assert.equal((await call('search_tasks', { query: 'synthetic', projectId: 45 })).structuredContent.items[0].taskId, 123);
    assert.equal((await call('list_participants', { query: 'Alex' })).structuredContent.items[0].userId, 10);
    await call('set_participant_role', { userId: 10, expectedName: 'Alex Example', role: 'QA', userConfirmed: true });
    const roleRead = (await call('get_task_context', { task: 123, trackChanges: false })).structuredContent;
    assert.equal(roleRead.task.creator.role, 'QA');
    assert.equal(roleRead.changesSincePreviousRead.baselineUpdated, false);
    assert.equal((await call('get_related_tasks', { task: 123 })).structuredContent.tasks.length, 0);
    const pages = await call('read_attachment', { task: 123, fileId: 900, pdfPages: [1] });
    assert.equal(pages.content[1].type, 'image');
    assert.deepEqual(pages.structuredContent.renderedPageNumbers, [1]);
    assert.equal(pages.structuredContent.images, undefined);
    assert.deepEqual((await readdir(dir)).sort(), ['history.json.gz', 'roles.json']);
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
});
