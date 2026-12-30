import { expect, test } from 'vitest';
import { isMentioned, resolveMode, type Mode } from '../src/rules.js';

const path = ['thread', 'channel', 'category'];
const modes = (m: Record<string, Mode>) => new Map(Object.entries(m));

test('nothing is sent without a setting', () => {
  expect(resolveMode(path, modes({}))).toBe('mute');
  expect(resolveMode(path, modes({ other: 'all' }))).toBe('mute');
});

test('settings are inherited and the most specific one wins', () => {
  expect(resolveMode(path, modes({ category: 'all' }))).toBe('all');
  expect(resolveMode(path, modes({ category: 'all', channel: 'mentions' }))).toBe('mentions');
  expect(resolveMode(path, modes({ category: 'mute', thread: 'all' }))).toBe('all');
  expect(resolveMode(path, modes({ category: 'all', thread: 'mute' }))).toBe('mute');
});

test('user, role and everyone mentions all count', () => {
  const none = { mentionsEveryone: false, mentionedUserIds: [], mentionedRoleIds: [] };
  expect(isMentioned(none, 'u', ['r'])).toBe(false);
  expect(isMentioned({ ...none, mentionedUserIds: ['u'] }, 'u', [])).toBe(true);
  expect(isMentioned({ ...none, mentionedRoleIds: ['r'] }, 'u', ['r'])).toBe(true);
  expect(isMentioned({ ...none, mentionedRoleIds: ['x'] }, 'u', ['r'])).toBe(false);
  expect(isMentioned({ ...none, mentionsEveryone: true }, 'u', [])).toBe(true);
});
