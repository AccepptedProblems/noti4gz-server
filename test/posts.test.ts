import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { expect, test } from 'vitest';
import { MAX_CAPTION, MAX_PHOTO_BYTES, MAX_PHOTOS, posterName } from '../src/posts.js';
import { ALICE, BOB, CHANNEL, OUTSIDER, setup } from './fake.js';

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);

type Context = Awaited<ReturnType<typeof setup>>;

async function share(
  { app, signIn }: Context,
  userId: string,
  over: { activity?: string; caption?: string; photos?: Buffer[] } = {},
) {
  const { token } = await signIn(userId);
  const form = new FormData();
  form.append('caption', over.caption ?? 'Leg day');
  for (const photo of over.photos ?? [JPEG]) {
    form.append('photo', new Blob([new Uint8Array(photo)], { type: 'image/jpeg' }), '../x.html');
  }
  const body = new Response(form);
  return app.inject({
    method: 'POST',
    url: `/api/posts/${over.activity ?? 'training'}`,
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': body.headers.get('content-type')!,
    },
    payload: Buffer.from(await body.arrayBuffer()),
  });
}

test('a photo goes to the fixed channel, and to those who follow it', async () => {
  const ctx = await setup();
  for (const id of [ALICE, BOB]) {
    const user = await ctx.signIn(id);
    await user.send('PUT', `/api/subscriptions/${CHANNEL}`, { mode: 'all' });
  }
  // Larger than what Fastify takes for other requests.
  const photo = Buffer.concat([JPEG, Buffer.alloc(3 * 1024 * 1024)]);
  expect((await share(ctx, ALICE, { caption: ' Leg day ', photos: [photo] })).statusCode).toBe(204);

  const [[channel, post]] = ctx.gateway.posted as [(typeof ctx.gateway.posted)[0]];
  expect(channel).toBe(CHANNEL);
  expect(post).toMatchObject({ caption: 'Leg day', badge: '🏋️' });
  expect(post.author.id).toBe(ALICE);
  expect(post.photos.map((p) => p.name)).toEqual(['training-1.jpg']);
  expect(post.photos[0]!.data.equals(photo)).toBe(true);
  expect(ctx.store.listNotifications(BOB, 10)).toMatchObject([
    { authorName: ALICE, content: 'Leg day' },
  ]);
  expect(ctx.store.listNotifications(ALICE, 10)).toEqual([]);
});

test('only members who may post there can', async () => {
  const ctx = await setup();
  expect((await share(ctx, OUTSIDER)).statusCode).toBe(403);
  ctx.gateway.hidden.add(`${ALICE}:${CHANNEL}`);
  expect((await share(ctx, ALICE)).statusCode).toBe(404);
  expect((await share(ctx, BOB, { activity: 'sleeping' })).statusCode).toBe(400);
  expect(ctx.gateway.posted).toEqual([]);
});

test('training and cooking share a channel, told apart by a badge', async () => {
  const ctx = await setup();
  for (const activity of ['training', 'cooking']) {
    expect((await share(ctx, ALICE, { activity })).statusCode).toBe(204);
  }
  expect(ctx.gateway.posted.map(([id, post]) => [id, post.badge])).toEqual([
    [CHANNEL, '🏋️'],
    [CHANNEL, '🍳'],
  ]);
});

test('without a channel, nothing can be posted', async () => {
  const ctx = await setup(undefined, false, '');
  expect((await share(ctx, ALICE)).statusCode).toBe(404);
  const me = await (await ctx.signIn(ALICE)).get('/api/me');
  expect(me.json().posts).toEqual({ training: null, cooking: null });
});

test('several photos go out in one message, in order', async () => {
  const ctx = await setup();
  const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(8)]);
  expect((await share(ctx, ALICE, { photos: [JPEG, png, JPEG] })).statusCode).toBe(204);
  expect(ctx.gateway.posted).toHaveLength(1);
  const { photos } = ctx.gateway.posted[0]![1];
  expect(photos.map((p) => p.name)).toEqual(['training-1.jpg', 'training-2.png', 'training-3.jpg']);
  expect(photos[1]!.data.equals(png)).toBe(true);

  const full = Array<Buffer>(MAX_PHOTOS).fill(JPEG);
  expect((await share(ctx, ALICE, { photos: full })).statusCode).toBe(204);
  expect((await share(ctx, ALICE, { photos: [...full, JPEG] })).statusCode).toBe(413);
  expect((await share(ctx, ALICE, { photos: [] })).statusCode).toBe(415);
  const heavy = Buffer.concat([JPEG, Buffer.alloc(9 * 1024 * 1024)]);
  expect((await share(ctx, ALICE, { photos: [heavy, heavy, heavy] })).statusCode).toBe(413);
  expect(ctx.gateway.posted).toHaveLength(2);
});

test('takes nothing but photos of a size Discord accepts', async () => {
  const ctx = await setup();
  const html = Buffer.from('<script>alert(1)</script>');
  expect((await share(ctx, ALICE, { photos: [JPEG, html] })).statusCode).toBe(415);
  const huge = Buffer.concat([JPEG, Buffer.alloc(MAX_PHOTO_BYTES)]);
  expect((await share(ctx, ALICE, { photos: [huge] })).statusCode).toBe(413);
  const caption = 'x'.repeat(MAX_CAPTION + 1);
  expect((await share(ctx, ALICE, { caption })).statusCode).toBe(400);
  const alice = await ctx.signIn(ALICE);
  expect((await alice.send('POST', '/api/posts/training', {})).statusCode).toBe(406);
  expect(ctx.gateway.posted).toEqual([]);
});

test('photos go out under the name of the member, unless Discord refuses it', () => {
  expect(posterName('Nam Nguyễn')).toBe('Nam Nguyễn');
  expect(posterName('DisCord fan')).toBeUndefined();
  expect(posterName('clyde')).toBeUndefined();
});

test('says where photos go, for those who can post', async () => {
  const ctx = await setup();
  const posts = async (id: string) => (await (await ctx.signIn(id)).get('/api/me')).json().posts;
  expect(await posts(ALICE)).toEqual({ training: 'chan', cooking: 'chan' });
  expect(await posts(OUTSIDER)).toEqual({ training: null, cooking: null });
});

test('turns HEIC photos into JPEG, for those who can post', async () => {
  const ctx = await setup();
  const heic = readFileSync(new URL('./fixtures/photo.heic', import.meta.url));
  const convert = async (userId: string, payload: Buffer, type = 'image/heic') => {
    const { token } = await ctx.signIn(userId);
    const headers = { authorization: `Bearer ${token}`, 'content-type': type };
    return ctx.app.inject({ method: 'POST', url: '/api/photos/jpeg', headers, payload });
  };

  // Two at once, as they wait for each other.
  const [one, two] = await Promise.all([convert(ALICE, heic), convert(BOB, heic)]);
  expect([one.statusCode, two.statusCode]).toEqual([200, 200]);
  expect(one.headers['content-type']).toBe('image/jpeg');
  const { data, info } = await sharp(one.rawPayload).raw().toBuffer({ resolveWithObject: true });
  expect([info.width, info.height]).toEqual([64, 48]);
  expect(data[0]).toBeGreaterThan(200);
  expect(data[2]).toBeLessThan(80);
  expect((await share(ctx, ALICE, { photos: [one.rawPayload] })).statusCode).toBe(204);

  const broken = Buffer.concat([heic.subarray(0, 300), Buffer.alloc(300)]);
  for (const bad of [broken, JPEG]) expect((await convert(ALICE, bad)).statusCode).toBe(415);
  expect((await convert(ALICE, Buffer.from('{}'), 'application/json')).statusCode).toBe(415);
  expect((await convert(ALICE, Buffer.alloc(MAX_PHOTO_BYTES + 1))).statusCode).toBe(413);
  expect((await convert(OUTSIDER, heic)).statusCode).toBe(403);
  ctx.gateway.hidden.add(`${ALICE}:${CHANNEL}`);
  expect((await convert(ALICE, heic)).statusCode).toBe(404);
});
