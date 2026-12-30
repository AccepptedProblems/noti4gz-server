/**
 * Runs the app against a made-up server, without any Discord credentials:
 *   npm run demo                  sign in as a member
 *   npm run demo -- --not-member  sign in as someone outside the server
 * Login is automatic, so keep it on the local machine: HOST is only for the
 * container, whose port compose.yaml publishes on 127.0.0.1.
 */
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { buildApp } from './app.js';
import type { DiscordGateway, IncomingMessage, Source } from './discord/gateway.js';
import { photoExtension } from './posts.js';
import { Store } from './store.js';

const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 5001);
const URL_BASE = `http://localhost:${PORT}`;
const USER_ID = '100000000000000001';
const ROLE_ID = '300000000000000001';
const isMember = !process.argv.includes('--not-member');

const sources: Source[] = [
  { id: '10', type: 'category', name: 'Thông tin', parentId: null },
  { id: '11', type: 'channel', name: 'thông-báo', parentId: '10' },
  { id: '12', type: 'channel', name: 'sự-kiện', parentId: '10' },
  { id: '20', type: 'category', name: 'Cộng đồng', parentId: null },
  { id: '21', type: 'channel', name: 'tán-gẫu', parentId: '20' },
  { id: '22', type: 'channel', name: 'tìm-đội', parentId: '20' },
  { id: '221', type: 'thread', name: 'Leo rank tối thứ 6', parentId: '22' },
  { id: '222', type: 'thread', name: 'Giải nội bộ tháng 1', parentId: '22' },
  { id: '23', type: 'channel', name: 'thử-thách', parentId: '20' },
  { id: '30', type: 'category', name: 'Hỗ trợ', parentId: null },
  { id: '31', type: 'forum', name: 'hỏi-đáp', parentId: '30' },
  { id: '311', type: 'thread', name: 'Không vào được voice', parentId: '31' },
];

const lines: [string, string, string][] = [
  ['11', 'Minh Anh', 'Server bảo trì lúc 23:00 tối nay, dự kiến khoảng 30 phút.'],
  ['21', 'Khoa', 'Có ai còn thức không, vào voice nói chuyện chút'],
  ['221', 'Thảo', 'Tối nay thiếu một support, ai đi được thì báo mình trước 8 giờ nhé'],
  ['12', 'Minh Anh', 'Mở đăng ký giải nội bộ. Mỗi đội 5 người, hạn chót là Chủ nhật tuần này.'],
  ['311', 'Dũng', 'Mình cập nhật driver xong thì vào lại được rồi, cảm ơn mọi người'],
  ['222', 'Hà', 'Lịch thi đấu vòng bảng đã có trong tin nhắn ghim'],
];

/** Pictures in the messages: a few made-up ones, then whatever is sent from the yard. */
const photos: Buffer[] = await Promise.all(
  [
    ['#7a9e7e', 1200, 800],
    ['#d08c60', 600, 900],
    ['#6b7fa3', 900, 900],
    ['#b8a05a', 1000, 700],
  ].map(([color, width, height]) =>
    sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 12 8" width="${width}" height="${height}"
           preserveAspectRatio="xMidYMid slice"><rect x="-9" y="-9" width="30" height="30" fill="${color}"/>
           <circle cx="8" cy="2.5" r="1" fill="#fff"/><path d="M0 8 4 3l3 3 1-1 4 3v9H0z" fill="#0004"/></svg>`,
      ),
    )
      .png()
      .toBuffer(),
  ),
);
const photoUrl = (i: number) => `${URL_BASE}/demo/photos/${i}`;

const byId = new Map(sources.map((s) => [s.id, s]));

function makeMessage(n: number): IncomingMessage {
  const [sourceId, authorName, content] = lines[n % lines.length]!;
  const source = byId.get(sourceId)!;
  const path: string[] = [];
  for (let at: string | null = sourceId; at; at = byId.get(at)!.parentId) path.push(at);
  const mention = n % 3 === 2;
  return {
    id: `demo-${Date.now()}-${n}`,
    path,
    sourceName: source.name,
    parentName: source.type === 'thread' ? byId.get(source.parentId!)!.name : null,
    authorId: '100000000000000099',
    authorName,
    authorAvatarUrl: '',
    content: mention ? `@Nam ${content}` : content,
    // One picture, then none, then four.
    images: [[photoUrl(0)], [], photos.slice(0, 4).map((_, i) => photoUrl(i))][n % 3]!,
    url: 'https://discord.com/channels/@me',
    createdAt: Date.now(),
    mentionsEveryone: false,
    mentionedUserIds: mention ? [USER_ID] : [],
    mentionedRoleIds: [],
  };
}

let timer: NodeJS.Timeout | undefined;
const gateway: DiscordGateway = {
  async start(handlers) {
    let n = 0;
    timer = setInterval(() => void handlers.onMessage(makeMessage(n++)), 4000);
  },
  async stop() {
    clearInterval(timer);
  },
  guild: () => ({ name: 'W4GZ', iconUrl: null }),
  getMember: async (id) =>
    isMember && id === USER_ID
      ? { id, displayName: 'Nam', avatarUrl: '', roleIds: [ROLE_ID] }
      : null,
  canView: async (_userId, sourceId) => byId.has(sourceId),
  listSources: async () => sources,
  postTarget: async (_userId, channelId) => byId.get(channelId)?.name ?? null,
  renewImages: async () => new Map(),
  async post(channelId, { author, caption, photos: sent }) {
    const { name, parentId } = byId.get(channelId)!;
    const files = sent.map((p) => `${p.name} (${p.data.length} bytes)`).join(', ');
    console.log(`#${name}: ${author.displayName} sent ${files}: ${caption}`);
    return {
      ...makeMessage(0),
      path: [channelId, parentId!],
      sourceName: name,
      authorId: author.id,
      authorName: author.displayName,
      content: caption || files,
      images: sent.map(({ data }) => photoUrl(photos.push(data) - 1)),
    };
  },
};

const { app, notifier } = await buildApp({
  store: new Store(':memory:'),
  gateway,
  oauth: {
    authorizeUrl: (state) => `${URL_BASE}/auth/callback?state=${state}&code=demo`,
    identify: async () => USER_ID,
  },
  webUrl: process.env.WEB_URL ?? URL_BASE,
  webDist: fileURLToPath(new URL('../../frontend/build/web', import.meta.url)),
  challengeChannel: '23',
});
app.get<{ Params: { i: string } }>('/demo/photos/:i', async (req, reply) => {
  const photo = photos[Number(req.params.i)];
  if (!photo) return reply.code(404).send();
  return reply.type(`image/${photoExtension(photo)?.replace('jpg', 'jpeg')}`).send(photo);
});
await gateway.start(notifier);
await app.listen({ host: HOST, port: PORT });
console.log(`Demo running at ${URL_BASE}`);
