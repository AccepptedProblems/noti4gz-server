import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { Store } from '../src/store.js';
import { ALICE, BOB, FakeGateway, OUTSIDER, setup } from './fake.js';

const PROXY = '172.18.0.3';
const LOGIN = `/auth/login?client=web&challenge=${'a'.repeat(43)}`;
/** What the login routes allow one visitor in a minute. */
const LIMIT = 30;

let close = async () => {};
afterEach(() => close());

async function server(trustProxy: boolean) {
  const { app } = await buildApp({
    store: new Store(':memory:'),
    gateway: new FakeGateway(),
    oauth: { authorizeUrl: () => 'https://discord.test', identify: async (code) => code },
    webUrl: 'http://app.test',
    trustProxy,
  });
  close = () => app.close();
  /** How many of these requests got through. */
  return async (requests: { from: string; forwarded?: string }[]) => {
    let passed = 0;
    for (const { from, forwarded } of requests) {
      const headers = forwarded ? { 'x-forwarded-for': forwarded } : {};
      const res = await app.inject({ url: LOGIN, remoteAddress: from, headers });
      if (res.statusCode !== 429) passed++;
    }
    return passed;
  };
}

const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

describe('rate limit', () => {
  it('counts requests that are turned away, before asking Discord about them', async () => {
    const { app, gateway, signIn } = await setup();
    close = () => app.close();
    const outsider = await signIn(OUTSIDER);
    let lookups = 0;
    const getMember = gateway.getMember.bind(gateway);
    gateway.getMember = async (id) => (lookups++, getMember(id));

    const seen = new Set<number>();
    for (let i = 0; i < 320; i++) seen.add((await outsider.get('/api/sources')).statusCode);
    expect([...seen]).toEqual([403, 429]);
    expect(lookups).toBe(300);
    const anonymous = await app.inject({ url: '/api/sources', remoteAddress: '203.0.113.9' });
    expect(anonymous.statusCode).toBe(401);
  });

  it('counts a visitor who makes up addresses as one', async () => {
    const send = await server(true);
    const forged = times(60, (i) => ({ from: PROXY, forwarded: `9.9.9.${i}, 203.0.113.9` }));
    expect(await send(forged)).toBe(LIMIT);
  });

  it('counts a visitor who claims to be a proxy as one', async () => {
    const send = await server(true);
    const forged = times(60, (i) => ({ from: PROXY, forwarded: `9.9.9.${i}, 10.0.0.1, 203.0.113.9` }));
    expect(await send(forged)).toBe(LIMIT);
  });

  it('counts a home network with many IPv6 addresses as one', async () => {
    const send = await server(true);
    const spread = times(60, (i) => ({ from: PROXY, forwarded: `2001:db8:1:2::${i + 1}` }));
    expect(await send(spread)).toBe(LIMIT);
  });

  it('counts visitors behind the same proxy apart', async () => {
    const send = await server(true);
    expect(await send(times(60, (i) => ({ from: PROXY, forwarded: `203.0.113.${i}` })))).toBe(60);
  });

  it('ignores the header when there is no proxy', async () => {
    const send = await server(false);
    const forged = times(60, (i) => ({ from: '203.0.113.9', forwarded: `9.9.9.${i}` }));
    expect(await send(forged)).toBe(LIMIT);
  });
});

it('lets nobody fill the line of photos to convert', async () => {
  const { app, signIn } = await setup();
  close = () => app.close();
  const photo = readFileSync(new URL('./fixtures/photo.heic', import.meta.url));
  const convert = async (token: string) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'image/heic' };
    const url = '/api/photos/jpeg';
    return (await app.inject({ method: 'POST', url, headers, payload: photo })).statusCode;
  };
  const [alice, bob] = [(await signIn(ALICE)).token, (await signIn(BOB)).token];
  const [other, ...many] = await Promise.all([convert(bob), ...times(6, () => convert(alice))]);
  expect(other).toBe(200);
  expect(many.sort()).toEqual([200, 200, 200, 429, 429, 429]);
  expect(await convert(alice)).toBe(200);
});

it('lets a member post only so often, whatever address they come from', async () => {
  const { app, gateway, signIn } = await setup();
  close = () => app.close();
  const form = new FormData();
  form.append('photo', new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0])]), 'a.jpg');
  const body = new Response(form);
  const type = body.headers.get('content-type')!;
  const payload = Buffer.from(await body.arrayBuffer());
  const share = async (token: string, remoteAddress: string) => {
    const headers = { authorization: `Bearer ${token}`, 'content-type': type };
    const url = '/api/posts/training';
    return (await app.inject({ method: 'POST', url, headers, payload, remoteAddress })).statusCode;
  };
  const [alice, again, bob] = [await signIn(ALICE), await signIn(ALICE), await signIn(BOB)];
  const codes = await Promise.all(
    times(30, (i) => share((i % 2 ? alice : again).token, `203.0.113.${i + 1}`)),
  );
  expect(codes.filter((c) => c === 204)).toHaveLength(5);
  expect(codes.filter((c) => c === 429)).toHaveLength(25);
  expect(gateway.posted).toHaveLength(5);
  expect(await share(bob.token, '203.0.113.1')).toBe(204);
});
