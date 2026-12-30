import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import Database from 'better-sqlite3';
import type { Mode } from './rules.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id   TEXT NOT NULL,
  source_id TEXT NOT NULL,
  mode      TEXT NOT NULL CHECK (mode IN ('all', 'mentions', 'mute')),
  PRIMARY KEY (user_id, source_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS subscriptions_source ON subscriptions (source_id);
CREATE TABLE IF NOT EXISTS notifications (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       TEXT NOT NULL,
  message_id    TEXT NOT NULL,
  source_id     TEXT NOT NULL,
  source_name   TEXT NOT NULL,
  parent_name   TEXT,
  author_name   TEXT NOT NULL,
  author_avatar TEXT NOT NULL,
  content       TEXT NOT NULL,
  images        TEXT NOT NULL DEFAULT '[]',
  url           TEXT NOT NULL,
  mentioned     INTEGER NOT NULL,
  read          INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  UNIQUE (user_id, message_id)
);
CREATE INDEX IF NOT EXISTS notifications_message ON notifications (message_id);
CREATE INDEX IF NOT EXISTS notifications_created ON notifications (created_at);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL REFERENCES sessions (token_hash) ON DELETE CASCADE,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_session ON push_subscriptions (token_hash);
CREATE TABLE IF NOT EXISTS vapid_keys (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  public_key  TEXT NOT NULL,
  private_key TEXT NOT NULL
);
`;

export interface Notification {
  id: number;
  sourceId: string;
  sourceName: string;
  parentName: string | null;
  authorName: string;
  authorAvatar: string;
  content: string;
  images: string[];
  url: string;
  mentioned: boolean;
  read: boolean;
  createdAt: number;
}

/** Where a browser can be reached, as given by its push service. */
export interface PushSubscription {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export type NewNotification = Omit<Notification, 'id' | 'read'> & {
  userId: string;
  messageId: string;
};

interface Row {
  id: number;
  user_id: string;
  source_id: string;
  source_name: string;
  parent_name: string | null;
  author_name: string;
  author_avatar: string;
  content: string;
  /** A JSON list. */
  images: string;
  url: string;
  mentioned: number;
  read: number;
  created_at: number;
}

const toNotification = (r: Row): Notification => ({
  id: r.id,
  sourceId: r.source_id,
  sourceName: r.source_name,
  parentName: r.parent_name,
  authorName: r.author_name,
  authorAvatar: r.author_avatar,
  content: r.content,
  images: JSON.parse(r.images),
  url: r.url,
  mentioned: r.mentioned === 1,
  read: r.read === 1,
  createdAt: r.created_at,
});

/** Browsers of one member that get alerts. Every message is sent to each of them. */
const MAX_PUSH_PER_USER = 10;

const marks = (list: readonly unknown[]) => list.map(() => '?').join(',');

export class Store {
  private readonly db: Database.Database;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Brings a database from an earlier version up to the schema above. */
  private migrate() {
    const columns = this.db.pragma('table_info(notifications)') as { name: string }[];
    if (columns.some((c) => c.name === 'images')) return;
    this.db.exec("ALTER TABLE notifications ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
  }

  close() {
    this.db.close();
  }

  // Sessions

  addSession(tokenHash: string, userId: string, expiresAt: number) {
    this.db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(tokenHash, userId, expiresAt);
  }

  sessionUser(tokenHash: string, now = Date.now()): string | null {
    const row = this.db
      .prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?')
      .get(tokenHash, now) as { user_id: string } | undefined;
    return row?.user_id ?? null;
  }

  deleteSession(tokenHash: string) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
  }

  // Push

  /** Created once and kept: browsers tie their subscription to the public key. */
  vapidKeys(generate: () => VapidKeys): VapidKeys {
    const read = () =>
      this.db
        .prepare('SELECT public_key AS publicKey, private_key AS privateKey FROM vapid_keys')
        .get() as VapidKeys | undefined;
    const existing = read();
    if (existing) return existing;
    const keys = generate();
    this.db.prepare('INSERT INTO vapid_keys VALUES (1, ?, ?)').run(keys.publicKey, keys.privateKey);
    return keys;
  }

  /**
   * Belongs to a session, so that it ends together with it. A session is one browser and
   * so has one subscription; past the limit, the member's oldest ones make way.
   */
  savePushSubscription(tokenHash: string, s: PushSubscription) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM push_subscriptions WHERE token_hash = ?').run(tokenHash);
      this.db
        .prepare('INSERT OR REPLACE INTO push_subscriptions VALUES (?, ?, ?, ?)')
        .run(s.endpoint, tokenHash, s.p256dh, s.auth);
      this.db
        .prepare(
          `DELETE FROM push_subscriptions WHERE endpoint IN (
             SELECT endpoint FROM push_subscriptions p JOIN sessions USING (token_hash)
             WHERE user_id = (SELECT user_id FROM sessions WHERE token_hash = ?)
             ORDER BY p.rowid DESC LIMIT -1 OFFSET ?)`,
        )
        .run(tokenHash, MAX_PUSH_PER_USER);
    })();
  }

  pushSubscriptions(userId: string, now = Date.now()): PushSubscription[] {
    return this.db
      .prepare(
        `SELECT endpoint, p256dh, auth FROM push_subscriptions JOIN sessions USING (token_hash)
         WHERE user_id = ? AND expires_at > ?`,
      )
      .all(userId, now) as PushSubscription[];
  }

  pushSubscriptionUser(endpoint: string, now = Date.now()): string | null {
    const row = this.db
      .prepare(
        `SELECT user_id FROM push_subscriptions JOIN sessions USING (token_hash)
         WHERE endpoint = ? AND expires_at > ?`,
      )
      .get(endpoint, now) as { user_id: string } | undefined;
    return row?.user_id ?? null;
  }

  deletePushSubscription(endpoint: string) {
    this.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
  }

  // Subscriptions

  setMode(userId: string, sourceId: string, mode: Mode) {
    this.db
      .prepare(
        `INSERT INTO subscriptions VALUES (?, ?, ?)
         ON CONFLICT (user_id, source_id) DO UPDATE SET mode = excluded.mode`,
      )
      .run(userId, sourceId, mode);
  }

  clearMode(userId: string, sourceId: string) {
    this.db
      .prepare('DELETE FROM subscriptions WHERE user_id = ? AND source_id = ?')
      .run(userId, sourceId);
  }

  modesOf(userId: string): Map<string, Mode> {
    const rows = this.db
      .prepare('SELECT source_id, mode FROM subscriptions WHERE user_id = ?')
      .all(userId) as { source_id: string; mode: Mode }[];
    return new Map(rows.map((r) => [r.source_id, r.mode]));
  }

  /** userId -> their settings on any of the given sources. */
  modesFor(sourceIds: readonly string[]): Map<string, Map<string, Mode>> {
    const rows = this.db
      .prepare(
        `SELECT user_id, source_id, mode FROM subscriptions WHERE source_id IN (${marks(sourceIds)})`,
      )
      .all(...sourceIds) as { user_id: string; source_id: string; mode: Mode }[];
    const byUser = new Map<string, Map<string, Mode>>();
    for (const r of rows) {
      let modes = byUser.get(r.user_id);
      if (!modes) byUser.set(r.user_id, (modes = new Map()));
      modes.set(r.source_id, r.mode);
    }
    return byUser;
  }

  deleteSource(sourceId: string) {
    this.db.prepare('DELETE FROM subscriptions WHERE source_id = ?').run(sourceId);
  }

  // Notifications

  /** Returns null when this message was already recorded for the user. */
  addNotification(n: NewNotification): Notification | null {
    const row = this.db
      .prepare(
        `INSERT INTO notifications
           (user_id, message_id, source_id, source_name, parent_name,
            author_name, author_avatar, content, images, url, mentioned, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id, message_id) DO NOTHING
         RETURNING *`,
      )
      .get(
        n.userId,
        n.messageId,
        n.sourceId,
        n.sourceName,
        n.parentName,
        n.authorName,
        n.authorAvatar,
        n.content,
        JSON.stringify(n.images),
        n.url,
        n.mentioned ? 1 : 0,
        n.createdAt,
      ) as Row | undefined;
    return row ? toNotification(row) : null;
  }

  listNotifications(userId: string, limit: number, beforeId?: number): Notification[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM notifications WHERE user_id = ? AND id < ? ORDER BY id DESC LIMIT ?',
      )
      .all(userId, beforeId ?? Number.MAX_SAFE_INTEGER, limit) as Row[];
    return rows.map(toNotification);
  }

  setImages(id: number, images: readonly string[]) {
    this.db
      .prepare('UPDATE notifications SET images = ? WHERE id = ?')
      .run(JSON.stringify(images), id);
  }

  unreadCount(userId: string): number {
    const row = this.db
      .prepare('SELECT count(*) AS n FROM notifications WHERE user_id = ? AND read = 0')
      .get(userId) as { n: number };
    return row.n;
  }

  /** Marks one notification, or everything up to and including `upToId`. */
  markRead(userId: string, target: { id: number } | { upToId: number }) {
    const [op, id] = 'id' in target ? ['=', target.id] : ['<=', target.upToId];
    this.db
      .prepare(`UPDATE notifications SET read = 1 WHERE user_id = ? AND id ${op} ?`)
      .run(userId, id);
  }

  deleteNotification(userId: string, id: number) {
    this.db.prepare('DELETE FROM notifications WHERE user_id = ? AND id = ?').run(userId, id);
  }

  /** Removes notifications for messages deleted on Discord. */
  deleteByMessages(messageIds: readonly string[]): { userId: string; id: number }[] {
    const rows = this.db
      .prepare(
        `DELETE FROM notifications WHERE message_id IN (${marks(messageIds)}) RETURNING user_id, id`,
      )
      .all(...messageIds) as { user_id: string; id: number }[];
    return rows.map((r) => ({ userId: r.user_id, id: r.id }));
  }

  prune(retentionDays: number, now = Date.now()) {
    this.db
      .prepare('DELETE FROM notifications WHERE created_at < ?')
      .run(now - retentionDays * 86_400_000);
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  }
}
