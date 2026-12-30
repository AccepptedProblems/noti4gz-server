/** What members can show from the corner of the yard. */
export const ACTIVITIES = ['training', 'cooking'] as const;
export type Activity = (typeof ACTIVITIES)[number];

/** Tells the two apart on Discord, where they share a channel. */
export const BADGES: Record<Activity, string> = { training: '🏋️', cooking: '🍳' };

/**
 * The name a member's photos are posted under, or undefined for the few that Discord
 * refuses for a webhook. Those go out under the webhook's own name.
 */
export function posterName(displayName: string): string | undefined {
  return /discord|clyde/i.test(displayName) ? undefined : displayName;
}

/** What Discord takes in one message, and per file from a bot in a server without boosts. */
export const MAX_PHOTOS = 10;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

/** For all photos of a message together, as they are held in memory on the way. */
export const MAX_POST_BYTES = 25 * 1024 * 1024;

/** Leaves room for the author within the 2000 characters of a message. */
export const MAX_CAPTION = 1800;

/**
 * The file extension for a photo, or null for anything else. Goes by the content:
 * the name and type that came with an upload can say anything.
 */
export function photoExtension(data: Buffer): string | null {
  const text = (from: number, to: number) => data.toString('latin1', from, to);
  if (text(0, 3) === '\xff\xd8\xff') return 'jpg';
  if (text(0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (text(0, 6) === 'GIF87a' || text(0, 6) === 'GIF89a') return 'gif';
  if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'webp';
  return null;
}
