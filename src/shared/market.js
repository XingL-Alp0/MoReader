'use strict';

/**
 * 插件 / 主题市场的纯逻辑：按 tag 约定从任意 GitHub 仓库的 Releases 里
 * 找出 `plugin-<名称>` 与 `themepack-<名称>`，挑出 ZIP 产物并拼下载地址。
 *
 * 与 update-check.js 一样只做纯计算：网络请求由主进程或 Android 适配层实现。
 * 响应可能来自第三方代理或用户自选仓库，因此所有字段都要先校验再使用。
 */

const {
  GITHUB,
  API_ROOT,
  DEFAULT_PROXY,
  SOURCE_GITHUB,
  SOURCE_GHPROXY,
  SOURCE_CUSTOM,
  normalizeSource,
  normalizeRepo,
  normalizeProxy,
  releasesApiUrl
} = require('./update-check');

/** 官方市场仓库：插件与主题包都在这里发布。 */
const OFFICIAL_REPO = 'XingL-Alp0/moread-plugin-and-themepacks';
const OFFICIAL_URL = `${GITHUB}/${OFFICIAL_REPO}/releases`;

const KIND_PLUGIN = 'plugin';
const KIND_THEMEPACK = 'themepack';

const KIND_LABELS = {
  [KIND_PLUGIN]: '插件',
  [KIND_THEMEPACK]: '主题包'
};

const TAG_PREFIX = {
  [KIND_PLUGIN]: 'plugin-',
  [KIND_THEMEPACK]: 'themepack-'
};

/** `plugin-<名称>` / `themepack-<名称>`；名称不含空白与路径分隔符。 */
const MARKET_TAG_RE = /^(plugin|themepack)-([^\s/\\?#]{1,80})$/u;

/** 版本号从 release 标题或产物名里提取（没有就留空，主题包通常没有）。 */
const VERSION_RE = /(?:^|[^\d])(\d+\.\d+\.\d+)(?![\d])/;

/** 产物名只允许安全的 ZIP 文件名（中文、空格、括号都可以，路径与保留字符不行）。 */
function isSafeAssetName(value) {
  const text = String(value || '');
  if (!text || text.length > 160) return false;
  if (!/\.zip$/i.test(text)) return false;
  if (text.startsWith('.')) return false;
  return !/[\\/\u0000-\u001f<>:"|?*]/.test(text);
}

/** 解析市场 tag；不是 plugin-/themepack- 形式时返回 null。 */
function parseMarketTag(tag) {
  const match = MARKET_TAG_RE.exec(String(tag || '').trim());
  if (!match) return null;
  return {
    kind: match[1],
    name: match[2],
    tag: match[0]
  };
}

/** 从一段文本里取版本号；没有则返回空串。 */
function extractVersion(...values) {
  for (const value of values) {
    const match = VERSION_RE.exec(String(value || ''));
    if (match) return match[1];
  }
  return '';
}

/** 把 release 正文压成一行摘要：去掉 Markdown 记号和代码围栏。 */
function summarize(text, limit = 220) {
  const plain = String(text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/^[-*+]\s+/gm, '')
    .replace(/[*_~>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > limit ? `${plain.slice(0, limit - 1)}…` : plain;
}

/**
 * 从 assets 里挑市场产物：必须是 ZIP；主题包优先 `.moread-theme.zip`。
 * 返回 { name, size } 或 null。
 */
function pickMarketAsset(assets, kind) {
  const list = Array.isArray(assets) ? assets : [];
  const zips = list
    .filter((asset) => asset && isSafeAssetName(asset.name))
    .map((asset) => ({ name: String(asset.name), size: Number(asset.size) || 0 }));
  if (!zips.length) return null;
  if (kind === KIND_THEMEPACK) {
    const themed = zips.find((asset) => /\.moread-theme\.zip$/i.test(asset.name));
    if (themed) return themed;
  }
  return zips[0];
}

/**
 * 按更新源给出 release 列表接口的候选地址（代理在前、直连兜底）。
 */
function marketApiUrls(options = {}) {
  const source = normalizeSource(options.source);
  const repo = normalizeRepo(options.repo) || OFFICIAL_REPO;
  const direct = releasesApiUrl(repo, options.perPage);
  if (source === SOURCE_GITHUB) return [direct];
  const proxyBase =
    normalizeProxy(options.proxy) || (source === SOURCE_GHPROXY ? DEFAULT_PROXY : '');
  if (!proxyBase) return [direct];
  return [...new Set([`${proxyBase}${direct}`, direct])];
}

/**
 * 拼市场产物的下载地址；tag / 产物名都做 encode，域名固定为 github.com。
 * 返回 { direct, proxied, candidates, primary } 或 null。
 */
function marketDownloadUrls(repo, tag, assetName, options = {}) {
  const parsedTag = parseMarketTag(tag);
  const targetRepo = normalizeRepo(repo) || OFFICIAL_REPO;
  if (!parsedTag || !isSafeAssetName(assetName)) return null;
  const direct = `${GITHUB}/${targetRepo}/releases/download/${encodeURIComponent(
    parsedTag.tag
  )}/${encodeURIComponent(assetName)}`;
  const source = normalizeSource(options.source);
  const proxyBase =
    options.proxy === undefined ? DEFAULT_PROXY : normalizeProxy(options.proxy);
  const proxied = proxyBase ? proxyBase + direct : direct;
  const candidates =
    source === SOURCE_GITHUB || !proxyBase ? [direct] : [...new Set([proxied, direct])];
  const primary = source === SOURCE_GITHUB ? direct : proxied || direct;
  return { direct, proxied, candidates, primary };
}

/**
 * 把一条 GitHub release 规整成市场条目；不是 plugin-/themepack- 时返回 null。
 */
function normalizeMarketRelease(release, options = {}) {
  if (!release || typeof release !== 'object' || Array.isArray(release)) return null;
  const parsed = parseMarketTag(release.tag_name);
  if (!parsed) return null;
  const repo = normalizeRepo(options.repo) || OFFICIAL_REPO;
  const asset = pickMarketAsset(release.assets, parsed.kind);
  if (!asset) return null;
  const urls = marketDownloadUrls(repo, parsed.tag, asset.name, options);
  if (!urls) return null;
  const title = String(release.name || '').trim() || parsed.name;
  return {
    ok: true,
    id: parsed.tag,
    kind: parsed.kind,
    kindLabel: KIND_LABELS[parsed.kind] || '扩展',
    name: parsed.name,
    title,
    tag: parsed.tag,
    version: extractVersion(release.name, asset.name, parsed.name),
    description: summarize(release.body),
    notes: String(release.body || '').slice(0, 1200),
    publishedAt: String(release.published_at || release.created_at || ''),
    prerelease: Boolean(release.prerelease),
    assetName: asset.name,
    assetSize: asset.size,
    downloadUrl: urls.primary,
    downloadUrlGithub: urls.direct,
    downloadUrlProxy: urls.proxied,
    pageUrl: `${GITHUB}/${repo}/releases/tag/${encodeURIComponent(parsed.tag)}`,
    repo
  };
}

/**
 * 把 release 列表规整成市场条目列表（保持接口顺序，按 tag 去重）。
 * 返回 { ok, items, skipped }；skipped 是没有市场 tag 或没有 ZIP 的条目数。
 */
function normalizeMarketList(releases, options = {}) {
  if (!Array.isArray(releases)) {
    return { ok: false, items: [], skipped: 0, error: '市场返回的数据无法识别' };
  }
  const items = [];
  const seen = new Set();
  let skipped = 0;
  for (const release of releases) {
    const item = normalizeMarketRelease(release, options);
    if (!item) {
      skipped += 1;
      continue;
    }
    if (seen.has(item.tag)) {
      skipped += 1;
      continue;
    }
    seen.add(item.tag);
    items.push(item);
  }
  return { ok: true, items, skipped };
}

/** 官方仓库地址（UI 展示与“打开发布页”用）。 */
function repoUrl(repo) {
  return `${GITHUB}/${normalizeRepo(repo) || OFFICIAL_REPO}`;
}

module.exports = {
  OFFICIAL_REPO,
  OFFICIAL_URL,
  KIND_PLUGIN,
  KIND_THEMEPACK,
  KIND_LABELS,
  TAG_PREFIX,
  isSafeAssetName,
  parseMarketTag,
  pickMarketAsset,
  marketApiUrls,
  marketDownloadUrls,
  normalizeMarketRelease,
  normalizeMarketList,
  summarize,
  extractVersion,
  repoUrl,
  API_ROOT,
  SOURCE_GHPROXY,
  SOURCE_CUSTOM
};
