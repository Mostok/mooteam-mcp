import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createServer } from '../dist/server.js';
import { config } from './fixtures.mjs';
import { writeFixture } from './write-fixture.mjs';

const directory = process.env.SYNTHETIC_STATE_DIR;
if (!directory) throw Error('Synthetic state directory required');
const fixture = writeFixture();
const remotePath = join(directory, 'synthetic-remote.json');
try {
  const saved = JSON.parse(await readFile(remotePath, 'utf8'));
  Object.assign(fixture.task, saved.task);
  fixture.comments.push(...saved.comments); fixture.times.push(...saved.times);
  fixture.files.push(...saved.files); fixture.mutations.push(...saved.mutations);
} catch (error) { if (error.code !== 'ENOENT') throw error; }
fixture.controls.rejectStatus = process.env.SYNTHETIC_REJECT_STATUS === 'yes';
const fetcher = async (input, init) => {
  if (process.env.SYNTHETIC_REJECT_COMMENT === 'yes' && init.method === 'POST' && new URL(input).pathname === '/api/v2/comments') return new Response('', { status: 403 });
  try {
    const saved = JSON.parse(await readFile(remotePath, 'utf8'));
    Object.assign(fixture.task, saved.task);
    for (const key of ['comments', 'times', 'files', 'mutations']) fixture[key].splice(0, fixture[key].length, ...saved[key]);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const response = await fixture.fetcher(input, init);
  await writeFile(remotePath, JSON.stringify({ task: fixture.task, comments: fixture.comments, times: fixture.times, files: fixture.files, mutations: fixture.mutations }));
  return response;
};
serveStdio(() => createServer({ ...config, writesEnabled: true, writeRequestIntervalMs: 0, writeJournalFile: join(directory, 'operations.json.gz') }, fetcher));
