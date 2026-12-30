import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { isExpired, previewUrl } from '../src/images.js';
import { Store } from '../src/store.js';
import { ALICE, CHANNEL, message, setup } from './fake.js';

const signed = (name: string, expires: number) =>
  `https://media.discordapp.net/attachments/1/2/${name}?ex=${Math.floor(expires / 1000).toString(16)}`;
const DAY = 86_400_000;

test('asks for a small version, without making small pictures larger', () => {
  expect(previewUrl('https://m.test/a?ex=1&', 500, 4000)).toBe(
    'https://m.test/a?ex=1&format=webp&width=100&height=800',
  );
  expect(previewUrl('https://m.test/a', 30, 20)).toContain('width=30&height=20');
});

test('only signed addresses expire', () => {
  expect(isExpired(signed('a.png', Date.now() - 1000))).toBe(true);
  expect(isExpired(signed('a.png', Date.now() + DAY))).toBe(false);
  expect(isExpired('https://images-ext-1.discordapp.net/external/x/a.png')).toBe(false);
});

test('expired pictures are renewed once when the list is read', async () => {
  const ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  const old = signed('old.png', Date.now() - DAY);
  const fresh = signed('fresh.png', Date.now() + DAY);
  await ctx.notifier.onMessage(message({ images: [old, fresh] }));

  for (let i = 0; i < 2; i++) {
    const { notifications } = (await alice.get('/api/notifications')).json();
    expect(notifications[0].images).toEqual([old.replace(/ex=\w+/, 'ex=ffffffff'), fresh]);
  }
  expect(ctx.gateway.renewed).toEqual([old]);
  await ctx.app.close();
});

test('the list still comes when Discord cannot renew', async () => {
  const ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  const image = signed('boom.png', Date.now() - DAY);
  await ctx.notifier.onMessage(message({ images: [image] }));
  const answer = await alice.get('/api/notifications');
  expect(answer.statusCode).toBe(200);
  expect(answer.json().notifications).toMatchObject([{ images: [image] }]);
  await ctx.app.close();
});

test('a database from before there were pictures keeps its notifications', () => {
  const folder = mkdtempSync(join(tmpdir(), 'w4gz-noti-'));
  const path = join(folder, 'old.db');
  new Store(path).close();
  const db = new Database(path);
  db.exec(`ALTER TABLE notifications DROP COLUMN images;
    INSERT INTO notifications VALUES (1, 'u', 'm', 's', 'chan', NULL, 'A', '', 'hi', 'x', 0, 0, 5)`);
  db.close();

  const store = new Store(path);
  expect(store.listNotifications('u', 10)).toMatchObject([{ content: 'hi', images: [] }]);
  store.close();
  new Store(path).close();
  rmSync(folder, { recursive: true });
});
