export function writeFixture() {
  const task = { taskId: 123, companyId: 1, projectId: 45, userId: 20, statusId: 3 };
  const comments = [], times = [], files = [];
  const mutations = [];
  const controls = { drop: '', rejectStatus: false, incomplete: false };
  const actor = { userId: 10, companyId: 1, companyAlias: 'WSfixture' };
  const fetcher = async (input, init) => {
    const url = new URL(input);
    if (url.origin !== 'https://api.moo.team') throw Error('Wrong origin');
    const path = url.pathname.replace('/api/v2', '');
    const method = init.method;
    const page = items => Response.json({ items, _meta: { currentPage: 1, pageCount: controls.incomplete ? 2 : 1, totalCount: items.length } });
    const values = init.body instanceof FormData ? Object.fromEntries([...init.body].map(([k, v]) => {
      try { return [k, JSON.parse(v)]; } catch { return [k, v]; }
    })) : init.body ? JSON.parse(init.body) : {};
    let response;
    if (method === 'GET') {
      if (path === '/workspaces/profile') return Response.json(actor);
      if (path === '/tasks/123') return Response.json(task);
      if (path === '/projects/45') return Response.json({ projectId: 45, workflowId: 2 });
      if (path === '/project-team-maps') return page([{ projectId: 45, userId: 20, profile: { firstname: 'Sam', lastname: 'Example' } }]);
      if (path === '/task-statuses') return page([{ workflowId: 2, statusId: 4, name: 'Development' }]);
      if (path === '/comments') return page(comments);
      if (path === '/task-times') return page(times);
      if (path.startsWith('/comments/')) {
        const c = comments.find(c => c.commentId === Number(path.split('/').at(-1)));
        return c ? Response.json(c) : new Response('', { status: 404 });
      }
      if (path.startsWith('/files/')) return Response.json(files.find(f => f.fileId === Number(path.split('/').at(-1))));
    }
    mutations.push({ method, path });
    if (path === '/files/upload') { response = { fileId: files.length + 100, uploadedBy: actor.userId }; files.push(response); }
    else if (method === 'POST' && path === '/comments') {
      response = { ...values, commentId: comments.length + 1, createdBy: actor.userId, timeUpdated: 'original', files: values.files.map(fileId => ({ fileId })) }; comments.push(response);
    } else if (method === 'PUT' && path.startsWith('/comments/')) {
      response = comments.find(c => c.commentId === values.commentId);
      Object.assign(response, values, { timeUpdated: 'edited', files: values.files.map(fileId => ({ fileId })) });
    } else if (method === 'DELETE' && path.startsWith('/comments/')) {
      const index = comments.findIndex(c => c.commentId === Number(path.split('/').at(-1)));
      if (index >= 0) comments.splice(index, 1);
      response = {};
    } else if (path === '/task-times') {
      response = { ...values, userId: actor.userId, timeId: times.length + 1 }; times.push(response);
    } else if (path === '/tasks/123') {
      if ('statusId' in values && controls.rejectStatus) return new Response('', { status: 403 });
      Object.assign(task, values); response = task;
    } else throw Error('Unexpected request ' + method + path);
    if (controls.drop === path) { controls.drop = ''; throw Error('Response lost after commit'); }
    if (path === '/comments' && method === 'POST') {
      response.newContent.blocks = response.newContent.blocks.map(b => ({ key: b.key, data: [], text: b.text, type: b.type, depth: b.depth, entityRanges: b.entityRanges.map(({ key, length, offset }) => ({ key, length, offset })), inlineStyleRanges: b.inlineStyleRanges.map(({ style, length, offset }) => ({ style, length, offset })) }));
      response.newContent.entityMap = Object.values(response.newContent.entityMap);
    }
    return Response.json(response);
  };
  return { fetcher, task, comments, times, files, mutations, controls, actor };
}
