import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'dingtalk-delivery-'));
const data = path.join(home, 'zylos/components/dingtalk');
const config = path.join(data, 'config.json');
const queue = path.join(data, '.send-queue.json');
const file = path.join(home, 'resolved.bin');
const staged = `/zylos/data/.c4-outbound/${'a'.repeat(32)}/photo.png`;
const endpoint = 'staff|type:p2p';
const packet = { version: 1, c4_id: '42', channel: 'dingtalk', endpoint_id: endpoint,
  session_group: 'dingtalk:dm-staff', content: 'body' };
const document = { kind: 'file', path: file, name: 'original.pdf' };
const image = { kind: 'image', path: staged, name: 'photo.png' };

const get = jest.fn();
const post = jest.fn();
jest.unstable_mockModule('axios', () => ({ default: { get, post } }));

beforeAll(() => {
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(file, 'fixture');
  fs.writeFileSync(path.join(home, 'zylos/.env'), [
    'DINGTALK_APP_KEY=fixture', 'DINGTALK_APP_SECRET=fixture', 'DINGTALK_ROBOT_CODE=fixture',
  ].join('\n'));
});

beforeEach(() => {
  fs.writeFileSync(config, JSON.stringify({ dmPolicy: 'open', dmAllowFrom: ['staff'] }));
  jest.spyOn(os, 'homedir').mockReturnValue(home);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(process, 'exit').mockImplementation(() => {});
  get.mockReset().mockResolvedValue({ data: { errcode: 0, access_token: 'fixture', expires_in: 3600 } });
  post.mockReset().mockImplementation(async (url) => ({ data: url.endsWith('/media/upload')
    ? { errcode: 0, media_id: 'media-fixture' } : {} }));
});

afterEach(() => jest.restoreAllMocks());

async function run(input, argv = []) {
  const oldArgv = process.argv;
  const oldListeners = new Set(process.listeners('exit'));
  const readFile = fs.readFileSync;
  jest.spyOn(fs, 'readFileSync').mockImplementation((filePath, ...args) => filePath === 0
    ? JSON.stringify(input) : readFile(filePath, ...args));
  process.argv = [...oldArgv.slice(0, 2), ...argv];
  try {
    await jest.isolateModulesAsync(async () => { await import('../scripts/send.js'); });
  } finally {
    process.argv = oldArgv;
    for (const listener of process.listeners('exit')) {
      if (!oldListeners.has(listener)) process.removeListener('exit', listener);
    }
  }
}

function messages() {
  return post.mock.calls.map(([, body]) => body?.msgKey).filter(Boolean);
}

test('sends body then native image using the staged path directly', async () => {
  const realpath = fs.realpathSync;
  const stat = fs.statSync;
  const access = fs.accessSync;
  jest.spyOn(fs, 'realpathSync').mockImplementation(p => p === staged ? p : realpath(p));
  jest.spyOn(fs, 'statSync').mockImplementation(p => stat(p === staged ? file : p));
  jest.spyOn(fs, 'accessSync').mockImplementation((p, mode) => access(p === staged ? file : p, mode));
  const open = jest.spyOn(fs, 'createReadStream').mockImplementation(p => {
    const stream = Readable.from(['image bytes']);
    stream.path = p;
    return stream;
  });
  await run({ ...packet, attachments: [image] });
  expect(messages()).toEqual(['sampleText', 'sampleImageMsg']);
  expect(open).toHaveBeenCalledWith(staged);
  expect(process.exit).not.toHaveBeenCalled();
});

test('sends attachment-only files in order using caller-visible names', async () => {
  await run({ ...packet, content: '', attachments: [document, { ...document, name: 'notes.txt' }] });
  expect(messages()).toEqual(['sampleFile', 'sampleFile']);
  const files = post.mock.calls.filter(([, body]) => body?.msgKey === 'sampleFile');
  expect(files.map(([, body]) => JSON.parse(body.msgParam))).toEqual([
    { mediaId: 'media-fixture', fileName: 'original.pdf', fileType: 'pdf' },
    { mediaId: 'media-fixture', fileName: 'notes.txt', fileType: 'txt' },
  ]);
});

test.each([['stdin', []], ['argv', [endpoint, 'body']]])('preserves %s text delivery', async (_input, args) => {
  await run(packet, args);
  expect(messages()).toEqual(['sampleText']);
});

test('preserves legacy argv media and routes group packets to the group API', async () => {
  fs.writeFileSync(config, JSON.stringify({ groupPolicy: 'open' }));
  await run(packet, ['group-id|type:group', `[MEDIA:file]${file}`]);
  expect(post).toHaveBeenCalledWith(expect.stringMatching(/groupMessages\/send$/), expect.objectContaining({
    openConversationId: 'group-id', msgKey: 'sampleFile',
  }), expect.anything());
});

test.each([
  ['empty attachments', []],
  ['too many attachments', Array(11).fill(document)],
  ['unreadable second file', [document, { ...document, path: `${file}.missing` }]],
  ['wrong staged filename', [{ ...image, name: 'wrong.png' }]],
])('rejects %s before any outbound request', async (_label, attachments) => {
  await run({ ...packet, attachments });
  expect(process.exit).toHaveBeenCalledWith(1);
  expect(post).not.toHaveBeenCalled();
});

test('applies the outbound destination policy to an attachment-only packet', async () => {
  fs.writeFileSync(config, JSON.stringify({ dmPolicy: 'owner', dmAllowFrom: ['staff'] }));
  await run({ ...packet, content: '', attachments: [document] });
  expect(process.exit).toHaveBeenCalledWith(1);
  expect(console.error).toHaveBeenCalledWith(expect.stringContaining('outbound blocked'));
  expect(post).not.toHaveBeenCalled();
});

test('reports partial delivery on upload rejection and does not enqueue or replay the body', async () => {
  let uploads = 0;
  post.mockImplementation(async url => {
    if (!url.endsWith('/media/upload')) return { data: {} };
    if (++uploads === 2) throw Object.assign(new Error('Request failed with status code 413'), { response: { status: 413 } });
    return { data: { errcode: 0, media_id: 'media-fixture' } };
  });
  await run({ ...packet, attachments: [document, document, document] });
  expect(process.exit).toHaveBeenCalledWith(1);
  expect(messages()).toEqual(['sampleText', 'sampleFile']);
  expect(console.error).toHaveBeenCalledWith(expect.stringMatching(/Attachment 2\/3 failed .*1 attachments confirmed.*413/));
  expect(fs.existsSync(queue)).toBe(false);
});
