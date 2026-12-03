import { createHash } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { readLocalFile, writeLocalFile, withLocalLock } from './local-state.js';
import { MooTeamError } from './errors.js';
import { z } from 'zod/v4';

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => [key, canonical(v)]));
  return value;
}
export const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const stepSchema = z.object({
  state: z.enum(['pending', 'dispatched', 'verified', 'rejected']),
  id: z.number().int().positive().optional(),
  expected: z.string().optional(),
  before: z.array(z.number()).max(10000).optional(),
  previous: z.number().nullable().optional(),
  error: z.string().optional(),
  httpStatus: z.number().optional(),
  contentHash: z.string().length(64).optional(),
}).strict();
export type Step = z.infer<typeof stepSchema>;
const operationSchema = z.object({
  intent: z.string(), company: z.string(), actor: z.number(), taskId: z.number(), url: z.string(),
  at: z.number(), steps: z.record(z.string(), stepSchema),
  credentialHash: z.string().length(64).optional(),
}).strict();
export type Operation = z.infer<typeof operationSchema>;
const schema = z.object({ version: z.literal(1), operations: z.record(z.string(), operationSchema) }).strict();
const maxBytes = 1048576;

/** Global cross-process lock covers reconciliation and dispatch as well as each atomic receipt. */
export async function withJournal<T>(path: string, action: (operations: Record<string, Operation>, save: () => Promise<void>) => Promise<T>) {
  return withLocalLock(path, async () => {
    const bytes = await readLocalFile(path, maxBytes);
    const state = bytes ? schema.parse(JSON.parse(gunzipSync(bytes, { maxOutputLength: 8 * maxBytes }).toString())) : { version: 1 as const, operations: {} as Record<string, Operation> };
    const save = async () => {
      for (const [key, op] of Object.entries(state.operations)) {
        if (Date.now() - op.at > 90 * 86400000 && Object.values(op.steps).every(s => s.state === 'verified')) delete state.operations[key];
      }
      const json = JSON.stringify(state);
      schema.parse(state);
      const output = gzipSync(json);
      if (output.length > maxBytes || Buffer.byteLength(json) > 8 * maxBytes) throw new MooTeamError('JOURNAL_FULL', 'Operation journal is full. Unresolved operations were preserved.');
      await writeLocalFile(path, output);
    };
    return action(state.operations, save);
  });
}
