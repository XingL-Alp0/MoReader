'use strict';

/**
 * 检查更新的纯逻辑：解析 tag、比较版本、挑选本平台产物、拼下载地址。
 *
 * 主进程（桌面）与渲染进程（Android）共用同一套判定，避免两端行为不一致。
 * 这里只做纯计算，不发起任何网络请求；真正的 HTTP 由各平台自己实现。
 *
 * 更新源有三种：
 *   - github ：只走 api.github.com 直连；
 *   - ghproxy：先走公共 gh-proxy 加速，失败再直连（旧版行为，默认值）；
 *   - custom ：用户自建代理 + 自选仓库（镜像 / fork），代理留空时直接访问。
 * 所有仓库、代理与产物名都先校验再拼地址，不直接使用响应里的 URL。
 */

const REPO = 'XingL-Alp0/MoReader';
const GITHUB = 'https://github.com';
const API_ROOT = 'https://api.github.com';
const DEFAULT_PROXY = 'https://gh-proxy.com/';

/** 兼容旧名字：默认加速前缀。 */
const PROXY = DEFAULT_PROXY;

/** GitHub Releases 的 latest 接口：不含草稿与预发布。 */
const API_URL = `${API_ROOT}/repos/${REPO}/releases/latest`;

/** tag 只接受 v1.2.3 这种形式，其余一律视为不可信。 */
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;

/** 产物名只允许这些字符，避免把响应里的字符串拼进 URL。 */
const ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;

const SOURCE_GITHUB = 'github';
const SOURCE_GHPROXY = 'ghproxy';
const SOURCE_CUSTOM = 'custom';

/** UI 直接展示的更新源顺序与文案。 */
const UPDATE_SOURCES = [
  {
    id: SOURCE_GHPROXY,
    label: 'gh-proxy 加速',
    hint: '国内可用；加速失败自动改直连'
  },
  {
    id: SOURCE_GITHUB,
    label: 'GitHub 源',
    hint: '直接访问 api.github.com，不走代理'
  },
  {
    id: SOURCE_CUSTOM,
    label: '自定义源',
    hint: '自建代理或镜像仓库'
  }
];

const SOURCE_IDS = new Set(UPDATE_SOURCES.map((source) => source.id));

/** 把任意输入收敛成已知的更新源 id；未知值回落到 gh-proxy。 */
function normalizeSource(value) {
  const id = String(value || '').trim().toLowerCase();
  return SOURCE_IDS.has(id) ? id : SOURCE_GHPROXY;
}

/**
 * 校验并规整仓库标识：接受 `owner/repo`、`https://github.com/owner/repo`、
 * `github.com/owner/repo`、`owner/repo.git`；不合法时返回空串。
 */
function normalizeRepo(value) {
  let text = String(value || '').trim();
  if (!text) return '';
  const match = text.match(/github\.com[/:]+([^/\s]+)\/([^/\s#?]+)/i);
  if (match) text = `${match[1]}/${match[2]}`;
  text = text.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = text.split('/');
  if (parts.length !== 2) return '';
  const validPart = (part) => /^[A-Za-z0-9._-]{1,100}$/.test(part);
  if (!parts.every(validPart)) return '';
  if (parts.some((part) => part === '.' || part === '..')) return '';
  return `${parts[0]}/${parts[1]}`;
}

/**
 * 校验并规整代理前缀：接受 `gh-proxy.com`、`https://gh-proxy.com/`；
 * 只保留 origin + 路径前缀，丢弃查询串与账号信息；不合法时返回空串。
 */
function normalizeProxy(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
    const url = new URL(withScheme);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    if (url.username || url.password) return '';
    const pathname = url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`;
    return `${url.origin}${pathname}`;
  } catch {
    return '';
  }
}

/** 某个仓库的 latest 接口直连地址。 */
function releaseApiUrl(repo) {
  return `${API_ROOT}/repos/${normalizeRepo(repo) || REPO}/releases/latest`;
}

/** 某个仓库的 release 列表接口直连地址。 */
function releasesApiUrl(repo, perPage = 100) {
  const size = Math.max(1, Math.min(100, Number(perPage) || 100));
  return `${API_ROOT}/repos/${normalizeRepo(repo) || REPO}/releases?per_page=${size}`;
}

/**
 * 按更新源给出要依次尝试的接口地址（去重后返回）。
 * 代理地址在前、直连兜底在后；直连源只有一条。
 */
function apiCandidates(options = {}) {
  const source = normalizeSource(options.source);
  const repo = normalizeRepo(options.repo) || REPO;
  const direct = releaseApiUrl(repo);
  if (source === SOURCE_GITHUB) return [direct];
  const proxyBase =
    normalizeProxy(options.proxy) || (source === SOURCE_GHPROXY ? DEFAULT_PROXY : '');
  if (!proxyBase) return [direct];
  return [...new Set([`${proxyBase}${direct}`, direct])];
}

/** 把 tag 解析成 [major, minor, patch]；非法返回 null。 */
function parseTag(tag) {
  const match = TAG_RE.exec(String(tag || '').trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * 比较两个点分版本号：a > b 返回 1，相等返回 0，a < b 返回 -1。
 * 只比较前三位，缺位补 0；无法解析的部分忽略。
 */
function compareVersions(a, b) {
  const left = String(a || '').match(/\d+/g) || [];
  const right = String(b || '').match(/\d+/g) || [];
  for (let index = 0; index < 3; index += 1) {
    const l = Number(left[index] || 0);
    const r = Number(right[index] || 0);
    if (l !== r) return l > r ? 1 : -1;
  }
  return 0;
}

/** 本平台安装包的文件名规则；未发布该平台时返回 null。 */
function assetPattern(platform) {
  if (platform === 'android') return /^MoRead-Android-[\w.-]*\.apk$/i;
  if (platform === 'win32') return /^MoRead-Setup-[\w.-]*\.exe$/i;
  return null;
}

/**
 * 从 release 的 assets 里挑本平台的安装包。
 * 优先选文件名里带本次版本号的（历史 release 可能挂多份）。
 */
function pickAsset(assets, platform, latestVersion) {
  const pattern = assetPattern(platform);
  if (!pattern) return null;
  const list = Array.isArray(assets) ? assets : [];
  const matches = list.filter((asset) => asset && pattern.test(String(asset.name || '')));
  if (!matches.length) return null;
  const versioned = latestVersion
    ? matches.find((asset) => String(asset.name).includes(latestVersion))
    : null;
  const chosen = versioned || matches[0];
  return { name: String(chosen.name), size: Number(chosen.size) || 0 };
}

/**
 * 自己拼下载地址，不直接采用响应里的 browser_download_url：
 * 只用经过校验的 tag、仓库与产物名，域名固定，proxy 只做前缀。
 */
function buildDownloadUrls(tag, name, options = {}) {
  if (!ASSET_NAME_RE.test(String(name || '')) || !parseTag(tag)) return null;
  const repo = normalizeRepo(options.repo) || REPO;
  const proxyBase =
    options.proxy === undefined ? DEFAULT_PROXY : normalizeProxy(options.proxy);
  const direct = `${GITHUB}/${repo}/releases/download/${tag}/${name}`;
  return { direct, proxied: proxyBase ? proxyBase + direct : direct };
}

/** 按更新源决定主下载地址：直连源给 GitHub，其余优先代理。 */
function primaryDownloadUrl(urls, source) {
  if (!urls) return '';
  const id = normalizeSource(source);
  if (id === SOURCE_GITHUB) return urls.direct;
  return urls.proxied || urls.direct;
}

/**
 * 把 GitHub release 响应规整成 UI 需要的结构。
 * 响应可能来自第三方代理，因此所有字段都做校验后再用。
 */
function normalizeRelease(release, currentVersion, platform, options = {}) {
  const current = String(currentVersion || '0.0.0');
  const source = normalizeSource(options.source);
  const repo = normalizeRepo(options.repo) || REPO;
  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    return {
      ok: false,
      error: '更新服务返回的数据无法识别',
      currentVersion: current,
      source,
      repo
    };
  }

  const tag = String(release.tag_name || '').trim();
  const parsed = parseTag(tag);
  if (!parsed) {
    return { ok: false, error: '更新服务返回的版本号无法识别', currentVersion: current, source, repo };
  }

  const latestVersion = parsed.join('.');
  const updateAvailable = compareVersions(latestVersion, current) > 0;
  const asset = pickAsset(release.assets, platform, latestVersion);
  const urls = asset ? buildDownloadUrls(tag, asset.name, options) : null;

  return {
    ok: true,
    currentVersion: current,
    latestVersion,
    latestTag: tag,
    updateAvailable,
    assetName: asset ? asset.name : '',
    assetSize: asset ? asset.size : 0,
    // 主地址按所选更新源给出；两条都保留，UI 可以兜底。
    downloadUrl: primaryDownloadUrl(urls, source),
    downloadUrlGithub: urls ? urls.direct : '',
    downloadUrlProxy: urls ? urls.proxied : '',
    downloadUrlDirect: urls ? urls.direct : '',
    pageUrl: `${GITHUB}/${repo}/releases/tag/${tag}`,
    publishedAt: String(release.published_at || ''),
    notes: String(release.body || '').slice(0, 600),
    repo,
    source
  };
}

module.exports = {
  REPO,
  GITHUB,
  API_ROOT,
  API_URL,
  PROXY,
  DEFAULT_PROXY,
  SOURCE_GITHUB,
  SOURCE_GHPROXY,
  SOURCE_CUSTOM,
  UPDATE_SOURCES,
  normalizeSource,
  normalizeRepo,
  normalizeProxy,
  releaseApiUrl,
  releasesApiUrl,
  apiCandidates,
  parseTag,
  compareVersions,
  pickAsset,
  buildDownloadUrls,
  primaryDownloadUrl,
  normalizeRelease
};
