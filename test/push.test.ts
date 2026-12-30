import { afterEach, expect, test } from 'vitest';
import { WebPushError } from 'web-push';
import { isPushEndpoint } from '../src/push.js';
import { ALICE, BOB, CHANNEL, message, setup } from './fake.js';

type Setup = Awaited<ReturnType<typeof setup>>;
let ctx: Setup;
afterEach(() => ctx?.app.close());

const endpoint = 'https://fcm.googleapis.com/fcm/send/abc';
const body = { endpoint, keys: { p256dh: 'p'.repeat(87), auth: 'a'.repeat(22) } };

/** Alice follows the channel and has push on; `sent` collects what reaches her browser. */
async function withPush(fail?: () => Error) {
  const sent: { id: number; title: string; body: string; url: string; image?: string }[] = [];
  ctx = await setup(async (_subscription, payload) => {
    if (fail) throw fail();
    sent.push(JSON.parse(payload));
  });
  const alice = await ctx.signIn(ALICE);
  await alice.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  expect((await alice.send('PUT', '/api/push', body)).statusCode).toBe(204);
  return { alice, sent };
}

test('pushes what the member chose, and reading it from the alert needs only the endpoint', async () => {
  const { alice, sent } = await withPush();
  await ctx.notifier.onMessage(message({ content: 'hi', parentName: 'forum', sourceName: 'post' }));
  await ctx.notifier.onMessage(message({ path: ['99'] }));
  expect(sent).toMatchObject([{ title: 'Author · #forum › post', body: 'hi' }]);

  const read = (e: string) =>
    ctx.app.inject({ method: 'POST', url: '/push/read', payload: { endpoint: e, id: sent[0]!.id } });
  expect((await read(`${endpoint}x`)).statusCode).toBe(404);
  expect((await alice.get('/api/notifications')).json().unread).toBe(1);
  expect((await read(endpoint)).statusCode).toBe(204);
  expect((await alice.get('/api/notifications')).json().unread).toBe(0);
});

test('an alert shows the first picture of the message', async () => {
  const { sent } = await withPush();
  const images = ['https://media.test/1.webp', 'https://media.test/2.webp'];
  await ctx.notifier.onMessage(message({ images }));
  await ctx.notifier.onMessage(message());
  expect(sent.map((s) => s.image)).toEqual([images[0], undefined]);
});

test('stops after turning it off or signing out', async () => {
  const { alice, sent } = await withPush();
  const bob = await ctx.signIn(BOB);
  await bob.send('POST', '/api/push/remove', { endpoint });
  await ctx.notifier.onMessage(message());
  expect(sent).toHaveLength(1);

  await alice.send('POST', '/api/push/remove', { endpoint });
  await ctx.notifier.onMessage(message());
  expect(sent).toHaveLength(1);

  await alice.send('PUT', '/api/push', body);
  await alice.send('POST', '/auth/logout');
  await ctx.notifier.onMessage(message());
  expect(sent).toHaveLength(1);
});

test('forgets a browser that is gone, keeps one that failed for now', async () => {
  let status = 500;
  await withPush(() => new WebPushError('no', status, {}, '', endpoint));
  await ctx.notifier.onMessage(message());
  expect(ctx.store.pushSubscriptions(ALICE)).toHaveLength(1);
  status = 410;
  await ctx.notifier.onMessage(message());
  expect(ctx.store.pushSubscriptions(ALICE)).toHaveLength(0);
});

test('only browser push services are accepted', async () => {
  for (const ok of [
    endpoint,
    'https://updates.push.services.mozilla.com/wpush/v2/x',
    'https://web.push.apple.com/x',
    'https://wns2-par02p.notify.windows.com/w/?token=x',
  ]) {
    expect(isPushEndpoint(ok)).toBe(true);
  }
  for (const bad of [
    'http://fcm.googleapis.com/x',
    'https://localhost/x',
    'https://evil-push.apple.com.test/x',
    'https://evilpush.apple.com/x',
    'https://fcm.googleapis.com:8443/x',
    'nonsense',
  ]) {
    expect(isPushEndpoint(bad)).toBe(false);
  }
});

test('keeps one address for a browser, and only the newest ten browsers of a member', async () => {
  const { alice } = await withPush();
  const at = (i: number) => ({ ...body, endpoint: `${endpoint}${i}` });
  for (let i = 0; i < 20; i++) await alice.send('PUT', '/api/push', at(i));
  const kept = () => ctx.store.pushSubscriptions(ALICE).map((s) => s.endpoint);
  expect(kept()).toEqual([`${endpoint}19`]);

  const bob = await ctx.signIn(BOB);
  await bob.send('PUT', '/api/push', at(99));
  for (let i = 100; i < 112; i++) await (await ctx.signIn(ALICE)).send('PUT', '/api/push', at(i));
  expect(kept().sort()).toEqual(Array.from({ length: 10 }, (_, i) => `${endpoint}${102 + i}`));
  expect(ctx.store.pushSubscriptions(BOB)).toHaveLength(1);
});
