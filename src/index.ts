import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { DiscordBot } from './discord/bot.js';
import { discordOAuth } from './discord/oauth.js';
import { Store } from './store.js';

const PRUNE_MS = 3_600_000;

const config = loadConfig();
const store = new Store(config.DB_PATH);
const gateway = new DiscordBot(config.DISCORD_BOT_TOKEN, config.DISCORD_GUILD_ID, (err) =>
  app.log.error(err),
);
const { app, notifier } = await buildApp({
  store,
  gateway,
  oauth: discordOAuth({
    clientId: config.DISCORD_CLIENT_ID,
    clientSecret: config.DISCORD_CLIENT_SECRET,
    redirectUri: `${config.PUBLIC_URL}/auth/callback`,
  }),
  webUrl: config.WEB_URL,
  webDist: fileURLToPath(new URL('../../frontend/build/web', import.meta.url)),
  trustProxy: config.TRUST_PROXY,
  notifyOwnMessages: config.NOTIFY_OWN_MESSAGES,
  challengeChannel: config.DISCORD_CHALLENGE_CHANNEL_ID,
  logger: true,
});

store.prune(config.RETENTION_DAYS);
const pruner = setInterval(() => store.prune(config.RETENTION_DAYS), PRUNE_MS);

let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  clearInterval(pruner);
  await gateway.stop();
  await app.close();
  store.close();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

try {
  await gateway.start(notifier);
  await app.listen({ host: config.HOST, port: config.PORT });
} catch (err) {
  app.log.fatal(err);
  await stop();
  process.exitCode = 1;
}
