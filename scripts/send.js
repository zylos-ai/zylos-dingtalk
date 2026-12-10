#!/usr/bin/env node

/**
 * DingTalk message sender — C4 outbound interface.
 *
 * Usage:
 *   node send.js <endpoint> <message>
 *   node send.js <endpoint> "[MEDIA:image]/path/to/image.png"
 *   node send.js <endpoint> "[MEDIA:file]/path/to/file.pdf"
 *   node send.js   (C4 version-1 delivery packet on stdin)
 *
 * Endpoint format:
 *   staffId|type:p2p|msg:msgId    (DM)
 *   conversationId|type:group|msg:msgId  (group)
 */

import os from 'os';
import path from 'path';
import fs from 'fs';
import { spawn } from 'child_process';
import axios from 'axios';
import dotenv from 'dotenv';
import { withRetry, isRetryable, MAX_RETRIES } from '../src/lib/retry.js';
import { getConfig } from '../src/lib/config.js';
import { checkOutbound } from '../src/lib/outbound.js';
import { readStore } from '../src/lib/conversations.js';
import { parseEndpoint } from '../src/lib/session-group.js';
import { checkAttachmentFiles, readDelivery } from '../src/lib/delivery-input.js';

dotenv.config({ path: path.join(os.homedir(), 'zylos/.env') });

const DATA_DIR = path.join(os.homedir(), 'zylos/components/dingtalk');
const INTERNAL_PORT = parseInt(process.env.DINGTALK_INTERNAL_PORT, 10) || 4460;
const MAX_TEXT_LENGTH = 2000;
const QUEUE_FILE = path.join(DATA_DIR, '.send-queue.json');
const QUEUE_MAX = 10;
const QUEUE_MAX_AGE_MS = 30 * 60 * 1000; // drop items older than 30 minutes

// --- Internal API helpers ---
function getInternalToken() {
  const tokenPath = path.join(DATA_DIR, '.internal-token');
  try {
    return fs.readFileSync(tokenPath, 'utf8').trim();
  } catch {
    return process.env.DINGTALK_INTERNAL_TOKEN || '';
  }
}

async function internalRequest(urlPath, data) {
  const token = getInternalToken();
  try {
    const res = await axios.post(`http://127.0.0.1:${INTERNAL_PORT}${urlPath}`, data, {
      headers: { 'x-internal-token': token, 'content-type': 'application/json' },
      timeout: 5000,
    });
    return res.data;
  } catch {
    return null;
  }
}

async function getSessionWebhook(ep) {
  const result = await internalRequest('/internal/get-webhook', { endpoint: ep });
  return result?.ok ? result.url || null : null;
}

const CONVERSATIONS_FILE = path.join(DATA_DIR, 'conversations.json');

/** Policy check against live config and the component's inbound records. */
function outboundCheck(endpointStr) {
  return checkOutbound(getConfig(), parseEndpoint(endpointStr), readStore(CONVERSATIONS_FILE));
}

async function recordOutgoing(chatId, text) {
  await internalRequest('/internal/record-outgoing', { chatId, text });
}

// --- File lock (prevents concurrent queue read/write race) ---
const LOCK_FILE = QUEUE_FILE + '.lock';
const LOCK_STALE_MS = 30000; // consider lock stale after 30s

async function acquireLock() {
  const deadline = Date.now() + 5000; // wait up to 5s
  while (Date.now() < deadline) {
    try {
      // O_EXCL: atomic create, fails if file exists
      const fd = fs.openSync(LOCK_FILE, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      // Check if lock is stale
      try {
        const stat = fs.statSync(LOCK_FILE);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(LOCK_FILE);
          continue; // retry immediately
        }
      } catch {
        continue; // lock file disappeared, retry
      }
      // Yield to event loop instead of busy-waiting
      await new Promise(r => setTimeout(r, 50));
    }
  }
  console.warn('[dingtalk] Queue lock timeout, proceeding without lock');
  return false;
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch {}
}

// Clean up lock file on process exit
process.on('exit', releaseLock);

async function withLock(fn) {
  await acquireLock();
  try {
    return fn();
  } finally {
    releaseLock();
  }
}

// --- Send queue (file-based, survives across invocations) ---
function readQueue() {
  try {
    return JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function writeQueue(queue) {
  fs.writeFileSync(QUEUE_FILE, JSON.stringify(queue), 'utf8');
}

async function enqueue(item) {
  await withLock(() => {
    const queue = readQueue();
    queue.push(item);
    while (queue.length > QUEUE_MAX) {
      const dropped = queue.shift();
      console.warn(`[dingtalk] Queue full, dropped oldest message to ${parseEndpoint(dropped.endpoint).id}`);
    }
    writeQueue(queue);
  });
}

// --- LLM merge for queued messages ---
function runClaude(input) {
  return new Promise((resolve, reject) => {
    const proc = spawn('claude', ['-p', '--model', 'haiku'], {
      env: { ...process.env, CLAUDE_BYPASS_PERMISSIONS: 'true' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', d => stdout += d);
    proc.stderr.on('data', d => stderr += d);
    proc.on('close', code => {
      if (code === 0) resolve(stdout);
      else reject(new Error(stderr || `claude exited with code ${code}`));
    });
    proc.on('error', reject);
    const timer = setTimeout(() => { proc.kill(); reject(new Error('claude timeout')); }, 60000);
    proc.on('close', () => clearTimeout(timer));
    proc.stdin.write(input);
    proc.stdin.end();
  });
}

async function mergeMessages(messages) {
  if (messages.length <= 1) return messages[0] || '';

  const prompt = `You are a message merge assistant. Below are ${messages.length} messages that were delayed due to DingTalk service throttling. They were meant to be sent to the same recipient in order. Merge them into a single coherent message:
- Remove duplicate or near-duplicate content
- Preserve all unique information
- Keep the original tone and language
- If all messages are truly different, just join them with line breaks
- Output ONLY the merged message, no explanation

Messages:
${messages.map((m, i) => `--- Message ${i + 1} ---\n${m}`).join('\n')}`;

  try {
    const result = await runClaude(prompt);
    const merged = result.trim();
    if (merged) return merged;
  } catch (err) {
    console.warn(`[dingtalk] LLM merge failed, using fallback: ${err.message}`);
  }

  // Fallback: simple dedup by joining unique messages
  const unique = [...new Set(messages)];
  return unique.join('\n\n');
}

async function drainQueue() {
  // Atomically read and clear queue (short lock window)
  const queue = await withLock(() => {
    const q = readQueue();
    if (q.length) writeQueue([]); // claim all items
    return q;
  });
  if (!queue.length) return;

  const now = Date.now();
  const remaining = [];

  // Separate valid items from expired, group by recipient
  const groups = new Map(); // key -> { items, endpoint }
  for (const item of queue) {
    if (now - item.createdAt > QUEUE_MAX_AGE_MS) {
      console.warn(`[dingtalk] Queue: expired message to ${parseEndpoint(item.endpoint).id} (age ${Math.round((now - item.createdAt) / 1000)}s)`);
      continue;
    }
    const ep = parseEndpoint(item.endpoint);
    // Check each item before merging: a merged batch is sent with its first
    // item's endpoint, so one blocked item must not decide for the others.
    const { reason } = outboundCheck(item.endpoint);
    if (reason) {
      console.error(`[dingtalk] Queue: dropped message to ${ep.id}: outbound blocked: ${reason}`);
      continue;
    }
    const key = `${ep.id}|${ep.type || 'p2p'}`;
    if (!groups.has(key)) groups.set(key, { items: [], endpoint: item.endpoint });
    groups.get(key).items.push(item);
  }

  const deliveredGroups = []; // track for delay notice

  for (const [, group] of groups) {
    const { items, endpoint } = group;
    const ep = parseEndpoint(endpoint);

    // Merge messages if multiple for same recipient
    let messageToSend;
    if (items.length > 1) {
      console.log(`[dingtalk] Queue: merging ${items.length} messages for ${ep.id}`);
      messageToSend = await mergeMessages(items.map(i => i.message));
    } else {
      messageToSend = items[0].message;
    }

    try {
      await sendMessage(endpoint, messageToSend);
      deliveredGroups.push({ endpoint, count: items.length, oldestCreatedAt: items[0].createdAt });
      console.log(`[dingtalk] Queue: delivered ${items.length} merged message(s) to ${ep.id}`);
    } catch (err) {
      // On failure, put all items back with incremented attempts
      for (const item of items) {
        item.attempts = (item.attempts || 0) + 1;
        if (isRetryable(err) && item.attempts < MAX_RETRIES) {
          remaining.push(item);
        } else {
          console.error(`[dingtalk] Queue: dropped message to ${ep.id} after ${item.attempts} drain attempts: ${err.message}`);
        }
      }
      if (remaining.length > 0) {
        console.warn(`[dingtalk] Queue: still failing for ${ep.id}, keeping ${items.length} item(s) in queue`);
      }
    }
  }

  // Write back failed items (merge with any new items added during drain)
  if (remaining.length > 0) {
    await withLock(() => {
      const current = readQueue(); // may have new items from concurrent enqueue
      const merged = [...current, ...remaining];
      while (merged.length > QUEUE_MAX) merged.shift();
      writeQueue(merged);
    });
  }

  // Send delay notice for each recipient group
  for (const { endpoint, oldestCreatedAt } of deliveredGroups) {
    const delaySec = Math.round((now - oldestCreatedAt) / 1000);
    const notice = `[提示] 以上消息因钉钉服务临时限流延迟了约 ${delaySec} 秒送达，已恢复正常。`;
    try {
      await sendMessage(endpoint, notice);
    } catch {
      // best-effort notice
    }
  }
}

// --- Token management (standalone, for when index.js is not running) ---
let cachedToken = null;
let tokenExpiresAt = 0;

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && now < tokenExpiresAt - 300000) return cachedToken;

  const appKey = process.env.DINGTALK_APP_KEY;
  const appSecret = process.env.DINGTALK_APP_SECRET;
  if (!appKey || !appSecret) throw new Error('Missing DINGTALK_APP_KEY/DINGTALK_APP_SECRET');

  const res = await axios.get('https://oapi.dingtalk.com/gettoken', {
    params: { appkey: appKey, appsecret: appSecret },
    timeout: 15000,
  });

  if (res.data.errcode !== 0) throw new Error(`Token error: ${res.data.errmsg}`);
  cachedToken = res.data.access_token;
  tokenExpiresAt = now + (res.data.expires_in * 1000);
  return cachedToken;
}

// --- Message chunking ---
function chunkMessage(text, maxLen = MAX_TEXT_LENGTH) {
  if (text.length <= maxLen) return [text];

  const chunks = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLen) {
      chunks.push(remaining);
      break;
    }

    let breakPoint = -1;

    // Check if we're inside a code block
    const codeBlocksBefore = (remaining.slice(0, maxLen).match(/```/g) || []).length;
    const insideCodeBlock = codeBlocksBefore % 2 !== 0;

    if (insideCodeBlock) {
      // Find the end of the code block
      const closeIdx = remaining.indexOf('```', remaining.indexOf('```') + 3);
      if (closeIdx > 0 && closeIdx + 3 <= maxLen * 1.5) {
        breakPoint = closeIdx + 3;
      }
    }

    if (breakPoint < 0) {
      // Try paragraph break
      const chunk = remaining.slice(0, maxLen);
      const lastPara = chunk.lastIndexOf('\n\n');
      if (lastPara > maxLen * 0.3) {
        breakPoint = lastPara;
      } else {
        // Try line break
        const lastLine = chunk.lastIndexOf('\n');
        if (lastLine > maxLen * 0.3) {
          breakPoint = lastLine;
        } else {
          // Try space
          const lastSpace = chunk.lastIndexOf(' ');
          if (lastSpace > maxLen * 0.3) {
            breakPoint = lastSpace;
          } else {
            breakPoint = maxLen;
          }
        }
      }
    }

    chunks.push(remaining.slice(0, breakPoint).trimEnd());
    remaining = remaining.slice(breakPoint).trimStart();
  }

  return chunks;
}

// --- Markdown detection ---
function hasMarkdown(text) {
  return /```/.test(text) ||
    /^#{1,6}\s/m.test(text) ||
    /\*\*[^*]+\*\*/.test(text) ||
    /^[\s]*[-*]\s/m.test(text) ||
    /^[\s]*\d+\.\s/m.test(text) ||
    /\|.+\|/.test(text);
}

// --- Send functions ---
// DingTalk V1 responses use numeric errcode (0 = success).
// V2 responses use string code (absent or "0" = success, non-zero string = error).
function validateResponse(res, context) {
  if (res?.errcode && res.errcode !== 0) {
    const msg = `${context}: ${res.errmsg || 'unknown error'} (errcode=${res.errcode})`;
    console.error(`[dingtalk] ${msg}`);
    throw new Error(msg);
  }
  if (res?.code && String(res.code) !== '0') {
    const msg = `${context}: ${res.message || res.code}`;
    console.error(`[dingtalk] ${msg}`);
    throw new Error(msg);
  }
}

async function sendViaWebhook(webhookUrl, content) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const body = { msgtype: 'text', text: { content } };

    const res = await axios.post(webhookUrl, body, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, 'Webhook text send');
    return res.data;
  }, 'webhook-text');
}

async function sendMarkdownViaWebhook(webhookUrl, title, text) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const body = { msgtype: 'markdown', markdown: { title, text } };

    const res = await axios.post(webhookUrl, body, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, 'Webhook markdown send');
    return res.data;
  }, 'webhook-markdown');
}

async function sendTextDM(userId, content) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const robotCode = process.env.DINGTALK_ROBOT_CODE;
    if (!robotCode) throw new Error('Missing DINGTALK_ROBOT_CODE');

    const res = await axios.post('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
      robotCode,
      userIds: [userId],
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content }),
    }, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, `DM text to ${userId}`);
    console.log(`[dingtalk] DM text sent to ${userId}`);
    return res.data;
  }, `dm-text-${userId}`);
}

async function sendMarkdownDM(userId, title, text) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const robotCode = process.env.DINGTALK_ROBOT_CODE;
    if (!robotCode) throw new Error('Missing DINGTALK_ROBOT_CODE');

    const res = await axios.post('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
      robotCode,
      userIds: [userId],
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({ title, text }),
    }, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, `DM markdown to ${userId}`);
    console.log(`[dingtalk] DM markdown sent to ${userId}`);
    return res.data;
  }, `dm-markdown-${userId}`);
}

async function sendTextGroup(conversationId, content) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const robotCode = process.env.DINGTALK_ROBOT_CODE;
    if (!robotCode) throw new Error('Missing DINGTALK_ROBOT_CODE');

    const res = await axios.post('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
      robotCode,
      openConversationId: conversationId,
      msgKey: 'sampleText',
      msgParam: JSON.stringify({ content }),
    }, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, `Group text to ${conversationId}`);
    console.log(`[dingtalk] Group text sent to ${conversationId}`);
    return res.data;
  }, `group-text-${conversationId}`);
}

async function sendMarkdownGroup(conversationId, title, text) {
  return withRetry(async () => {
    const token = await getAccessToken();
    const robotCode = process.env.DINGTALK_ROBOT_CODE;
    if (!robotCode) throw new Error('Missing DINGTALK_ROBOT_CODE');

    const res = await axios.post('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
      robotCode,
      openConversationId: conversationId,
      msgKey: 'sampleMarkdown',
      msgParam: JSON.stringify({ title, text }),
    }, {
      headers: { 'x-acs-dingtalk-access-token': token },
      timeout: 15000,
    });
    validateResponse(res.data, `Group markdown to ${conversationId}`);
    console.log(`[dingtalk] Group markdown sent to ${conversationId}`);
    return res.data;
  }, `group-markdown-${conversationId}`);
}

// --- Media sending ---
async function sendMedia(ep, type, filePath, fileName = path.basename(filePath)) {
  const robotCode = process.env.DINGTALK_ROBOT_CODE;
  if (!robotCode) throw new Error('Missing DINGTALK_ROBOT_CODE');

  // Upload media first (recreate FormData on each retry — streams are single-use)
  const FormData = (await import('form-data')).default;

  const uploadRes = await withRetry(async () => {
    const token = await getAccessToken();
    const form = new FormData();
    form.append('media', fs.createReadStream(filePath), { filename: fileName });
    const res = await axios.post('https://oapi.dingtalk.com/media/upload', form, {
      params: { access_token: token, type: type === 'image' ? 'image' : 'file' },
      headers: form.getHeaders(),
      timeout: 60000,
    });
    validateResponse(res.data, 'Media upload');
    if (!res.data.media_id) throw new Error('Media upload returned no media ID');
    return res;
  }, 'media-upload');

  console.log(`[dingtalk] Media uploaded: ${type}, mediaId=${uploadRes.data.media_id}`);

  const mediaId = uploadRes.data.media_id;
  const isGroup = ep.type === 'group';

  if (type === 'image') {
    if (isGroup) {
      return withRetry(async () => {
        const t = await getAccessToken();
        const res = await axios.post('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
          robotCode, openConversationId: ep.id,
          msgKey: 'sampleImageMsg', msgParam: JSON.stringify({ photoURL: mediaId }),
        }, {
          headers: { 'x-acs-dingtalk-access-token': t },
          timeout: 15000,
        });
        validateResponse(res.data, `Group image to ${ep.id}`);
        console.log(`[dingtalk] Group image sent to ${ep.id}`);
        return res.data;
      }, `group-image-${ep.id}`);
    } else {
      return withRetry(async () => {
        const t = await getAccessToken();
        const res = await axios.post('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
          robotCode, userIds: [ep.id],
          msgKey: 'sampleImageMsg', msgParam: JSON.stringify({ photoURL: mediaId }),
        }, {
          headers: { 'x-acs-dingtalk-access-token': t },
          timeout: 15000,
        });
        validateResponse(res.data, `DM image to ${ep.id}`);
        console.log(`[dingtalk] DM image sent to ${ep.id}`);
        return res.data;
      }, `dm-image-${ep.id}`);
    }
  } else {
    const fileType = path.extname(fileName).slice(1) || 'file';
    if (isGroup) {
      return withRetry(async () => {
        const t = await getAccessToken();
        const res = await axios.post('https://api.dingtalk.com/v1.0/robot/groupMessages/send', {
          robotCode, openConversationId: ep.id,
          msgKey: 'sampleFile', msgParam: JSON.stringify({ mediaId, fileName, fileType }),
        }, {
          headers: { 'x-acs-dingtalk-access-token': t },
          timeout: 15000,
        });
        validateResponse(res.data, `Group file to ${ep.id}`);
        console.log(`[dingtalk] Group file sent to ${ep.id}`);
        return res.data;
      }, `group-file-${ep.id}`);
    } else {
      return withRetry(async () => {
        const t = await getAccessToken();
        const res = await axios.post('https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend', {
          robotCode, userIds: [ep.id],
          msgKey: 'sampleFile', msgParam: JSON.stringify({ mediaId, fileName, fileType }),
        }, {
          headers: { 'x-acs-dingtalk-access-token': t },
          timeout: 15000,
        });
        validateResponse(res.data, `DM file to ${ep.id}`);
        console.log(`[dingtalk] DM file sent to ${ep.id}`);
        return res.data;
      }, `dm-file-${ep.id}`);
    }
  }
}

// --- Core send logic (used by both direct sends and queue drain) ---
async function sendMessage(endpointStr, msg) {
  const ep = parseEndpoint(endpointStr);

  // Checked on every attempt, including queued retries, against live config.
  // Routing below uses ep.type, which the check requires to equal the real type.
  const { reason } = outboundCheck(endpointStr);
  if (reason) throw new Error(`outbound blocked: ${reason}`);

  // Check for media
  const mediaMatch = msg.match(/^\[MEDIA:(\w+)\](.+)$/);
  if (mediaMatch) {
    const [, mediaType, mediaPath] = mediaMatch;
    await sendMedia(ep, mediaType, mediaPath.trim());
    console.log(`[dingtalk] Media ${mediaType} sent to ${ep.id} (${ep.type || 'DM'})`);
    return;
  }

  await sendBody(endpointStr, ep, msg);
}

async function sendBody(endpointStr, ep, msg) {
  const isGroup = ep.type === 'group';
  // Text message — chunk and send
  const chunks = chunkMessage(msg);

  // Try sessionWebhook first (fastest, works for replies)
  const webhookUrl = await getSessionWebhook(endpointStr);

  const totalChunks = chunks.length;
  if (totalChunks > 1) {
    console.log(`[dingtalk] Sending ${totalChunks} chunks to ${ep.id} (${isGroup ? 'group' : 'DM'})`);
  }

  for (let i = 0; i < totalChunks; i++) {
    const chunk = chunks[i];
    const chunkLabel = totalChunks > 1 ? ` [${i + 1}/${totalChunks}]` : '';
    let sent = false;

    // Try webhook reply first
    if (webhookUrl) {
      try {
        if (hasMarkdown(chunk)) {
          await sendMarkdownViaWebhook(webhookUrl, 'Reply', chunk);
        } else {
          await sendViaWebhook(webhookUrl, chunk);
        }
        sent = true;
        if (totalChunks > 1) console.log(`[dingtalk] Chunk${chunkLabel} sent via webhook`);
      } catch (err) {
        console.error(`[dingtalk] Webhook reply failed${chunkLabel}, falling back to API: ${err.message}`);
      }
    }

    // Fallback to proactive API
    if (!sent) {
      if (isGroup) {
        if (hasMarkdown(chunk)) {
          await sendMarkdownGroup(ep.id, 'Reply', chunk);
        } else {
          await sendTextGroup(ep.id, chunk);
        }
      } else {
        if (hasMarkdown(chunk)) {
          await sendMarkdownDM(ep.id, 'Reply', chunk);
        } else {
          await sendTextDM(ep.id, chunk);
        }
      }
      if (totalChunks > 1) console.log(`[dingtalk] Chunk${chunkLabel} sent via API`);
    }

    // Delay between chunks
    if (i < totalChunks - 1) {
      await new Promise(r => setTimeout(r, 500));
    }
  }

  // Record outgoing to history
  await recordOutgoing(ep.id, msg.slice(0, 4000));

  console.log(`[dingtalk] Sent ${totalChunks} chunk(s) to ${ep.id} (${isGroup ? 'group' : 'DM'})`);
}

async function sendWithAttachments(endpoint, message, attachments) {
  const ep = parseEndpoint(endpoint);
  const { reason } = outboundCheck(endpoint);
  if (reason) throw new Error(`outbound blocked: ${reason}`);
  checkAttachmentFiles(attachments);

  if (message) await sendBody(endpoint, ep, message);
  for (const [index, attachment] of attachments.entries()) {
    try {
      await sendMedia(ep, attachment.kind, attachment.path, attachment.name);
    } catch (error) {
      const bodyStatus = message ? 'body sent' : 'no body';
      throw new Error(`Attachment ${index + 1}/${attachments.length} failed (${bodyStatus}, ${index} attachments confirmed): ${error.message}`);
    }
  }
}

// --- Main entry point ---
async function main() {
  const { endpoint, message, attachments } = readDelivery(process.argv.slice(2), () => fs.readFileSync(0, 'utf8'));

  // Structured attachments must finish while Core still owns the staged copies.
  if (attachments.length) {
    await sendWithAttachments(endpoint, message, attachments);
    return;
  }

  // Drain queued messages first
  await drainQueue();

  // Send current message
  try {
    await sendMessage(endpoint, message);
  } catch (err) {
    if (isRetryable(err)) {
      enqueue({ endpoint, message, attempts: 0, createdAt: Date.now() });
      console.warn(`[dingtalk] Send failed (retryable), queued for later delivery: ${err.message}`);
    } else {
      throw err;
    }
  }
}

await main().catch(err => {
  console.error(`[dingtalk] Send failed: ${err.message}`);
  process.exit(1);
});
