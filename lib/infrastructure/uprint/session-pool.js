'use strict';

const { UprintBDAdapter } = require('./adapter.js');
const { ProviderError } = require('../../domain/errors.js');

// Serialize requests per LabDDB identity. Resolve the sealed connection when a
// task starts so a reconnect or disconnect on another Worker takes effect here.
class UprintSessionPool {
  constructor({ accountService, baseUrl } = {}) {
    this.accounts = accountService;
    this.baseUrl = baseUrl;
    this.pending = new Map();
  }

  async runSerialized(uid, task) {
    if (!uid) throw new ProviderError('Sign in to LabDDB first.', 401);
    const previous = this.pending.get(uid) || Promise.resolve();
    const next = previous.catch(() => {}).then(async () => {
      const creds = await this.accounts.loadCredentials(uid);
      if (!creds) {
        throw new ProviderError('Connect your UPrint account in Settings.', 409, {
          code: 'UPRINT_NOT_CONNECTED',
        });
      }
      const adapter = new UprintBDAdapter({
        email: creds.email,
        password: creds.password,
        session: creds.session,
        baseUrl: this.baseUrl,
        onSessionChange: (state) => this.accounts.saveSession(uid, state, creds.connectionId),
      });
      return task(adapter, creds.connectionId);
    });
    this.pending.set(uid, next);
    try {
      return await next;
    } finally {
      if (this.pending.get(uid) === next) this.pending.delete(uid);
    }
  }

  run(uid, task) {
    return this.runSerialized(uid, task);
  }
}

module.exports = { UprintSessionPool };
