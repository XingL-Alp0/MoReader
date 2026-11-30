'use strict';

/**
 * 主进程的远端读写：带超时的 JSON 请求与限体积的文件下载。
 *
 * 渲染层受 CSP `connect-src 'self'` 限制，检查更新与市场都必须走主进程。
 * 这里不接受渲染层传来的 URL，只接受调用方（main.js）用 shared 模块校验后
 * 拼出的候选地址列表；下载体积有上限，写盘前先落临时文件再改名。
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const JSON_TIMEOUT_MS = 12000;
const DOWNLOAD_TIMEOUT_MS = 120000;
const MAX_JSON_BYTES = 4 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

/** 只保留安全的文件名字符，避免把远端字符串当路径使用。 */
function safeFileName(value, fallback = 'download.zip') {
  const base = String(value || '')
    .split(/[\\/]/)
    .pop()
    .trim();
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 140);
  return cleaned || fallback;
}

function describeError(error) {
  if (error?.name === 'AbortError') return '请求超时';
  return String(error?.message || error || '网络请求失败');
}

/**
 * 发起一次请求并把响应交给 consume 处理；超时覆盖到响应体读完为止。
 */
async function withResponse(url, { timeoutMs, headers = {} }, consume) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MoRead',
        ...headers
      }
    });
    return await consume(response);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 依次尝试候选地址读取 JSON；全部失败时抛出最后一次错误。
 * 调用方负责把错误转成用户可读的提示。
 */
async function fetchJson(urls, { timeoutMs = JSON_TIMEOUT_MS, headers = {} } = {}) {
  const list = Array.isArray(urls) ? urls.filter((url) => typeof url === 'string' && url) : [];
  if (!list.length) throw new Error('没有可用的请求地址');
  let lastError = '';
  for (const url of list) {
    try {
      return await withResponse(url, { timeoutMs, headers }, async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const text = await response.text();
        if (text.length > MAX_JSON_BYTES) throw new Error('响应过大');
        return JSON.parse(text);
      });
    } catch (error) {
      lastError = describeError(error);
    }
  }
  const failure = new Error(lastError || '无法连接远端服务');
  failure.code = 'REMOTE_UNAVAILABLE';
  throw failure;
}

async function readBounded(reader, maxBytes) {
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error('文件超过大小限制，已中止下载');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * 下载到指定目录，返回 { path, size }。
 * 先写 `.part` 临时文件，成功后再改名，避免中断留下半个包被后续流程读取。
 */
async function downloadToFile(
  urls,
  { directory, fileName, maxBytes = MAX_DOWNLOAD_BYTES, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}
) {
  const list = Array.isArray(urls) ? urls.filter((url) => typeof url === 'string' && url) : [];
  if (!list.length) throw new Error('没有可用的下载地址');
  if (!directory) throw new Error('缺少下载目录');
  const target = path.join(directory, safeFileName(fileName));
  await fs.mkdir(directory, { recursive: true });

  let lastError = '';
  for (const url of list) {
    let temp = '';
    try {
      const result = await withResponse(url, { timeoutMs }, async (response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const declared = Number(response.headers.get('content-length')) || 0;
        if (declared && declared > maxBytes) throw new Error('文件超过大小限制');
        const body = response.body;
        const data = body
          ? await readBounded(body.getReader(), maxBytes)
          : Buffer.from(await response.arrayBuffer());
        if (!data.length) throw new Error('下载内容为空');
        if (data.length > maxBytes) throw new Error('文件超过大小限制');
        temp = `${target}.${crypto.randomBytes(4).toString('hex')}.part`;
        await fs.writeFile(temp, data);
        await fs.rename(temp, target);
        temp = '';
        return { path: target, size: data.length, url };
      });
      return result;
    } catch (error) {
      lastError = describeError(error);
      if (temp) await fs.rm(temp, { force: true }).catch(() => {});
    }
  }
  throw new Error(lastError || '下载失败');
}

/** 删除下载缓存里过期的旧文件（失败静默，不影响主流程）。 */
async function pruneDirectory(directory, maxAgeMs = 7 * 24 * 60 * 60 * 1000) {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const target = path.join(directory, entry.name);
      const stat = await fs.stat(target).catch(() => null);
      if (!stat) continue;
      if (now - stat.mtimeMs > maxAgeMs) await fs.rm(target, { force: true });
    }
  } catch {
    // Cache pruning is best effort.
  }
}

module.exports = {
  MAX_JSON_BYTES,
  MAX_DOWNLOAD_BYTES,
  safeFileName,
  fetchJson,
  downloadToFile,
  pruneDirectory
};
