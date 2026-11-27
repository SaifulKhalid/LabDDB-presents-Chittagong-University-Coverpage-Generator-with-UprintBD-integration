'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createContext } = require('../lib/api/context');
const { routeRequest } = require('../lib/api/router');

function setup(t) {
  const catalogue = {
    cvr3_courses: { EEE417: { courseTitle: 'Circuits', experiments: [{ title: 'Ohm’s law' }] } },
    students: { '24702008': { fullName: 'Test Student' } },
  };
  const dbCalls = [];
  const account = { client_email: 'test@example.org', private_key: 'fixture' };
  const ctx = createContext({
    ADMIN_EMAIL: 'owner@example.org', FIREBASE_API_KEY: 'fixture',
    LABDDB_DATABASE_URL: 'https://wallet.example.org', LABDDB_SERVICE_ACCOUNT: account,
    LDDB_DEMO_DATABASE_URL: 'https://catalogue.example.org', LDDB_DEMO_SERVICE_ACCOUNT: account,
  });
  t.mock.method(ctx.coverServiceAccount, 'accessToken', async () => 'catalogue-test');
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const { hostname, pathname } = new URL(url);
    if (hostname === 'identitytoolkit.googleapis.com') {
      const uid = JSON.parse(opts.body).idToken.split('.')[0];
      return Response.json({ users: [{ localId: uid, email: uid + '@example.org', emailVerified: true }] });
    }
    assert.equal(hostname, 'catalogue.example.org');
    assert.equal(opts.headers.Authorization, 'Bearer catalogue-test');
    dbCalls.push(opts.method);
    if (opts.method === 'GET') return Response.json(catalogue[pathname.slice(1, -5)] ?? null);
    assert.equal(opts.method, 'PATCH');
    assert.equal(pathname, '/.json');
    for (const [key, value] of Object.entries(JSON.parse(opts.body))) {
      const [section, id] = key.split('/');
      catalogue[section][id] = value;
    }
    return Response.json(null);
  });
  function call(method, body, uid = 'owner') {
    const headers = uid ? { authorization: 'Bearer ' + uid + '.e30.fixture' } : {};
    return routeRequest(new Request('https://app.example.org/api/admin/catalogue-backup', {
      method, headers, body: typeof body === 'string' ? body : JSON.stringify(body),
    }), ctx);
  }
  return { call, catalogue, dbCalls };
}

test('guests and students cannot read or import a catalogue backup', async (t) => {
  const { call, dbCalls } = setup(t);
  for (const [uid, expected] of [[null, 401], ['student', 403]]) {
    assert.equal((await call('GET', undefined, uid)).status, expected);
    assert.equal((await call('POST', { students: {} }, uid)).status, expected);
  }
  assert.deepEqual(dbCalls, []);
});

test('owner can round-trip a v1 backup and merge partial backups atomically', async (t) => {
  const { call, catalogue, dbCalls } = setup(t);
  const { backup } = await (await call('GET')).json();
  assert.equal(backup.version, '1.0');
  assert.ok(Number.isFinite(Date.parse(backup.exportDate)));
  assert.deepEqual(backup.courses, catalogue.cvr3_courses);
  assert.deepEqual(backup.students, catalogue.students);
  catalogue.cvr3_courses.EEE417 = { obsolete: true };
  catalogue.students['24702099'] = { fullName: 'Added later' };
  assert.deepEqual(await (await call('POST', backup)).json(), { ok: true, counts: { courses: 1, students: 1 } });
  assert.deepEqual(catalogue.cvr3_courses.EEE417, backup.courses.EEE417);
  assert.equal(catalogue.students['24702099'].fullName, 'Added later');
  const partial = { students: [null, { fullName: 'New student' }] };
  assert.deepEqual(await (await call('POST', partial)).json(), { ok: true, counts: { courses: 0, students: 1 } });
  assert.equal(catalogue.students[1].fullName, 'New student');
  assert.deepEqual(catalogue.cvr3_courses, backup.courses);
  assert.deepEqual(dbCalls, ['GET', 'GET', 'PATCH', 'PATCH']);
});

test('invalid files cannot partially write valid records, and empty backups are a no-op', async (t) => {
  const { call, dbCalls } = setup(t);
  for (const body of ['broken JSON', {}, { students: 'invalid' }, { courses: { 'bad/path': { code: 'x' } } },
    { courses: { EEE417: { title: 'Good course' } }, students: { '12': null } },
    { students: { '12': { fullName: null } } }, { courses: { EEE417: { experiments: [{ 'bad.field': 0 }] } } }]) {
    assert.equal((await call('POST', body)).status, 400);
  }
  assert.deepEqual(await (await call('POST', { courses: {}, students: {} })).json(),
    { ok: true, counts: { courses: 0, students: 0 } });
  assert.deepEqual(dbCalls, []);
});
