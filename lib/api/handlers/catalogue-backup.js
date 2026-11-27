'use strict';

const { json } = require('../response.js');
const { ValidationError } = require('../../domain/errors.js');

const catalogueSections = { courses: 'cvr3_courses', students: 'students' };
const invalidKey = /[.#$/\[\]\u0000-\u001f\u007f]/;
const encoder = new TextEncoder();

// RTDB drops empty nodes. Reject a record that would silently delete the existing row.
function hasStoredValue(key, value, depth) {
  if (!key || invalidKey.test(key) || depth > 32 || encoder.encode(key).length > 768) {
    throw new ValidationError('The backup contains an invalid catalogue field or record key.');
  }
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new ValidationError('The backup contains a number outside the supported range.');
  }
  if (value === null || typeof value !== 'object') return value !== null;
  let populated = false;
  for (const [field, child] of Object.entries(value)) {
    if (hasStoredValue(field, child, depth + 1)) populated = true;
  }
  return populated;
}

async function handleCatalogueBackup(request, ctx) {
  await ctx.authService.verifyAdminRequest(request);
  if (request.method === 'GET') {
    const [courses, students] = await Promise.all([
      ctx.catalogueDb.get(catalogueSections.courses),
      ctx.catalogueDb.get(catalogueSections.students),
    ]);
    const backup = { exportDate: new Date().toISOString(), version: '1.0', courses: courses || {}, students: students || {} };
    return json({ ok: true, backup });
  }

  let backup;
  try {
    backup = await request.json();
  } catch {
    throw new ValidationError('The selected file is not valid JSON.');
  }
  if (!backup || (!Object.hasOwn(backup, 'courses') && !Object.hasOwn(backup, 'students'))) {
    throw new ValidationError('Choose a catalogue backup containing courses or students.');
  }
  const updates = {};
  const counts = { courses: 0, students: 0 };
  for (const [section, path] of Object.entries(catalogueSections)) {
    if (!Object.hasOwn(backup, section)) continue;
    const records = backup[section];
    if (!records || typeof records !== 'object') throw new ValidationError('Invalid ' + section + ' in backup.');
    for (const [key, record] of Object.entries(records)) {
      // Firebase can represent dense numeric keys as an array with null gaps.
      if (Array.isArray(records) && record === null) continue;
      if (!record || typeof record !== 'object' || Array.isArray(record) || !hasStoredValue(key, record, 2)) {
        throw new ValidationError('Invalid record in ' + section + '.');
      }
      updates[path + '/' + key] = record;
      counts[section]++;
    }
  }
  // Merge at the record boundary, as in v1 backups, in one atomic RTDB write.
  if (Object.keys(updates).length) await ctx.catalogueDb.patch('', updates);
  return json({ ok: true, counts });
}

module.exports = { handleCatalogueBackup };
