import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';

const discord = {
  DISCORD_BOT_TOKEN: 'token',
  DISCORD_CLIENT_ID: '100000000000000001',
  DISCORD_CLIENT_SECRET: 'secret',
  DISCORD_GUILD_ID: '100000000000000002',
};

describe('loadConfig', () => {
  it('runs on localhost by default', () => {
    expect(loadConfig(discord)).toMatchObject({
      APP_ENV: 'development',
      PUBLIC_URL: 'http://localhost:5001',
    });
  });

  it('refuses production without https', () => {
    expect(() => loadConfig({ ...discord, APP_ENV: 'production' })).toThrow(
      /PUBLIC_URL: must be https[^]*WEB_URL: must be https/,
    );
  });

  it('accepts production over https', () => {
    const url = 'https://noti.example.com';
    const env = { ...discord, APP_ENV: 'production', PUBLIC_URL: url, WEB_URL: url };
    expect(loadConfig(env).PUBLIC_URL).toBe(url);
  });

  it('takes an empty channel for a missing one, but not a wrong one', () => {
    const key = 'DISCORD_CHALLENGE_CHANNEL_ID';
    expect(loadConfig({ ...discord, [key]: '' })[key]).toBeUndefined();
    expect(loadConfig({ ...discord, [key]: discord.DISCORD_GUILD_ID })[key]).toBeTruthy();
    expect(() => loadConfig({ ...discord, [key]: 'gym' })).toThrow(/CHALLENGE_CHANNEL_ID: /);
  });

  it('names every missing Discord value', () => {
    expect(() => loadConfig({})).toThrow(/DISCORD_BOT_TOKEN[^]*DISCORD_GUILD_ID/);
  });
});
