import type { DiscordGateway } from './discord/gateway.js';
import type { Notification, Store } from './store.js';

/** As many as Discord takes in one message. */
export const MAX_IMAGES = 10;

/** Longest side in pixels: sharp on a phone, and light enough for an alert. */
const MAX_SIDE = 800;

/** An address that would stop working while someone is reading is renewed as well. */
const MARGIN_MS = 3_600_000;

/** What Discord's signature consists of. */
const SIGNATURE = ['ex', 'is', 'hm'];

/** A small still version of a picture that Discord's media proxy serves. */
export function previewUrl(proxyUrl: string, width: number, height: number): string {
  const scale = Math.min(1, MAX_SIDE / Math.max(width, height));
  const url = new URL(proxyUrl);
  url.searchParams.set('format', 'webp');
  url.searchParams.set('width', `${Math.max(1, Math.round(width * scale))}`);
  url.searchParams.set('height', `${Math.max(1, Math.round(height * scale))}`);
  return url.href;
}

/** Discord signs the addresses of uploads, and they end long before a notification does. */
export function isExpired(image: string, now = Date.now()): boolean {
  const expires = new URL(image).searchParams.get('ex');
  return expires !== null && parseInt(expires, 16) * 1000 < now + MARGIN_MS;
}

/** The address of the upload itself, which is what Discord renews. */
export function uploadUrl(image: string): string {
  return `https://cdn.discordapp.com${new URL(image).pathname}`;
}

/** Puts the signature of a renewed address on ours, keeping the size we ask for. */
export function withSignature(image: string, renewed: string): string {
  const url = new URL(image);
  const { searchParams } = new URL(renewed);
  for (const key of SIGNATURE) url.searchParams.set(key, searchParams.get(key) ?? '');
  return url.href;
}

/** Renews the pictures in a list that is about to be shown, and remembers the result. */
export async function renewImages(
  notifications: Notification[],
  gateway: DiscordGateway,
  store: Store,
): Promise<Notification[]> {
  const expired = notifications.flatMap((n) => n.images).filter((image) => isExpired(image));
  if (!expired.length) return notifications;
  const renewed = await gateway.renewImages([...new Set(expired)]);
  return notifications.map((n) => {
    if (!n.images.some((image) => renewed.has(image))) return n;
    const images = n.images.map((image) => renewed.get(image) ?? image);
    store.setImages(n.id, images);
    return { ...n, images };
  });
}
