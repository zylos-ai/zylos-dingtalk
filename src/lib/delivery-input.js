import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_FIELDS = ['version', 'c4_id', 'channel', 'endpoint_id', 'session_group', 'content'];
const STAGING_ROOT = '/zylos/data/.c4-outbound';
const STAGED_FILE = /^\/zylos\/data\/\.c4-outbound\/[a-f0-9]{32}\/([^/]+)$/;
const USAGE = 'Usage: send.js <endpoint> <message> or send.js with a C4 delivery packet on stdin';

function validC4Id(id) {
  if (typeof id === 'number') return Number.isSafeInteger(id) && id > 0;
  return typeof id === 'string' && /^[1-9][0-9]{0,18}$/.test(id) && BigInt(id) <= 9223372036854775807n;
}

export function readDelivery(argv, readStdin) {
  if (argv.length) {
    const [endpoint, ...parts] = argv;
    const message = parts.join(' ');
    if (!endpoint || !message) throw new Error(USAGE);
    return { endpoint, message, attachments: [] };
  }

  if (process.stdin.isTTY) throw new Error(USAGE);
  let packet;
  try {
    packet = JSON.parse(readStdin());
  } catch {
    throw new Error('Invalid C4 delivery JSON');
  }
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)
    || REQUIRED_FIELDS.some(field => !Object.hasOwn(packet, field))
    || Object.keys(packet).some(field => !REQUIRED_FIELDS.includes(field) && field !== 'attachments')
    || packet.version !== 1 || packet.channel !== 'dingtalk' || !validC4Id(packet.c4_id)
    || typeof packet.endpoint_id !== 'string' || !packet.endpoint_id
    || typeof packet.session_group !== 'string' || typeof packet.content !== 'string') {
    throw new Error('Invalid DingTalk delivery packet');
  }

  const attachments = Object.hasOwn(packet, 'attachments') ? packet.attachments : [];
  if (Object.hasOwn(packet, 'attachments') && (!Array.isArray(attachments)
    || attachments.length < 1 || attachments.length > 10)) {
    throw new Error('Delivery packet must contain 1-10 attachments when attachments is present');
  }
  if (!packet.content && !attachments.length) throw new Error('Missing DingTalk message body');
  return { endpoint: packet.endpoint_id, message: packet.content, attachments };
}

export function checkAttachmentFiles(attachments) {
  for (const [index, attachment] of attachments.entries()) {
    const label = `Attachment ${index + 1}/${attachments.length}`;
    if (!attachment || typeof attachment !== 'object' || Array.isArray(attachment)
      || Object.keys(attachment).length !== 3) throw new Error(`${label} is invalid`);

    const { kind, path: file, name } = attachment;
    if (!['image', 'file'].includes(kind) || typeof file !== 'string' || !path.isAbsolute(file)
      || /[\x00-\x1f\x7f]/.test(file) || typeof name !== 'string' || !name || name === '.' || name === '..'
      || /[/\x00-\x1f\x7f]/.test(name)) throw new Error(`${label} is invalid`);

    // Core passes a staged regular file or the already resolved host path.
    if (file.startsWith(`${STAGING_ROOT}/`) && file.match(STAGED_FILE)?.[1] !== name) {
      throw new Error(`${label} has an invalid staging path`);
    }
    try {
      if (fs.realpathSync(file) !== file || !fs.statSync(file).isFile()) {
        throw new Error('expected a resolved regular file');
      }
      fs.accessSync(file, fs.constants.R_OK);
    } catch (error) {
      throw new Error(`${label} is unreadable: ${error.code || error.message}`);
    }
  }
}
