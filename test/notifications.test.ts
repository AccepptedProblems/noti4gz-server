import { once } from 'node:events';
import { afterEach, expect, test } from 'vitest';
import WebSocket from 'ws';
import {
  ALICE,
  BOB,
  CATEGORY,
  CHANNEL,
  message,
  OUTSIDER,
  PRIVATE,
  ROLE,
  setup,
  THREAD,
} from './fake.js';

type Setup = Awaited<ReturnType<typeof setup>>;
let ctx: Setup;
afterEach(() => ctx.app.close());

const feed = async (user: Awaited<ReturnType<Setup['signIn']>>) =>
  (await user.get('/api/notifications')).json() as {
    unread: number;
    notifications: { id: number; content: string; read: boolean; mentioned: boolean }[];
  };

test('members are notified only about what they chose', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  const bob = await ctx.signIn(BOB);
  await alice.send('PUT', `/api/subscriptions/${CATEGORY}`, { mode: 'all' });
  await alice.send('PUT', `/api/subscriptions/${THREAD}`, { mode: 'mute' });

  await ctx.notifier.onMessage(message({ content: 'in channel' }));
  await ctx.notifier.onMessage(message({ content: 'muted', path: [THREAD, CHANNEL, CATEGORY] }));
  await ctx.notifier.onMessage(message({ content: 'elsewhere', path: ['99'] }));

  expect((await feed(alice)).notifications.map((n) => n.content)).toEqual(['in channel']);
  expect((await feed(bob)).notifications).toEqual([]);

  await alice.send('DELETE', `/api/subscriptions/${CATEGORY}`);
  await ctx.notifier.onMessage(message());
  expect((await feed(alice)).notifications).toHaveLength(1);
});

test('mentions mode, own messages and repeated messages', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'mentions' });
  await ctx.notifier.onMessage(message({ content: 'plain' }));
  const ping = message({ content: 'ping', mentionedRoleIds: [ROLE] });
  await ctx.notifier.onMessage(ping);
  await ctx.notifier.onMessage(ping);
  await ctx.notifier.onMessage(message({ authorId: ALICE, mentionsEveryone: true }));

  const { notifications } = await feed(alice);
  expect(notifications).toMatchObject([{ content: 'ping', mentioned: true }]);
});

test('own messages count when that is turned on', async () => {
  ctx = await setup(undefined, true);
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  await ctx.notifier.onMessage(message({ authorId: ALICE }));
  expect((await feed(alice)).notifications).toHaveLength(1);
});

test('private channels stay private', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  const put = await alice.send('PUT', `/api/subscriptions/${PRIVATE}`, { mode: 'all' });
  expect(put.statusCode).toBe(404);
  const sources = (await alice.get('/api/sources')).json().sources as { id: string }[];
  expect(sources.map((s) => s.id)).not.toContain(PRIVATE);

  // Subscribing to the whole category must not leak the hidden channel in it.
  await alice.send('PUT', `/api/subscriptions/${CATEGORY}`, { mode: 'all' });
  await ctx.notifier.onMessage(message({ path: [PRIVATE, CATEGORY] }));
  expect((await feed(alice)).notifications).toEqual([]);

  // Nor may a setting made before access was taken away.
  await ctx.notifier.onMessage(message());
  ctx.gateway.hidden.add(`${ALICE}:${CHANNEL}`);
  await ctx.notifier.onMessage(message());
  expect((await feed(alice)).notifications).toHaveLength(1);
});

test('leaving the server stops notifications; one failure does not affect others', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  ctx.store.setMode('boom', CHANNEL, 'all');
  ctx.store.setMode(OUTSIDER, CHANNEL, 'all');
  await ctx.notifier.onMessage(message());
  expect((await feed(alice)).notifications).toHaveLength(1);
  expect(ctx.store.listNotifications(OUTSIDER, 10)).toEqual([]);

  ctx.gateway.members.delete(ALICE);
  await ctx.notifier.onMessage(message());
  expect((await alice.get('/api/notifications')).statusCode).toBe(403);
  expect(ctx.store.listNotifications(ALICE, 10)).toHaveLength(1);
});

test('sources report the inherited mode', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'mentions' });
  const { sources } = (await alice.get('/api/sources')).json();
  const of = (id: string) => sources.find((s: { id: string }) => s.id === id);
  expect(of(CATEGORY)).toMatchObject({ mode: null, effective: 'mute' });
  expect(of(CHANNEL)).toMatchObject({ mode: 'mentions', effective: 'mentions' });
  expect(of(THREAD)).toMatchObject({ mode: null, effective: 'mentions' });
});

test('reading, paging and deleting only touch your own feed', async () => {
  ctx = await setup();
  const alice = await ctx.signIn(ALICE);
  const bob = await ctx.signIn(BOB);
  for (const u of [alice, bob]) {
    await u.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  }
  for (const content of ['1', '2', '3']) await ctx.notifier.onMessage(message({ content }));

  const [n3, n2, n1] = (await feed(alice)).notifications;
  const page = (await alice.get(`/api/notifications?limit=1&before=${n3!.id}`)).json();
  expect(page.notifications).toMatchObject([{ content: '2' }]);

  await alice.send('POST', '/api/notifications/read', { id: n3!.id });
  expect((await feed(alice)).unread).toBe(2);
  await alice.send('POST', '/api/notifications/read', { upToId: n2!.id });
  expect((await feed(alice)).unread).toBe(0);

  await bob.send('DELETE', `/api/notifications/${n1!.id}`);
  expect((await feed(alice)).notifications).toHaveLength(3);
  await alice.send('DELETE', `/api/notifications/${n1!.id}`);
  expect((await feed(alice)).notifications).toHaveLength(2);
  expect(await feed(bob)).toMatchObject({ unread: 3 });
});

async function connect(token: string) {
  const { port } = ctx.app.server.address() as { port: number };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  await once(ws, 'open');
  ws.send(JSON.stringify({ type: 'auth', token }));
  return ws;
}
const next = async (ws: WebSocket) => JSON.parse((await once(ws, 'message'))[0].toString());

test('realtime: delivery, deletion on Discord, and removal from the server', async () => {
  ctx = await setup();
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  const ws = await connect(alice.token);
  expect(await next(ws)).toEqual({ type: 'ready' });

  const msg = message({ content: 'live' });
  let event = next(ws);
  await ctx.notifier.onMessage(msg);
  const { type, notification } = await event;
  expect({ type, content: notification.content }).toEqual({ type: 'notification', content: 'live' });

  event = next(ws);
  ctx.notifier.onMessagesDeleted([msg.id]);
  expect(await event).toEqual({ type: 'removed', ids: [notification.id], unread: 0 });
  expect((await feed(alice)).notifications).toEqual([]);

  event = next(ws);
  await ctx.notifier.onMessage(message());
  const { id } = (await event).notification;
  event = next(ws);
  await alice.send('POST', '/api/notifications/read', { id });
  expect(await event).toEqual({ type: 'read', id, unread: 0 });

  const closed = once(ws, 'close');
  ctx.notifier.onMemberRemoved(ALICE);
  expect((await closed)[0]).toBe(4003);
});

test('realtime refuses bad tokens and non-members', async () => {
  ctx = await setup();
  await ctx.app.listen({ port: 0, host: '127.0.0.1' });
  const bad = await connect('x'.repeat(43));
  expect((await once(bad, 'close'))[0]).toBe(4001);
  const outsider = await connect((await ctx.signIn(OUTSIDER)).token);
  expect((await once(outsider, 'close'))[0]).toBe(4003);
});
