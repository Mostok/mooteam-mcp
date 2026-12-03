import { z } from 'zod/v4';
import { documentSchema, encodeDocument } from './comment-document.js';
import { MooTeamError } from './errors.js';
import { WriteApi } from './write-api.js';
import { parseTaskReference } from './task-reference.js';

const personSchema = z.object({ userId: z.number().int().positive(), expectedName: z.string().min(1).max(200) }).strict();
export const updateSchema = z.object({
  operationId: z.string().regex(/^[A-Za-z0-9_-]{8,100}$/),
  task: z.union([z.number().int().positive(), z.string().max(4096)]),
  uploads: z.array(z.object({ key: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), name: z.string().min(1).max(200), mimeType: z.string().max(100), base64: z.string().max(14 * 1024 * 1024).optional() }).strict()).max(10).default([]),
  comment: z.object({ document: documentSchema, editCommentId: z.number().int().positive().optional(), expectedRevision: z.string().length(64).optional(), mode: z.enum(['append', 'replace', 'patch']).default('append'), blockKeys: z.array(z.string().min(1).max(100)).max(300).optional() }).strict().optional(),
  time: z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), minutes: z.number().int().min(1).max(1439), start: z.string().regex(/^\d{2}:\d{2}$/).default('12:00'), description: z.string().max(1000).default('') }).strict().optional(),
  status: z.object({ statusId: z.number().int().positive(), expectedName: z.string().min(1).max(200) }).strict().optional(),
  assignee: personSchema.optional(),
}).strict().refine(v => Boolean(v.comment || v.time || v.status || v.assignee), 'At least one action is required.');
export type UpdateIntent = z.infer<typeof updateSchema>;

/** Date-only requests start at noon Moscow; caller can specify another start time. */
export function timeInterval(time: NonNullable<UpdateIntent['time']>) {
  const [hours, minutes] = time.start.split(':').map(Number);
  if (hours! > 23 || minutes! > 59 || hours! * 60 + minutes! + time.minutes >= 1440) throw new MooTeamError('INVALID_TIME', 'The interval must start and finish on the requested date. Specify an earlier start time.');
  const startTime = Date.parse(time.date + 'T' + time.start + ':00+03:00') / 1000;
  if (!Number.isFinite(startTime) || new Date((startTime + 10800) * 1000).toISOString().slice(0, 10) !== time.date) throw new MooTeamError('INVALID_TIME', 'Invalid calendar date.');
  return { startTime, endTime: startTime + time.minutes * 60 };
}

export async function resolveIntent(api: WriteApi, input: UpdateIntent, verifiedUploads = new Set<string>(), authenticatedActor?: any) {
  const reference = parseTaskReference(input.task);
  const actor = authenticatedActor ?? await api.request('GET', '/workspaces/profile');
  if (!Number.isSafeInteger(actor.userId) || !actor.companyId || !actor.companyAlias) throw new MooTeamError('IDENTITY_UNKNOWN', 'Cannot resolve the authenticated workspace profile.');
  if (reference.workspace && reference.workspace !== actor.companyAlias) throw new MooTeamError('WORKSPACE_MISMATCH', 'The task link belongs to another workspace.');
  const task = await api.request('GET', '/tasks/' + reference.taskId);
  if (task.companyId !== actor.companyId || task.taskId !== reference.taskId || reference.projectId && reference.projectId !== task.projectId) throw new MooTeamError('TASK_SCOPE_MISMATCH', 'Task scope does not match the request.');
  const names = new Map<number, string>();
  const people = [input.assignee, ...input.comment?.document.flatMap(b => b.type === 'image' ? [] : b.runs.map(r => r.mention)) ?? []].filter(p => p !== undefined);
  if (people.length) {
    const team = await api.collection('/project-team-maps', { 'filters[projectId]': task.projectId, expand: 'profile' });
    for (const member of team) {
      if (member.projectId !== task.projectId || !member.profile) continue;
      names.set(member.userId, [member.profile.firstname, member.profile.lastname].filter(Boolean).join(' ').trim());
    }
    for (const person of people) if (names.get(person.userId)?.toLocaleLowerCase() !== person.expectedName.trim().toLocaleLowerCase()) throw new MooTeamError('PARTICIPANT_MISMATCH', 'Resolve an eligible project participant ID and full name before writing.');
  }
  if (input.status) {
    const project = await api.request('GET', '/projects/' + task.projectId);
    if (!project.workflowId) throw new MooTeamError('WORKFLOW_UNKNOWN', 'Cannot resolve the project workflow.');
    const statuses = await api.collection('/task-statuses', { 'filters[workflowId]': project.workflowId });
    if (!statuses.some(s => s.workflowId === project.workflowId && s.statusId === input.status!.statusId && s.name.toLocaleLowerCase() === input.status!.expectedName.toLocaleLowerCase())) throw new MooTeamError('STATUS_MISMATCH', 'The selected status does not match this project workflow.');
  }
  const files: Record<string, { fileId: number; name: string }> = {};
  let total = 0;
  for (const file of input.uploads) {
    if (file.base64 === undefined) {
      if (!verifiedUploads.has(file.key)) throw new MooTeamError('MISSING_UPLOAD_BYTES', 'Original bytes are required for an upload that has not been verified.');
      files[file.key] = { fileId: 1, name: file.name };
      continue;
    }
    const bytes = Buffer.from(file.base64, 'base64');
    total += bytes.length;
    if (files[file.key] || /[\/\\\x00-\x1f]/.test(file.name) || bytes.toString('base64') !== file.base64 || !bytes.length || bytes.length > api.config.maxAttachmentBytes || total > 10 * 1024 * 1024) throw new MooTeamError('INVALID_UPLOAD', 'Upload keys, names, base64 or byte limits are invalid.');
    files[file.key] = { fileId: 1, name: file.name };
  }
  if (input.uploads.length && !input.comment) throw new MooTeamError('INVALID_UPLOAD', 'Uploads require a comment.');
  for (const block of input.comment?.document ?? []) if (block.type === 'image') {
    const upload = input.uploads.find(f => f.key === block.upload);
    if (!upload || !['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(upload.mimeType)) throw new MooTeamError('INVALID_IMAGE', 'Inline images must reference an image upload.');
  }
  if (input.comment) {
    if (input.comment.mode === 'patch' && (!input.comment.editCommentId || input.comment.blockKeys?.length !== input.comment.document.length || new Set(input.comment.blockKeys).size !== input.comment.blockKeys.length)) throw new MooTeamError('INVALID_PATCH', 'Patch mode requires one unique existing block key per replacement block.');
    const document = encodeDocument(input.comment.document, files);
    if (JSON.stringify(document).length > 200000) throw new MooTeamError('DOCUMENT_TOO_LARGE', 'Comment document exceeds 200000 characters.');
    if (input.comment.editCommentId && !input.comment.expectedRevision) throw new MooTeamError('REVISION_REQUIRED', 'Read the original raw comment revision before replacing it.');
  }
  return { actor, task, interval: input.time ? timeInterval(input.time) : undefined, url: `https://new-app.moo.team/${actor.companyAlias}/projects/${task.projectId}/tasks?modal=task-view&taskId=${task.taskId}` };
}
