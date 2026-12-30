import { z } from 'zod';

const snowflake = z.string().regex(/^\d{17,20}$/, 'must be a Discord ID (17-20 digits)');
// Left empty in the example files, which is the same as leaving it out.
const optionalSnowflake = z
  .union([snowflake, z.literal('')])
  .optional()
  .transform((id) => id || undefined);
const origin = z.url({ protocol: /^https?$/ }).transform((u) => u.replace(/\/+$/, ''));

const schema = z
  .object({
    APP_ENV: z.enum(['development', 'production']).default('development'),
    DISCORD_BOT_TOKEN: z.string().min(1),
    DISCORD_CLIENT_ID: snowflake,
    DISCORD_CLIENT_SECRET: z.string().min(1),
    DISCORD_GUILD_ID: snowflake,
    DISCORD_CHALLENGE_CHANNEL_ID: optionalSnowflake,
    PUBLIC_URL: origin.default('http://localhost:5001'),
    WEB_URL: origin.default('http://localhost:5001'),
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(5001),
    DB_PATH: z.string().default('./data/w4gz-noti.db'),
    RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
    TRUST_PROXY: z.stringbool().default(false),
    NOTIFY_OWN_MESSAGES: z.stringbool().default(false),
  })
  .superRefine((env, ctx) => {
    if (env.APP_ENV !== 'production') return;
    for (const key of ['PUBLIC_URL', 'WEB_URL'] as const) {
      if (!env[key].startsWith('https://')) {
        ctx.addIssue({ code: 'custom', path: [key], message: 'must be https in production' });
      }
    }
  });

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = schema.safeParse(env);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid environment, see the .env.*.example files\n${lines.join('\n')}`);
  }
  return result.data;
}
