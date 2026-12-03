import { z } from 'zod/v4';
import { MooTeamError } from './errors.js';

const run = z.object({
  text: z.string().max(50000),
  styles: z.array(z.enum(['BOLD', 'ITALIC', 'UNDERLINE', 'STRIKETHROUGH', 'CODE'])).max(5).optional(),
  link: z.string().url().max(2048).optional(),
  mention: z.object({ userId: z.number().int().positive(), expectedName: z.string().min(1).max(200) }).strict().optional(),
}).strict();
export const documentSchema = z.array(z.union([
  z.object({ type: z.enum(['unstyled', 'header-one', 'header-two', 'unordered-list-item', 'ordered-list-item', 'blockquote', 'code-block']), runs: z.array(run).max(200) }).strict(),
  z.object({ type: z.literal('image'), upload: z.string().min(1).max(80) }).strict(),
])).min(1).max(300);
export type CommentDocument = z.infer<typeof documentSchema>;
export type Draft = { blocks: any[]; entityMap: Record<string, any> };

export function encodeDocument(document: CommentDocument, files: Record<string, { fileId: number; name: string }>): Draft {
  const entityMap: Record<string, any> = {};
  const entity = (type: string, data: unknown) => {
    const key = Object.keys(entityMap).length;
    entityMap[key] = { type, mutability: type === 'LINK' ? 'MUTABLE' : 'IMMUTABLE', data };
    return key;
  };
  const blocks = document.map((block, index) => {
    const base = { key: 'mcp' + index.toString(36), depth: 0, data: {}, inlineStyleRanges: [] as any[], entityRanges: [] as any[] };
    if (block.type === 'image') {
      const file = files[block.upload];
      if (!file) throw new MooTeamError('MISSING_UPLOAD', 'Inline image must reference an upload in this operation.');
      return { ...base, type: 'atomic', text: ' ', entityRanges: [{ offset: 0, length: 1, key: entity('IMAGE', file) }] };
    }
    let text = '';
    for (const part of block.runs) {
      const offset = text.length; // Draft offsets are UTF-16 code units, including surrogate pairs.
      if (part.link && !/^https?:\/\//i.test(part.link)) throw new MooTeamError('INVALID_LINK', 'Comment links must use HTTP or HTTPS.');
      if (part.link && part.mention) throw new MooTeamError('INVALID_DOCUMENT', 'A text run cannot be both a mention and a link.');
      const value = part.mention ? ' [@' + part.mention.expectedName + '] ' : part.text;
      text += value;
      for (const style of part.styles ?? []) base.inlineStyleRanges.push({ offset, length: value.length, style });
      if (part.mention) base.entityRanges.push({ offset, length: value.length, key: entity('MENTION', { userId: part.mention.userId, type: 'user' }) });
      else if (part.link) base.entityRanges.push({ offset, length: value.length, key: entity('LINK', { url: part.link }) });
    }
    return { ...base, type: block.type, text };
  });
  if (blocks.at(-1)?.type === 'atomic') blocks.push({ key: 'mcpend', type: 'unstyled', text: '', depth: 0, data: {}, inlineStyleRanges: [], entityRanges: [] });
  return { blocks, entityMap };
}
