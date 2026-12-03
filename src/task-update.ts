import { WriteApi, WriteRejection, form } from './write-api.js';
import { updateSchema, resolveIntent, type UpdateIntent } from './write-intent.js';
import { encodeDocument, type Draft } from './comment-document.js';
import { digest, withJournal, type Operation, type Step } from './write-journal.js';
import { parseTaskReference } from './task-reference.js';
import { MooTeamError, publicError } from './errors.js';

const signature = (document: Draft, files: number[]) => digest({
  blocks: document.blocks.map(({ key: _key, ...block }) => ({ ...block, data: Array.isArray(block.data) && !block.data.length ? {} : block.data })),
  entityMap: Object.fromEntries(Object.entries(document.entityMap)), files: [...files].sort((a, b) => a - b),
});
const fileIds = (comment: any): number[] => (comment.files ?? []).map((f: any) => typeof f === 'number' ? f : f.fileId);
const rawDocument = (comment: any): Draft => {
  const raw = comment.newContent ?? comment.content;
  const document = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!Array.isArray(document?.blocks) || !document.entityMap) throw new MooTeamError('UNSUPPORTED_DOCUMENT', 'The existing editor format cannot be safely edited.');
  return document;
};
export const commentRevision = (comment: any) => digest({ document: rawDocument(comment), files: fileIds(comment), updated: comment.timeUpdated });

export class TaskUpdateService {
  constructor(readonly api: WriteApi) {}

  private requireJournal() {
    if (!this.api.config.writesEnabled) throw new MooTeamError('WRITES_DISABLED', 'Set MOOTEAM_WRITES=on to enable task updates.');
    if (!this.api.config.writeJournalFile) throw new MooTeamError('JOURNAL_REQUIRED', 'A writable operation journal is required.');
    return this.api.config.writeJournalFile;
  }

  async context(task: string | number, commentId?: number) {
    const resolved = await resolveIntent(this.api, updateSchema.parse({ operationId: 'read-context', task, time: { date: '2000-01-01', minutes: 1 } }));
    const project = await this.api.request('GET', '/projects/' + resolved.task.projectId);
    const [participants, statuses] = await Promise.all([
      this.api.collection('/project-team-maps', { 'filters[projectId]': project.projectId, expand: 'profile' }),
      this.api.collection('/task-statuses', { 'filters[workflowId]': project.workflowId }),
    ]);
    let comment;
    if (commentId) {
      const source = await this.api.request('GET', '/comments/' + commentId, undefined, { expand: 'files' });
      this.checkOwnComment(source, resolved.task.taskId, resolved.actor.userId);
      comment = { commentId, document: rawDocument(source), files: source.files, revision: commentRevision(source) };
    }
    return {
      actorId: resolved.actor.userId, taskId: resolved.task.taskId, projectId: project.projectId,
      assigneeId: resolved.task.userId, statusId: resolved.task.statusId, url: resolved.url,
      participants: participants.filter(p => p.projectId === project.projectId).map(p => ({ userId: p.userId, name: [p.profile?.firstname, p.profile?.lastname].filter(Boolean).join(' ') })),
      statuses: statuses.filter(s => s.workflowId === project.workflowId).map(s => ({ statusId: s.statusId, name: s.name })),
      comment,
    };
  }

  private checkOwnComment(comment: any, taskId: number, actorId: number) {
    if (comment.entity !== 'task' || Number(comment.entityId) !== taskId || Number(comment.createdBy ?? comment.author?.userId) !== actorId) throw new MooTeamError('COMMENT_SCOPE_MISMATCH', 'The selected comment must belong to this task and the authenticated author.');
  }

  async status(operationId: string) {
    return withJournal(this.requireJournal(), async operations => {
      const actor = await this.api.request('GET', '/workspaces/profile');
      const op = operations[operationId];
      if (!op || op.actor !== actor.userId || op.company !== this.api.config.company) throw new MooTeamError('OPERATION_NOT_FOUND', 'No operation for this account and workspace.');
      return this.result(operationId, op);
    });
  }

  async removeComment(operationId: string, task: string | number, commentId: number, expectedRevision: string) {
    return withJournal(this.requireJournal(), async (operations, save) => {
      const resolved = await resolveIntent(this.api, updateSchema.parse({ operationId, task, time: { date: '2000-01-01', minutes: 1 } }));
      const intent = digest({ taskId: resolved.task.taskId, commentId, expectedRevision, action: 'delete' });
      let op = operations[operationId];
      if (op && (op.intent !== intent || op.actor !== resolved.actor.userId || op.company !== this.api.config.company)) throw new MooTeamError('OPERATION_MISMATCH', 'The operation ID belongs to another request.');
      if (!op) {
        const source = await this.api.request('GET', '/comments/' + commentId, undefined, { expand: 'files' });
        this.checkOwnComment(source, resolved.task.taskId, resolved.actor.userId);
        if (commentRevision(source) !== expectedRevision) throw new MooTeamError('EDIT_CONFLICT', 'The comment revision changed.');
        op = { intent, company: this.api.config.company, actor: resolved.actor.userId, taskId: resolved.task.taskId, url: resolved.url, at: Date.now(), steps: { delete: { state: 'pending', id: commentId } } };
        operations[operationId] = op; await save();
      }
      const step = op.steps.delete!;
      if (step.state === 'verified') return this.result(operationId, op);
      try {
        if (step.state !== 'dispatched') {
          const current = await this.api.request('GET', '/comments/' + commentId, undefined, { expand: 'files' });
          this.checkOwnComment(current, op.taskId, op.actor);
          if (commentRevision(current) !== expectedRevision) throw new MooTeamError('EDIT_CONFLICT', 'The comment revision changed.');
          step.state = 'dispatched'; await save();
          await this.api.request('DELETE', '/comments/' + commentId);
        }
        // Complete scoped list avoids treating an authorization-related 404 as proof of deletion.
        const comments = await this.api.collection('/comments', { 'filters[entity]': 'task', 'filters[entityId]': op.taskId });
        if (comments.some(c => c.commentId === commentId)) throw new MooTeamError('DELETE_OUTCOME_UNKNOWN', 'Comment removal could not be verified.');
        step.state = 'verified'; delete step.error; delete step.httpStatus; await save();
      } catch (error) {
        if (step.state === 'verified') step.state = 'dispatched';
        step.error = publicError(error).code;
          if (error instanceof MooTeamError) step.httpStatus = error.status;
        if (error instanceof WriteRejection) step.state = 'rejected';
        await save();
      }
      return this.result(operationId, op);
    });
  }

  private result(operationId: string, operation: Operation) {
    return { operationId, taskId: operation.taskId, complete: Object.values(operation.steps).every(s => s.state === 'verified'), taskUrl: operation.url,
      steps: Object.entries(operation.steps).map(([name, step]) => ({ name, state: step.state, id: step.id, error: step.error, httpStatus: step.httpStatus, ...(name === 'comment' && step.id ? { commentUrl: operation.url + '#comment-' + step.id } : {}) })),
      instruction: 'Continue with the same operationId and original request. Unknown outcomes require reconciliation before another dispatch.' };
  }

  async apply(value: unknown) {
    const path = this.requireJournal();
    const input = updateSchema.parse(value);
    return withJournal(path, async (operations, save) => {
      let op = operations[input.operationId];
      if (op && op.company !== this.api.config.company) throw new MooTeamError('OPERATION_MISMATCH', 'The operation belongs to another workspace.');
      const reference = parseTaskReference(input.task);
      const identity = digest({ ...input, task: reference.taskId, uploads: input.uploads.map(f => ({ key: f.key, name: f.name, mimeType: f.mimeType, hash: f.base64 === undefined ? op?.steps['upload-' + f.key]?.contentHash : digest(f.base64) })) });
      if (op && op.intent !== identity) throw new MooTeamError('OPERATION_MISMATCH', 'This operationId is already bound to another instruction or identity.');
      const credentialHash = digest({ company: this.api.config.company, token: this.api.config.token });
      let actor;
      try {
        actor = await this.api.request('GET', '/workspaces/profile');
      } catch (error) {
        // Only the same previously authenticated credential may view offline receipts.
        if (!op || op.credentialHash !== credentialHash) throw error;
        return { ...this.result(input.operationId, op), complete: false, blocked: { ...publicError(error), httpStatus: error instanceof MooTeamError ? error.status : undefined } };
      }
      if (op && op.actor !== actor.userId) throw new MooTeamError('OPERATION_MISMATCH', 'The operation belongs to another identity.');
      const verifiedUploads = new Set(input.uploads.filter(f => op?.steps['upload-' + f.key]?.state === 'verified').map(f => f.key));
      let resolved: Awaited<ReturnType<typeof resolveIntent>>;
      try {
        resolved = await resolveIntent(this.api, input, verifiedUploads, actor);
      } catch (error) {
        if (!op) throw error;
        return { ...this.result(input.operationId, op), complete: false, blocked: { ...publicError(error), httpStatus: error instanceof MooTeamError ? error.status : undefined } };
      }
      if (!op) {
        op = { intent: identity, company: this.api.config.company, actor: resolved.actor.userId, credentialHash, taskId: resolved.task.taskId, url: resolved.url, at: Date.now(), steps: {} };
        for (const upload of input.uploads) op.steps['upload-' + upload.key] = { state: 'pending', contentHash: digest(upload.base64) };
        if (input.comment) op.steps.comment = { state: 'pending' };
        if (input.time) op.steps.time = { state: 'pending' };
        if (input.status) op.steps.status = { state: 'pending', previous: resolved.task.statusId ?? null };
        if (input.assignee) op.steps.assignee = { state: 'pending', previous: resolved.task.userId ?? null };
        // Check revision/ownership before the first upload.
        if (input.comment?.editCommentId) await this.prepareComment(input, op, true);
        operations[input.operationId] = op;
        await save();
      }
      for (const [name, step] of Object.entries(op.steps)) {
        if (step.state === 'verified') continue;
        try {
          if (name.startsWith('upload-')) {
            if (step.state === 'dispatched') throw new MooTeamError('UPLOAD_OUTCOME_UNKNOWN', 'Upload response was lost. Resolve the file ID before continuing; it will not be uploaded again.');
            const upload = input.uploads.find(f => name === 'upload-' + f.key)!;
            const body = new FormData();
            body.append('file', new Blob([Buffer.from(upload.base64!, 'base64')], { type: upload.mimeType }), upload.name);
            step.state = 'dispatched'; await save();
            const response = await this.api.request('POST', '/files/upload', body);
            const id = Number(response.fileId ?? response.items?.[0]?.fileId);
            if (!Number.isSafeInteger(id) || id < 1) throw new MooTeamError('UPLOAD_OUTCOME_UNKNOWN', 'Upload response did not contain a verified file ID.');
            step.id = id;
          } else if (name === 'comment') await this.comment(input, op, step, save);
          else if (name === 'time') await this.time(input, op, step, resolved.interval!, save);
          else await this.field(name, input, op, step, save);
          step.state = 'verified'; delete step.error; delete step.httpStatus; await save();
        } catch (error) {
          if (step.state === 'verified') step.state = 'dispatched';
          step.error = publicError(error).code;
          if (error instanceof MooTeamError) step.httpStatus = error.status;
          if (error instanceof WriteRejection) step.state = 'rejected';
          // A receipt write failure must not allow subsequent actions.
          try { await save(); } catch { /* Persisted dispatched intent remains the recovery source. */ }
          return this.result(input.operationId, op);
        }
      }
      return this.result(input.operationId, op);
    });
  }

  private async editSource(input: UpdateIntent, op: Operation) {
    const source = await this.api.request('GET', '/comments/' + input.comment!.editCommentId, undefined, { expand: 'files' });
    this.checkOwnComment(source, op.taskId, op.actor);
    if (commentRevision(source) !== input.comment!.expectedRevision) throw new MooTeamError('EDIT_CONFLICT', 'Comment changed since it was read.');
    // Replacing legacy/unknown rich content is deliberately refused to prevent silent loss.
    rawDocument(source);
    return source;
  }

  private async prepareComment(input: UpdateIntent, op: Operation, preview = false) {
    const files = Object.fromEntries(input.uploads.map(file => {
      const fileId = op.steps['upload-' + file.key]?.id;
      if (!fileId && !preview) throw new MooTeamError('MISSING_UPLOAD_RECEIPT', 'A verified upload receipt is required before posting.');
      return [file.key, { fileId: fileId ?? Number.MAX_SAFE_INTEGER, name: file.name }];
    }));
    let document = encodeDocument(input.comment!.document, files);
    let ids = Object.values(files).map(f => f.fileId);
    const edit = input.comment!.editCommentId;
    if (edit) {
      const source = await this.editSource(input, op);
      const old = rawDocument(source);
      if (input.comment!.mode === 'append' || input.comment!.mode === 'patch') {
        const entityMap = { ...old.entityMap };
        const keys: Record<string, number> = {};
        let next = Math.max(-1, ...Object.keys(entityMap).map(Number)) + 1;
        if (!Number.isSafeInteger(next)) throw new MooTeamError('UNSUPPORTED_DOCUMENT', 'Cannot preserve existing entity keys.');
        for (const [key, entity] of Object.entries(document.entityMap)) { keys[key] = next; entityMap[next++] = entity; }
        const existingKeys = new Set(old.blocks.map(b => b.key));
        const extra = document.blocks.map((b, index) => {
          let key = 'append' + index.toString(36);
          while (existingKeys.has(key)) key += 'x';
          return { ...b, key, entityRanges: b.entityRanges.map((range: any) => ({ ...range, key: keys[range.key] })) };
        });
        if (input.comment!.mode === 'patch') {
          const keysToReplace = input.comment!.blockKeys!;
          if (keysToReplace.some(key => !old.blocks.some(b => b.key === key && b.type !== 'atomic')) || extra.some(b => b.type === 'atomic')) throw new MooTeamError('INVALID_PATCH', 'Only existing text blocks can be patched.');
          document = { blocks: old.blocks.map(b => {
            const index = keysToReplace.indexOf(b.key);
            return index < 0 ? b : { ...extra[index], key: b.key };
          }), entityMap };
        } else document = { blocks: [...old.blocks, ...extra], entityMap };
      } else if (old.blocks.some(b => b.type === 'atomic' || !['unstyled', 'header-one', 'header-two', 'unordered-list-item', 'ordered-list-item', 'blockquote', 'code-block'].includes(b.type)) || Object.keys(old.entityMap).length) {
        throw new MooTeamError('PRESERVATION_REQUIRED', 'Use append mode to preserve the existing images, mentions, links and unknown entities.');
      }
      ids = [...new Set([...fileIds(source), ...ids])];
    }
    if (JSON.stringify(document).length > 200000) throw new MooTeamError('DOCUMENT_TOO_LARGE', 'Combined comment exceeds 200000 characters.');
    return { document, ids };
  }

  private async comment(input: UpdateIntent, op: Operation, step: Step, save: () => Promise<void>) {
    const edit = input.comment!.editCommentId;
    if (step.state !== 'dispatched') {
      const { document, ids } = await this.prepareComment(input, op);
      step.expected = signature(document, ids);
      step.before = edit ? ids : (await this.api.collection('/comments', { 'filters[entity]': 'task', 'filters[entityId]': op.taskId })).map(c => c.commentId);
      step.state = 'dispatched'; await save();
      const values = edit ? { commentId: edit, newContent: document, files: ids } : { entity: 'task', entityId: op.taskId, newContent: document, files: ids };
      const response = await this.api.request(edit ? 'PUT' : 'POST', '/comments' + (edit ? '/' + edit : ''), form(values), { expand: 'files' });
      const id = Number(response.commentId ?? edit);
      if (Number.isSafeInteger(id) && id > 0) { step.id = id; await save(); }
    }
    const candidates = step.id || edit
      ? [await this.api.request('GET', '/comments/' + (step.id ?? edit), undefined, { expand: 'files' })]
      : await this.api.collection('/comments', { 'filters[entity]': 'task', 'filters[entityId]': op.taskId, expand: 'files' });
    const matches = candidates.filter(c => {
      try { this.checkOwnComment(c, op.taskId, op.actor); return (edit || step.id || !step.before?.includes(c.commentId)) && signature(rawDocument(c), fileIds(c)) === step.expected; }
      catch { return false; }
    });
    if (matches.length !== 1) throw new MooTeamError('COMMENT_OUTCOME_UNKNOWN', 'Cannot uniquely verify the comment. The request will not be repeated.');
    step.id = matches[0].commentId;
  }

  private async time(input: UpdateIntent, op: Operation, step: Step, interval: { startTime: number; endTime: number }, save: () => Promise<void>) {
    const query = { 'filters[taskId]': op.taskId, 'filters[status]': 'stopped', 'filters[expenseType]': 'time' };
    const expected = { ...interval, taskId: op.taskId, description: input.time!.description };
    if (step.state !== 'dispatched') {
      step.before = (await this.api.collection('/task-times', query)).map(t => t.timeId);
      step.expected = digest(expected);
      step.state = 'dispatched'; await save();
      const response = await this.api.request('POST', '/task-times', form({ ...expected, autoRate: 1, type: 'time' }));
      if (Number.isSafeInteger(response.timeId)) { step.id = response.timeId; await save(); }
    }
    const matches = (await this.api.collection('/task-times', query)).filter(t => t.userId === op.actor && t.taskId === op.taskId && (step.id ? t.timeId === step.id : !step.before?.includes(t.timeId)) && digest({ startTime: Number(t.startTime), endTime: Number(t.endTime), taskId: t.taskId, description: t.description ?? '' }) === step.expected);
    if (matches.length !== 1) throw new MooTeamError('TIME_OUTCOME_UNKNOWN', 'Cannot uniquely verify the time entry. It will not be posted again.');
    step.id = matches[0].timeId;
  }

  private async field(name: string, input: UpdateIntent, op: Operation, step: Step, save: () => Promise<void>) {
    const key = name === 'status' ? 'statusId' : 'userId';
    const wanted = name === 'status' ? input.status!.statusId : input.assignee!.userId;
    const current = await this.api.request('GET', '/tasks/' + op.taskId);
    if (current[key] === wanted) return;
    if (step.state === 'dispatched') throw new MooTeamError('TASK_OUTCOME_UNKNOWN', 'Task field differs after dispatch. Check concurrent changes before continuing.');
    if ((current[key] ?? null) !== step.previous) throw new MooTeamError('TASK_CONFLICT', 'Task field changed since this operation started.');
    step.state = 'dispatched'; await save();
    await this.api.request('PUT', '/tasks/' + op.taskId, { [key]: wanted });
    const after = await this.api.request('GET', '/tasks/' + op.taskId);
    if (after[key] !== wanted) throw new MooTeamError('TASK_OUTCOME_UNKNOWN', 'Task update was not verified.');
  }
}
