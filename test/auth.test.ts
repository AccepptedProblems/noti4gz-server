import { expect, test } from 'vitest';
import { ALICE, OUTSIDER, setup } from './fake.js';

test('login works once per state and once per code', async () => {
  const { app, loginCode, exchange } = await setup();
  const { target, state, code } = await loginCode(ALICE);
  expect(target.origin).toBe('http://app.test');
  expect((await app.inject(`/auth/callback?state=${state}&code=${ALICE}`)).statusCode).toBe(400);
  expect((await exchange(code)).statusCode).toBe(200);
  expect((await exchange(code)).statusCode).toBe(400);
});

test('a login code is useless without the right verifier', async () => {
  const { loginCode, exchange } = await setup();
  const { code } = await loginCode(ALICE);
  expect((await exchange(code, 'x'.repeat(43))).statusCode).toBe(400);
  expect((await exchange(code)).statusCode).toBe(400);
});

test('mobile logins return to the app scheme', async () => {
  const { loginCode } = await setup();
  expect((await loginCode(ALICE, 'mobile')).target.href).toMatch(/^w4gznoti:\/\/auth\?login_code=/);
});

test('refusing on Discord returns to the app with an error', async () => {
  const { app, challenge } = await setup();
  const login = await app.inject(`/auth/login?client=web&challenge=${challenge}`);
  const state = new URL(login.headers.location as string).searchParams.get('state');
  const res = await app.inject(`/auth/callback?state=${state}&error=access_denied`);
  expect(res.headers.location).toBe('http://app.test/?login_error=denied');
});

test('the API needs a session, and logout ends it', async () => {
  const { app, signIn } = await setup();
  expect((await app.inject('/api/me')).statusCode).toBe(401);
  const alice = await signIn(ALICE);
  expect((await alice.get('/api/me')).json().member.id).toBe(ALICE);
  await alice.send('POST', '/auth/logout');
  expect((await alice.get('/api/me')).statusCode).toBe(401);
});

test('someone outside the server can sign in but gets nothing else', async () => {
  const { signIn } = await setup();
  const outsider = await signIn(OUTSIDER);
  const me = await outsider.get('/api/me');
  expect(me.statusCode).toBe(200);
  expect(me.json().member).toBeNull();
  for (const url of ['/api/sources', '/api/notifications']) {
    expect((await outsider.get(url)).statusCode).toBe(403);
  }
  const put = await outsider.send('PUT', '/api/subscriptions/21', { mode: 'all' });
  expect(put.statusCode).toBe(403);
});
