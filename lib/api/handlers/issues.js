'use strict';

const { json } = require('../response.js');
const { ValidationError } = require('../../domain/errors.js');

const collection = 'admin/issues';
const issueId = /^[-_A-Za-z0-9]{20}$/;
const pageSize = 50;

async function readBody(request) {
  let body;
  try {
    body = await request.json();
  } catch (_) {}
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('Send a valid issue form.');
  }
  return body;
}

async function submitIssue(request, ctx) {
  const identity = request.headers.has('Authorization') ? await ctx.authService.verifyRequest(request) : null;
  const body = await readBody(request);
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (!description || description.length > 2000) {
    throw new ValidationError('Describe the issue in 1 to 2,000 characters.');
  }
  const pages = ['index.html', 'experiment-cover.html', 'experiment-main-cover.html', 'experiment-index.html', 'admin.html'];
  const id = await ctx.rtdb.push(collection, {
    description,
    page: pages.includes(body.page) ? body.page : '',
    reporter: identity ? identity.email : '',
    createdAt: Date.now(),
    status: 'open',
  });
  return json({ ok: true, id }, 201);
}

async function listIssues(request, ctx) {
  await ctx.authService.verifyAdminRequest(request);
  const before = new URL(request.url).searchParams.get('before');
  const query = { orderBy: '"$key"', limitToLast: pageSize + 1 };
  if (before) {
    if (!issueId.test(before)) throw new ValidationError('Invalid issue cursor.');
    query.endAt = JSON.stringify(before);
    query.limitToLast++;
  }
  const rows = await ctx.rtdb.get(collection, query) || {};
  const keys = Object.keys(rows).filter(id => id !== before).sort().reverse();
  const issues = keys.slice(0, pageSize).map(id => ({ ...rows[id], id }));
  return json({ ok: true, issues, next: keys.length > pageSize ? issues[pageSize - 1].id : null });
}

async function updateIssue(request, ctx) {
  await ctx.authService.verifyAdminRequest(request);
  const { id, status } = await readBody(request);
  if (typeof id !== 'string' || !issueId.test(id) || !['open', 'resolved'].includes(status)) {
    throw new ValidationError('Choose an existing issue and a valid status.');
  }
  await ctx.rtdb.transaction(collection + '/' + id, current => {
    if (!current) throw new ValidationError('Issue not found.', 404);
    return { ...current, status };
  });
  return json({ ok: true, status });
}

module.exports = { submitIssue, listIssues, updateIssue };
