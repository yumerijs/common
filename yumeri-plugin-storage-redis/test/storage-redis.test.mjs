import test from 'node:test';
import assert from 'node:assert/strict';
import { Core, SessionStorageProcessor, fallback } from '@yumerijs/core';
import { RedisStorage, apply, buildRedisOptions, config } from '../dist/index.js';

class MockRedisClient {
  constructor({ supportUnlink = true, supportPexpire = true } = {}) {
    this.store = new Map();
    this.calls = [];
    this.quitCalled = false;
    this.disconnectCalled = false;
    if (!supportUnlink) {
      this.unlink = undefined;
    }
    if (!supportPexpire) {
      this.pexpire = undefined;
    }
  }

  async get(key) {
    this.calls.push(['get', key]);
    return this.store.has(key) ? this.store.get(key) : null;
  }

  async set(key, value, ...args) {
    this.calls.push(['set', key, value, ...args]);
    this.store.set(key, value);
    return 'OK';
  }

  async del(...keys) {
    this.calls.push(['del', ...keys]);
    let count = 0;
    for (const key of keys) {
      if (this.store.delete(key)) {
        count++;
      }
    }
    return count;
  }

  async unlink(...keys) {
    this.calls.push(['unlink', ...keys]);
    let count = 0;
    for (const key of keys) {
      if (this.store.delete(key)) {
        count++;
      }
    }
    return count;
  }

  async pexpire(key, ms) {
    this.calls.push(['pexpire', key, ms]);
    return this.store.has(key) ? 1 : 0;
  }

  async scan(cursor, ...args) {
    this.calls.push(['scan', cursor, ...args]);
    const matchIndex = args.indexOf('MATCH');
    const pattern = matchIndex !== -1 ? args[matchIndex + 1] : '*';
    const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
    const allKeys = Array.from(this.store.keys()).filter((k) =>
      pattern.endsWith('*') ? k.startsWith(prefix) : k === pattern
    );

    const idx = Number(cursor) || 0;
    const pageSize = 2;
    const slice = allKeys.slice(idx, idx + pageSize);
    const nextCursor = idx + pageSize < allKeys.length ? String(idx + pageSize) : '0';
    return [nextCursor, slice];
  }

  async quit() {
    this.quitCalled = true;
    return 'OK';
  }

  disconnect() {
    this.disconnectCalled = true;
  }
}

test('RedisStorage supports basic get/set/delete/clear with UNLINK and DEL fallback', async () => {
  const client = new MockRedisClient({ supportUnlink: true });
  client.store.set('other:keep', JSON.stringify({ data: 'untouched' }));

  const storage = new RedisStorage(client, { keyPrefix: 'yumeri:test:', scanCount: 50, useUnlink: true });

  assert.equal(await storage.get('missing'), undefined);

  await storage.set('abc', { hello: 'world', count: 1 });
  assert.deepEqual(await storage.get('abc'), { hello: 'world', count: 1 });
  assert.ok(client.store.has('yumeri:test:abc'));

  await storage.set('def', { hello: 'yumeri' });
  await storage.set('ghi', { hello: 'redis' });

  await storage.delete('abc');
  assert.equal(await storage.get('abc'), undefined);
  assert.ok(client.calls.some((c) => c[0] === 'unlink' && c[1] === 'yumeri:test:abc'));

  await storage.clear();
  assert.equal(await storage.get('def'), undefined);
  assert.equal(await storage.get('ghi'), undefined);
  assert.equal(client.store.has('other:keep'), true);
  const scanCall = client.calls.find((c) => c[0] === 'scan');
  assert.deepEqual(scanCall.slice(2), ['MATCH', 'yumeri:test:*', 'COUNT', 50]);

  const fallbackClient = new MockRedisClient({ supportUnlink: false });
  const fallbackStorage = new RedisStorage(fallbackClient, { keyPrefix: 'fb:', useUnlink: true });
  await fallbackStorage.set('k1', { ok: true });
  await fallbackStorage.delete('k1');
  assert.ok(fallbackClient.calls.some((c) => c[0] === 'del' && c[1] === 'fb:k1'));
});

test('RedisStorage handles TTL, slidingExpiration, and snapshot expiresAt with PX', async () => {
  const client = new MockRedisClient();
  const storageWithTtl = new RedisStorage(client, {
    keyPrefix: 'ttl:',
    ttl: 5000,
    slidingExpiration: true,
  });

  await storageWithTtl.set('plain', { ok: true });
  const plainCall = client.calls.find((c) => c[0] === 'set' && c[1] === 'ttl:plain');
  assert.deepEqual(plainCall.slice(3), ['PX', 5000]);

  const val = await storageWithTtl.get('plain');
  assert.deepEqual(val, { ok: true });
  assert.ok(client.calls.some((c) => c[0] === 'pexpire' && c[1] === 'ttl:plain' && c[2] === 5000));

  const future = Date.now() + 20000;
  await storageWithTtl.set('snapshot', { sessionid: 's1', data: {}, createdAt: 1, updatedAt: 1, expiresAt: future });
  const snapCall = client.calls.find((c) => c[0] === 'set' && c[1] === 'ttl:snapshot');
  assert.equal(snapCall[3], 'PX');
  assert.ok(snapCall[4] > 0 && snapCall[4] <= 20000);

  await storageWithTtl.set('expired', { sessionid: 's2', data: {}, createdAt: 1, updatedAt: 1, expiresAt: Date.now() - 100 });
  assert.equal(client.store.has('ttl:expired'), false);
  const lastCall = client.calls[client.calls.length - 1];
  assert.deepEqual(lastCall, ['unlink', 'ttl:expired']);
});

test('RedisStorage supports gzip compression above compressionThreshold', async () => {
  const client = new MockRedisClient();
  const storage = new RedisStorage(client, {
    keyPrefix: 'cmp:',
    compression: 'gzip',
    compressionThreshold: 50,
  });

  await storage.set('small', { a: 1 });
  const smallRaw = client.store.get('cmp:small');
  assert.equal(smallRaw.startsWith('__yumeri_gz__:'), false);
  assert.deepEqual(await storage.get('small'), { a: 1 });

  const largePayload = { text: 'yumeri-redis-compression-'.repeat(20) };
  await storage.set('large', largePayload);
  const largeRaw = client.store.get('cmp:large');
  assert.equal(largeRaw.startsWith('__yumeri_gz__:'), true);
  assert.deepEqual(await storage.get('large'), largePayload);
});

test('RedisStorage handles invalid JSON gracefully', async () => {
  const client = new MockRedisClient();
  client.store.set('yumeri:storage:broken', '{not-json');
  const storage = new RedisStorage(client);
  assert.equal(await storage.get('broken'), undefined);
});

test('RedisStorage integrates with core SessionStorageProcessor', async () => {
  const client = new MockRedisClient();
  const storage = new RedisStorage(client, { keyPrefix: 'app:' });
  const core = new Core(undefined, { skipcheckUpdates: true }, false, false);
  core.setStorage(storage);

  const processor = core.getStorage();
  assert.ok(processor instanceof SessionStorageProcessor);

  await processor.save('sid-1', { user: 'alice', role: 'admin' });
  const loaded = await processor.load('sid-1');
  assert.deepEqual(loaded, { user: 'alice', role: 'admin' });

  await processor.delete('sid-1');
  assert.deepEqual(await processor.load('sid-1'), {});

  await processor.save('sid-2', { n: 1 });
  await processor.save('sid-3', { n: 2 });
  await processor.clear();
  assert.deepEqual(await processor.load('sid-2'), {});
  assert.deepEqual(await processor.load('sid-3'), {});
});

test('buildRedisOptions maps standalone, TLS, Sentinel, and retry strategy', () => {
  const defaults = fallback(config, {});
  const standalone = buildRedisOptions(defaults);
  assert.equal(standalone.host, '127.0.0.1');
  assert.equal(standalone.port, 6379);
  assert.equal(standalone.db, 0);
  assert.equal(standalone.connectionName, 'yumeri-storage');
  assert.equal(standalone.maxRetriesPerRequest, 3);
  assert.equal(standalone.commandTimeout, undefined);
  assert.equal(standalone.tls, undefined);
  assert.equal(standalone.retryStrategy(1), 100);
  assert.equal(standalone.retryStrategy(50), 3000);

  const advanced = fallback(config, {
    family: 4,
    commandTimeout: 2500,
    maxRetriesPerRequest: -1,
    retryDelayBase: 200,
    retryDelayMax: 1000,
    maxReconnectAttempts: 3,
    tls: {
      enabled: true,
      rejectUnauthorized: false,
      servername: 'redis.example.com',
      ca: '-----BEGIN CERTIFICATE-----\nFAKE\n-----END CERTIFICATE-----',
    },
    sentinel: {
      enabled: true,
      masterName: 'prod-master',
      sentinels: [{ host: '10.0.0.1', port: 26379 }, { host: '10.0.0.2', port: 26379 }],
      sentinelUsername: 'suser',
      sentinelPassword: 'spass',
    },
  });

  const sentinelOpts = buildRedisOptions(advanced);
  assert.equal(sentinelOpts.family, 4);
  assert.equal(sentinelOpts.commandTimeout, 2500);
  assert.equal(sentinelOpts.maxRetriesPerRequest, null);
  assert.equal(sentinelOpts.name, 'prod-master');
  assert.deepEqual(sentinelOpts.sentinels, [
    { host: '10.0.0.1', port: 26379 },
    { host: '10.0.0.2', port: 26379 },
  ]);
  assert.equal(sentinelOpts.sentinelUsername, 'suser');
  assert.equal(sentinelOpts.sentinelPassword, 'spass');
  assert.equal(sentinelOpts.host, undefined);
  assert.equal(sentinelOpts.tls.rejectUnauthorized, false);
  assert.equal(sentinelOpts.tls.servername, 'redis.example.com');
  assert.ok(String(sentinelOpts.tls.ca).includes('BEGIN CERTIFICATE'));
  assert.equal(sentinelOpts.retryStrategy(2), 400);
  assert.equal(sentinelOpts.retryStrategy(4), null);
});

test('Plugin exports config schema and apply function', () => {
  assert.equal(typeof apply, 'function');
  assert.equal(config.type, 'object');
  assert.ok(config.properties.tls);
  assert.ok(config.properties.sentinel);
  assert.ok(config.properties.compression);
  assert.ok(config.properties.slidingExpiration);
  assert.ok(config.properties.useUnlink);
  assert.ok(config.properties.maxReconnectAttempts);
});
