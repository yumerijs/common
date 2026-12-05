import fs from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { Context, Logger, MemoryStorage, Schema, SessionStorageSnapshot, Storage } from 'yumeri';
import { Redis, type RedisOptions } from 'ioredis';

const logger = new Logger('storage-redis');
const GZIP_PREFIX = '__yumeri_gz__:';

export interface StorageRedisTlsConfig {
  enabled: boolean;
  rejectUnauthorized: boolean;
  servername: string;
  ca: string;
  cert: string;
  key: string;
}

export interface StorageRedisSentinelNode {
  host: string;
  port: number;
}

export interface StorageRedisSentinelConfig {
  enabled: boolean;
  masterName: string;
  sentinels: StorageRedisSentinelNode[];
  sentinelUsername: string;
  sentinelPassword: string;
}

export type RedisIpFamily = 0 | 4 | 6;
export type RedisCompression = 'none' | 'gzip';

export interface StorageRedisConfig {
  url: string;
  host: string;
  port: number;
  family: RedisIpFamily;
  username: string;
  password: string;
  db: number;
  connectionName: string;
  tls: StorageRedisTlsConfig;
  sentinel: StorageRedisSentinelConfig;
  keyPrefix: string;
  ttl: number;
  slidingExpiration: boolean;
  scanCount: number;
  useUnlink: boolean;
  compression: RedisCompression;
  compressionThreshold: number;
  connectTimeout: number;
  commandTimeout: number;
  keepAlive: number;
  noDelay: boolean;
  maxRetriesPerRequest: number;
  retryDelayBase: number;
  retryDelayMax: number;
  maxReconnectAttempts: number;
  enableOfflineQueue: boolean;
  enableReadyCheck: boolean;
  autoResubscribe: boolean;
  autoResendUnfulfilledCommands: boolean;
}

const tlsConfigSchema: Schema<StorageRedisTlsConfig> = Schema.object({
  enabled: Schema.boolean('是否启用 TLS 加密连接').key('storage-redis.config.tls.enabled').default(false),
  rejectUnauthorized: Schema.boolean('是否校验服务端 TLS 证书').key('storage-redis.config.tls.rejectUnauthorized').default(true),
  servername: Schema.string('TLS SNI 服务器名称').key('storage-redis.config.tls.servername').default(''),
  ca: Schema.string('CA 证书内容或文件路径').key('storage-redis.config.tls.ca').default(''),
  cert: Schema.string('客户端证书内容或文件路径').key('storage-redis.config.tls.cert').default(''),
  key: Schema.string('客户端私钥内容或文件路径').key('storage-redis.config.tls.key').default(''),
});

const sentinelNodeSchema: Schema<StorageRedisSentinelNode> = Schema.object({
  host: Schema.string('Sentinel 节点主机').key('storage-redis.config.sentinel.node.host').default('127.0.0.1'),
  port: Schema.number('Sentinel 节点端口').key('storage-redis.config.sentinel.node.port').default(26379),
});

const sentinelConfigSchema: Schema<StorageRedisSentinelConfig> = Schema.object({
  enabled: Schema.boolean('是否启用 Redis Sentinel 高可用模式').key('storage-redis.config.sentinel.enabled').default(false),
  masterName: Schema.string('Sentinel 主节点名称').key('storage-redis.config.sentinel.masterName').default('mymaster'),
  sentinels: Schema.array(sentinelNodeSchema, 'Sentinel 节点列表').key('storage-redis.config.sentinel.sentinels').default([]),
  sentinelUsername: Schema.string('Sentinel 用户名').key('storage-redis.config.sentinel.sentinelUsername').default(''),
  sentinelPassword: Schema.string('Sentinel 密码').key('storage-redis.config.sentinel.sentinelPassword').default(''),
});

export const config: Schema<StorageRedisConfig> = Schema.object({
  url: Schema.string('Redis 连接 URL（优先于 host/port 等单独配置）').key('storage-redis.config.url').default(''),
  host: Schema.string('Redis 主机地址').key('storage-redis.config.host').default('127.0.0.1'),
  port: Schema.number('Redis 端口').key('storage-redis.config.port').default(6379),
  family: Schema.enum<RedisIpFamily>([0, 4, 6], 'IP 协议族（0 自动，4 IPv4，6 IPv6）').key('storage-redis.config.family').default(0),
  username: Schema.string('Redis 用户名').key('storage-redis.config.username').default(''),
  password: Schema.string('Redis 密码').key('storage-redis.config.password').default(''),
  db: Schema.number('Redis 数据库索引').key('storage-redis.config.db').default(0),
  connectionName: Schema.string('Redis 客户端连接名称（CLIENT SETNAME）').key('storage-redis.config.connectionName').default('yumeri-storage'),
  tls: tlsConfigSchema.key('storage-redis.config.tls').default({
    enabled: false,
    rejectUnauthorized: true,
    servername: '',
    ca: '',
    cert: '',
    key: '',
  }),
  sentinel: sentinelConfigSchema.key('storage-redis.config.sentinel').default({
    enabled: false,
    masterName: 'mymaster',
    sentinels: [],
    sentinelUsername: '',
    sentinelPassword: '',
  }),
  keyPrefix: Schema.string('Redis 键前缀').key('storage-redis.config.keyPrefix').default('yumeri:storage:'),
  ttl: Schema.number('默认过期时间（毫秒，0 表示不过期）').key('storage-redis.config.ttl').default(0),
  slidingExpiration: Schema.boolean('读取时是否按默认 TTL 自动续期').key('storage-redis.config.slidingExpiration').default(false),
  scanCount: Schema.number('clear() 扫描每批键数量（SCAN COUNT）').key('storage-redis.config.scanCount').default(100),
  useUnlink: Schema.boolean('删除键时优先使用非阻塞 UNLINK').key('storage-redis.config.useUnlink').default(true),
  compression: Schema.enum<RedisCompression>(['none', 'gzip'], '存储值压缩方式').key('storage-redis.config.compression').default('none'),
  compressionThreshold: Schema.number('触发压缩的最小字节阈值').key('storage-redis.config.compressionThreshold').default(1024),
  connectTimeout: Schema.number('连接超时时间（毫秒）').key('storage-redis.config.connectTimeout').default(10000),
  commandTimeout: Schema.number('单条命令超时时间（毫秒，0 表示不限制）').key('storage-redis.config.commandTimeout').default(0),
  keepAlive: Schema.number('TCP Keep-Alive 间隔（毫秒，0 表示禁用）').key('storage-redis.config.keepAlive').default(30000),
  noDelay: Schema.boolean('是否启用 TCP_NODELAY').key('storage-redis.config.noDelay').default(true),
  maxRetriesPerRequest: Schema.number('单次请求最大重试次数（-1 表示不限制）').key('storage-redis.config.maxRetriesPerRequest').default(3),
  retryDelayBase: Schema.number('重连退避基础延迟（毫秒）').key('storage-redis.config.retryDelayBase').default(100),
  retryDelayMax: Schema.number('重连退避最大延迟（毫秒）').key('storage-redis.config.retryDelayMax').default(3000),
  maxReconnectAttempts: Schema.number('最大重连尝试次数（0 表示不限制）').key('storage-redis.config.maxReconnectAttempts').default(0),
  enableOfflineQueue: Schema.boolean('断线期间是否缓存待发送命令').key('storage-redis.config.enableOfflineQueue').default(true),
  enableReadyCheck: Schema.boolean('连接后是否执行 INFO 就绪检查').key('storage-redis.config.enableReadyCheck').default(true),
  autoResubscribe: Schema.boolean('重连后是否自动重新订阅').key('storage-redis.config.autoResubscribe').default(true),
  autoResendUnfulfilledCommands: Schema.boolean('重连后是否重发未完成命令').key('storage-redis.config.autoResendUnfulfilledCommands').default(true),
});

/** 插件配置项说明的翻译表 */
const configI18n = {
  'storage-redis.config.url': { zh: 'Redis 连接 URL（优先于 host/port 等单独配置）', en: 'Redis connection URL (takes precedence over host/port options)' },
  'storage-redis.config.host': { zh: 'Redis 主机地址', en: 'Redis host' },
  'storage-redis.config.port': { zh: 'Redis 端口', en: 'Redis port' },
  'storage-redis.config.family': { zh: 'IP 协议族（0 自动，4 IPv4，6 IPv6）', en: 'IP family (0 auto, 4 IPv4, 6 IPv6)' },
  'storage-redis.config.username': { zh: 'Redis 用户名', en: 'Redis username' },
  'storage-redis.config.password': { zh: 'Redis 密码', en: 'Redis password' },
  'storage-redis.config.db': { zh: 'Redis 数据库索引', en: 'Redis database index' },
  'storage-redis.config.connectionName': { zh: 'Redis 客户端连接名称（CLIENT SETNAME）', en: 'Redis client connection name (CLIENT SETNAME)' },
  'storage-redis.config.tls': { zh: 'TLS 加密连接配置', en: 'TLS connection options' },
  'storage-redis.config.tls.enabled': { zh: '是否启用 TLS 加密连接', en: 'Enable TLS encrypted connection' },
  'storage-redis.config.tls.rejectUnauthorized': { zh: '是否校验服务端 TLS 证书', en: 'Verify server TLS certificate' },
  'storage-redis.config.tls.servername': { zh: 'TLS SNI 服务器名称', en: 'TLS SNI server name' },
  'storage-redis.config.tls.ca': { zh: 'CA 证书内容或文件路径', en: 'CA certificate PEM content or file path' },
  'storage-redis.config.tls.cert': { zh: '客户端证书内容或文件路径', en: 'Client certificate PEM content or file path' },
  'storage-redis.config.tls.key': { zh: '客户端私钥内容或文件路径', en: 'Client private key PEM content or file path' },
  'storage-redis.config.sentinel': { zh: 'Redis Sentinel 高可用配置', en: 'Redis Sentinel high-availability options' },
  'storage-redis.config.sentinel.enabled': { zh: '是否启用 Redis Sentinel 高可用模式', en: 'Enable Redis Sentinel mode' },
  'storage-redis.config.sentinel.masterName': { zh: 'Sentinel 主节点名称', en: 'Sentinel master group name' },
  'storage-redis.config.sentinel.sentinels': { zh: 'Sentinel 节点列表', en: 'Sentinel node list' },
  'storage-redis.config.sentinel.node.host': { zh: 'Sentinel 节点主机', en: 'Sentinel node host' },
  'storage-redis.config.sentinel.node.port': { zh: 'Sentinel 节点端口', en: 'Sentinel node port' },
  'storage-redis.config.sentinel.sentinelUsername': { zh: 'Sentinel 用户名', en: 'Sentinel username' },
  'storage-redis.config.sentinel.sentinelPassword': { zh: 'Sentinel 密码', en: 'Sentinel password' },
  'storage-redis.config.keyPrefix': { zh: 'Redis 键前缀', en: 'Redis key prefix' },
  'storage-redis.config.ttl': { zh: '默认过期时间（毫秒，0 表示不过期）', en: 'Default TTL in milliseconds (0 for no expiration)' },
  'storage-redis.config.slidingExpiration': { zh: '读取时是否按默认 TTL 自动续期', en: 'Refresh TTL on read when default TTL is set' },
  'storage-redis.config.scanCount': { zh: 'clear() 扫描每批键数量（SCAN COUNT）', en: 'Batch size per SCAN iteration in clear()' },
  'storage-redis.config.useUnlink': { zh: '删除键时优先使用非阻塞 UNLINK', en: 'Prefer non-blocking UNLINK over DEL when deleting keys' },
  'storage-redis.config.compression': { zh: '存储值压缩方式', en: 'Value compression mode' },
  'storage-redis.config.compressionThreshold': { zh: '触发压缩的最小字节阈值', en: 'Minimum payload size in bytes before compression' },
  'storage-redis.config.connectTimeout': { zh: '连接超时时间（毫秒）', en: 'Connection timeout in milliseconds' },
  'storage-redis.config.commandTimeout': { zh: '单条命令超时时间（毫秒，0 表示不限制）', en: 'Command timeout in milliseconds (0 for unlimited)' },
  'storage-redis.config.keepAlive': { zh: 'TCP Keep-Alive 间隔（毫秒，0 表示禁用）', en: 'TCP keep-alive delay in milliseconds (0 to disable)' },
  'storage-redis.config.noDelay': { zh: '是否启用 TCP_NODELAY', en: 'Enable TCP_NODELAY' },
  'storage-redis.config.maxRetriesPerRequest': { zh: '单次请求最大重试次数（-1 表示不限制）', en: 'Max retries per request (-1 for unlimited)' },
  'storage-redis.config.retryDelayBase': { zh: '重连退避基础延迟（毫秒）', en: 'Reconnect backoff base delay in milliseconds' },
  'storage-redis.config.retryDelayMax': { zh: '重连退避最大延迟（毫秒）', en: 'Reconnect backoff max delay in milliseconds' },
  'storage-redis.config.maxReconnectAttempts': { zh: '最大重连尝试次数（0 表示不限制）', en: 'Max reconnect attempts (0 for unlimited)' },
  'storage-redis.config.enableOfflineQueue': { zh: '断线期间是否缓存待发送命令', en: 'Queue commands while disconnected' },
  'storage-redis.config.enableReadyCheck': { zh: '连接后是否执行 INFO 就绪检查', en: 'Run INFO ready check after connecting' },
  'storage-redis.config.autoResubscribe': { zh: '重连后是否自动重新订阅', en: 'Automatically resubscribe on reconnect' },
  'storage-redis.config.autoResendUnfulfilledCommands': { zh: '重连后是否重发未完成命令', en: 'Resend unfulfilled commands on reconnect' },
};

function resolveTlsInput(value: string): string | Buffer {
  if (value.trimStart().startsWith('-----BEGIN')) {
    return value;
  }
  return fs.readFileSync(value);
}

export function buildRedisOptions(pluginConfig: StorageRedisConfig): RedisOptions {
  const retryDelayBase = Math.max(0, pluginConfig.retryDelayBase ?? 100);
  const retryDelayMax = Math.max(retryDelayBase, pluginConfig.retryDelayMax ?? 3000);
  const maxReconnectAttempts = pluginConfig.maxReconnectAttempts ?? 0;

  const options: RedisOptions = {
    lazyConnect: true,
    connectTimeout: pluginConfig.connectTimeout,
    keepAlive: pluginConfig.keepAlive,
    noDelay: pluginConfig.noDelay,
    family: pluginConfig.family,
    maxRetriesPerRequest: pluginConfig.maxRetriesPerRequest < 0 ? null : pluginConfig.maxRetriesPerRequest,
    enableOfflineQueue: pluginConfig.enableOfflineQueue,
    enableReadyCheck: pluginConfig.enableReadyCheck,
    autoResubscribe: pluginConfig.autoResubscribe,
    autoResendUnfulfilledCommands: pluginConfig.autoResendUnfulfilledCommands,
    retryStrategy(times: number) {
      if (maxReconnectAttempts > 0 && times > maxReconnectAttempts) {
        return null;
      }
      return Math.min(times * retryDelayBase, retryDelayMax);
    },
  };

  if (pluginConfig.commandTimeout > 0) {
    options.commandTimeout = pluginConfig.commandTimeout;
  }

  if (pluginConfig.connectionName) {
    options.connectionName = pluginConfig.connectionName;
  }

  if (pluginConfig.tls?.enabled) {
    const tlsOptions: NonNullable<RedisOptions['tls']> = {
      rejectUnauthorized: pluginConfig.tls.rejectUnauthorized,
    };
    if (pluginConfig.tls.servername) {
      tlsOptions.servername = pluginConfig.tls.servername;
    }
    if (pluginConfig.tls.ca) {
      tlsOptions.ca = resolveTlsInput(pluginConfig.tls.ca);
    }
    if (pluginConfig.tls.cert) {
      tlsOptions.cert = resolveTlsInput(pluginConfig.tls.cert);
    }
    if (pluginConfig.tls.key) {
      tlsOptions.key = resolveTlsInput(pluginConfig.tls.key);
    }
    options.tls = tlsOptions;
  }

  if (!pluginConfig.url) {
    options.db = pluginConfig.db;
    if (pluginConfig.username) options.username = pluginConfig.username;
    if (pluginConfig.password) options.password = pluginConfig.password;

    if (pluginConfig.sentinel?.enabled) {
      options.sentinels = pluginConfig.sentinel.sentinels.map((node) => ({
        host: node.host,
        port: node.port,
      }));
      options.name = pluginConfig.sentinel.masterName;
      if (pluginConfig.sentinel.sentinelUsername) {
        options.sentinelUsername = pluginConfig.sentinel.sentinelUsername;
      }
      if (pluginConfig.sentinel.sentinelPassword) {
        options.sentinelPassword = pluginConfig.sentinel.sentinelPassword;
      }
    } else {
      options.host = pluginConfig.host;
      options.port = pluginConfig.port;
    }
  }

  return options;
}

export interface RedisClientLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: any[]): Promise<any>;
  del(...keys: string[]): Promise<number>;
  unlink?(...keys: string[]): Promise<number>;
  pexpire?(key: string, milliseconds: number): Promise<number>;
  scan(cursor: string | number, ...args: any[]): Promise<[string, string[]]>;
  quit(): Promise<any>;
  disconnect(): void;
}

export interface RedisStorageOptions {
  keyPrefix?: string;
  ttl?: number;
  slidingExpiration?: boolean;
  scanCount?: number;
  useUnlink?: boolean;
  compression?: RedisCompression;
  compressionThreshold?: number;
}

export class RedisStorage<T = SessionStorageSnapshot> implements Storage<T> {
  private client: RedisClientLike;
  private keyPrefix: string;
  private ttl: number;
  private slidingExpiration: boolean;
  private scanCount: number;
  private useUnlink: boolean;
  private compression: RedisCompression;
  private compressionThreshold: number;

  constructor(client: RedisClientLike, options: RedisStorageOptions = {}) {
    this.client = client;
    this.keyPrefix = options.keyPrefix ?? 'yumeri:storage:';
    this.ttl = options.ttl ?? 0;
    this.slidingExpiration = options.slidingExpiration ?? false;
    this.scanCount = Math.max(1, Math.floor(options.scanCount ?? 100));
    this.useUnlink = options.useUnlink ?? true;
    this.compression = options.compression ?? 'none';
    this.compressionThreshold = Math.max(0, options.compressionThreshold ?? 1024);
  }

  private formatKey(key: string): string {
    return `${this.keyPrefix}${key}`;
  }

  private resolveTtlMs(value: T): number | null {
    if (value && typeof value === 'object' && typeof (value as any).expiresAt === 'number' && (value as any).expiresAt > 0) {
      return (value as any).expiresAt - Date.now();
    }
    return this.ttl > 0 ? this.ttl : null;
  }

  private serialize(value: T): string {
    const json = JSON.stringify(value);
    if (this.compression === 'gzip' && Buffer.byteLength(json, 'utf8') >= this.compressionThreshold) {
      const compressed = gzipSync(Buffer.from(json, 'utf8')).toString('base64');
      return `${GZIP_PREFIX}${compressed}`;
    }
    return json;
  }

  private deserialize(raw: string): T {
    if (raw.startsWith(GZIP_PREFIX)) {
      const base64 = raw.slice(GZIP_PREFIX.length);
      const decompressed = gunzipSync(Buffer.from(base64, 'base64')).toString('utf8');
      return JSON.parse(decompressed) as T;
    }
    return JSON.parse(raw) as T;
  }

  private async removeKeys(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    if (this.useUnlink && typeof this.client.unlink === 'function') {
      await this.client.unlink(...keys);
      return;
    }
    await this.client.del(...keys);
  }

  async get(key: string): Promise<T | undefined> {
    const fullKey = this.formatKey(key);
    const raw = await this.client.get(fullKey);
    if (raw === null || raw === undefined) {
      return undefined;
    }
    let parsed: T;
    try {
      parsed = this.deserialize(raw);
    } catch (error) {
      logger.warn(`Failed to parse stored value for key "${key}":`, error);
      return undefined;
    }

    if (this.slidingExpiration && this.ttl > 0 && typeof this.client.pexpire === 'function') {
      await this.client.pexpire(fullKey, this.ttl);
    }

    return parsed;
  }

  async set(key: string, value: T): Promise<void> {
    const fullKey = this.formatKey(key);
    const ttlMs = this.resolveTtlMs(value);
    if (ttlMs !== null && ttlMs <= 0) {
      await this.removeKeys([fullKey]);
      return;
    }

    const serialized = this.serialize(value);
    if (ttlMs !== null) {
      await this.client.set(fullKey, serialized, 'PX', ttlMs);
    } else {
      await this.client.set(fullKey, serialized);
    }
  }

  async delete(key: string): Promise<void> {
    await this.removeKeys([this.formatKey(key)]);
  }

  async clear(): Promise<void> {
    let cursor = '0';
    const pattern = `${this.keyPrefix}*`;
    do {
      const [nextCursor, keys] = await this.client.scan(cursor, 'MATCH', pattern, 'COUNT', this.scanCount);
      cursor = nextCursor;
      await this.removeKeys(keys);
    } while (cursor !== '0');
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } catch {
      this.client.disconnect();
    }
  }
}

export async function apply(ctx: Context, pluginConfig: StorageRedisConfig) {
  ctx.i18n(configI18n);

  const options = buildRedisOptions(pluginConfig);
  const client = pluginConfig.url
    ? new Redis(pluginConfig.url, options)
    : new Redis(options);

  client.on('error', (err) => {
    logger.error('Redis client error:', err);
  });

  await client.connect();

  const storage = new RedisStorage<SessionStorageSnapshot>(client, {
    keyPrefix: pluginConfig.keyPrefix,
    ttl: pluginConfig.ttl,
    slidingExpiration: pluginConfig.slidingExpiration,
    scanCount: pluginConfig.scanCount,
    useUnlink: pluginConfig.useUnlink,
    compression: pluginConfig.compression,
    compressionThreshold: pluginConfig.compressionThreshold,
  });

  ctx.setStorage(storage);

  if (pluginConfig.url) {
    try {
      const parsed = new URL(pluginConfig.url);
      logger.info(`Session storage redis connected: ${parsed.protocol}//${parsed.host}${parsed.pathname}`);
    } catch {
      logger.info('Session storage redis connected.');
    }
  } else if (pluginConfig.sentinel?.enabled) {
    logger.info(`Session storage redis sentinel connected: master="${pluginConfig.sentinel.masterName}" db=${pluginConfig.db}`);
  } else {
    logger.info(`Session storage redis connected: ${pluginConfig.host}:${pluginConfig.port}/${pluginConfig.db}`);
  }

  ctx.affect(async () => {
    if (ctx.getCore().getStorage().getStorage() === storage) {
      ctx.setStorage(new MemoryStorage<SessionStorageSnapshot>());
    }
    await storage.close();
  });
}
