'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { routeRequest } = require('../lib/api/router');
const { UprintBDAdapter } = require('../lib/infrastructure/uprint/adapter');
const { PrintService } = require('../lib/services/print-service');
const { AuthError } = require('../lib/domain/errors');

function fixture() {
  const tree = {};
  function put(path, value) {
    const keys = path.split('/').filter(Boolean);
    let parent = tree;
    for (const key of keys.slice(0, -1)) parent = parent[key] ||= {};
    parent[keys.at(-1)] = structuredClone(value);
  }
  const rtdb = {
    get(path) { return structuredClone(path.split('/').reduce((node, key) => node?.[key], tree) ?? null); },
    patch(path, fields) {
      for (const [key, value] of Object.entries(fields)) put([path, key].filter(Boolean).join('/'), value);
    },
    async remove(path) { put(path, null); },
    transaction(path, change) { put(path, change(this.get(path))); },
    push(path, value) { const id = '-0123456789abcdefghi'; put(path + '/' + id, value); return id; },
  };
  const device = { cost: 2, status: 'Device Online', commands: [], response: 'success' };
  const adapter = new UprintBDAdapter({ email: 'student@example.org' });
  const dashboard = '<input id="user_id" value="41"><select id="modal_outlet_selection"><option value="CU">Campus</option></select>';
  adapter.fetchAuthed = async url => {
    if (url.includes('/fetch_outlet_data/')) {
      return Response.json({ options: [{ kiosk_id: 'P1', kiosk_name: 'Library', status: device.status }] });
    }
    return new Response(dashboard);
  };
  adapter.getAccountBalance = async () => 2;
  adapter.retrieveOtp = () => { throw new Error('Direct print should not ask for an OTP'); };
  adapter.deletePrintRequest = async () => true;
  adapter.fetchWithJar = async (url, opts) => {
    if (url.endsWith('/uploader/')) return new Response(null, { status: 302, headers: { location: '/uprint/set_options/123/' } });
    if (url.endsWith('/accept_print_info/123/')) return Response.json({ status: 'OK', record_id: 517 });
    if (url.endsWith('/printer_selected/')) return Response.json({ status: 'ready_to_print', cost: device.cost });
    assert.ok(url.endsWith('/direct_print_request/'));
    device.commands.push(Object.fromEntries(opts.body));
    if (device.response === 'timeout') throw new Error('Connection lost');
    return Response.json({ status: device.response });
  };
  const run = (uid, fn) => fn(adapter, 'connection-1');
  const pool = { run, runSerialized: run };
  const ctx = {
    env: {}, rtdb, uprintSessionPool: pool,
    ensureUser: async identity => identity,
    authService: {
      verifyRequest(request) {
        const uid = request.headers.get('authorization');
        if (!uid) throw new AuthError('Sign in');
        return { uid, email: uid + '@example.org' };
      },
      verifyAdminRequest(request) {
        if (request.headers.get('authorization') !== 'owner') throw new AuthError('Owner only', 403);
      },
    },
    printService: new PrintService({ rtdb, sessionPool: pool,
      accountService: { get: async () => ({ connected: true, email: adapter.email }), recordBalance: async () => {} } }),
  };
  async function call(path, body, uid = 'student') {
    const response = await routeRequest(new Request('https://example.org/api/' + path, {
      method: body ? 'POST' : 'GET', headers: uid ? { authorization: uid } : {},
      body: body ? JSON.stringify(body) : undefined,
    }), ctx);
    return { status: response.status, ...await response.json() };
  }
  async function prepare() {
    const review = await call('print/direct/prepare', { outletId: 'CU', printerId: 'P1', clientJobId: 'gesture1',
      filename: 'cover.pdf', pdfBase64: Buffer.from('%PDF-1.4\n/Type /Page\n%%EOF').toString('base64') });
    assert.equal(review.status, 200, review.error);
    return { jobId: review.jobId, outletId: 'CU', printerId: 'P1', confirmed: true, savePrinter: true, cost: review.cost };
  }
  return { call, prepare, device };
}

test('direct review, explicit confirmation, ownership, duplicate clicks and saved printer', async () => {
  const { call, prepare, device } = fixture();
  const body = await prepare();
  assert.equal(body.cost, 2);
  assert.equal((await call('print/direct/confirm', { ...body, confirmed: false })).status, 400);
  assert.equal((await call('print/direct/confirm', body, 'other')).status, 404);
  assert.equal((await call('print/direct/confirm', { ...body, printerId: 'other' })).status, 409);
  assert.equal(device.commands.length, 0);
  const responses = await Promise.all([call('print/direct/confirm', body), call('print/direct/confirm', body)]);
  assert.ok(responses.some(r => r.ok));
  assert.equal((await call('print/direct/confirm', body)).ok, true);
  assert.equal(device.commands.length, 1);
  const command = device.commands[0];
  assert.deepEqual([command.file_id, command.printer_id, command.user_id, command.total_cost, command.set_as_default, command.print_source],
    ['517', 'P1', '41', '2', 'true', 'direct']);
  assert.deepEqual((await call('print/printers')).saved, { outletId: 'CU', printerId: 'P1' });
});

test('offline kiosk, changed price and cancelled review cannot dispatch', async () => {
  const { call, prepare, device } = fixture();
  const body = await prepare();
  device.status = 'Printer Disconnected';
  assert.equal((await call('print/printers')).printers[0].online, false);
  assert.equal((await call('print/direct/confirm', body)).status, 409);
  device.status = 'Device Online';
  device.cost++;
  assert.equal((await call('print/direct/confirm', body)).status, 409);
  assert.equal((await call('cancel', body)).ok, true);
  device.cost--;
  assert.equal((await call('print/direct/confirm', body)).status, 409);
  assert.equal(device.commands.length, 0);
});

test('lost provider response cannot issue a second physical print command', async () => {
  const { call, prepare, device } = fixture();
  const body = await prepare();
  device.response = 'timeout';
  assert.equal((await call('print/direct/confirm', body)).code, 'DIRECT_DELIVERY_UNKNOWN');
  assert.equal((await call('print/direct/confirm', body)).status, 409);
  assert.equal((await call('cancel', body)).status, 409);
  assert.equal(device.commands.length, 1);
});

test('guest reports can be read, resolved and reopened by the owner', async () => {
  const { call } = fixture();
  assert.equal((await call('issues', { description: '  ' }, null)).status, 400);
  const { id } = await call('issues', { description: 'Missing title', page: 'experiment-cover.html' }, null);
  assert.equal((await call('admin/issues')).status, 403);
  assert.equal((await call('admin/issues', { id, status: 'resolved' })).status, 403);
  for (const status of ['resolved', 'open']) {
    assert.equal((await call('admin/issues', { id, status }, 'owner')).ok, true);
    const { issues } = await call('admin/issues', null, 'owner');
    assert.equal(issues[0].description, 'Missing title');
    assert.equal(issues[0].status, status);
  }
});
