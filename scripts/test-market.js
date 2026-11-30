'use strict';

/**
 * 插件 / 主题市场纯逻辑的单测：tag 解析、产物挑选、地址编码与列表归一化。
 * Run with: node scripts/test-market.js
 */

const assert = require('node:assert/strict');
const {
  OFFICIAL_REPO,
  parseMarketTag,
  isSafeAssetName,
  pickMarketAsset,
  marketApiUrls,
  marketDownloadUrls,
  normalizeMarketRelease,
  normalizeMarketList,
  summarize,
  extractVersion
} = require('../src/shared/market');

// 1. tag 解析：只认 plugin- / themepack-，名称里不允许路径与空白
assert.deepEqual(parseMarketTag('plugin-moread-sample'), {
  kind: 'plugin',
  name: 'moread-sample',
  tag: 'plugin-moread-sample'
});
assert.deepEqual(parseMarketTag('themepack-青瓷烟雨'), {
  kind: 'themepack',
  name: '青瓷烟雨',
  tag: 'themepack-青瓷烟雨'
});
assert.equal(parseMarketTag('v1.2.3'), null);
assert.equal(parseMarketTag('plugin-../evil'), null);
assert.equal(parseMarketTag('plugin-a/b'), null);
assert.equal(parseMarketTag('plugin-a b'), null);
assert.equal(parseMarketTag('plugin-'), null);
assert.equal(parseMarketTag(''), null);
assert.equal(parseMarketTag(null), null);

// 2. 产物名：只接受 ZIP，拒绝路径与保留字符
assert.equal(isSafeAssetName('moread-office-1.1.0.zip'), true);
assert.equal(isSafeAssetName('青瓷烟雨.moread-theme.zip'), true);
assert.equal(isSafeAssetName('../evil.zip'), false);
assert.equal(isSafeAssetName('nested/evil.zip'), false);
assert.equal(isSafeAssetName('evil.exe'), false);
assert.equal(isSafeAssetName('.hidden.zip'), false);
assert.equal(isSafeAssetName('bad|name.zip'), false);

// 3. 主题包优先 .moread-theme.zip，插件取第一个 ZIP
assert.equal(
  pickMarketAsset(
    [
      { name: 'readme.txt', size: 1 },
      { name: 'pack.zip', size: 2 },
      { name: 'pack.moread-theme.zip', size: 3 }
    ],
    'themepack'
  ).name,
  'pack.moread-theme.zip'
);
assert.equal(
  pickMarketAsset([{ name: 'a.zip', size: 1 }, { name: 'b.zip', size: 2 }], 'plugin').name,
  'a.zip'
);
assert.equal(pickMarketAsset([{ name: 'x.exe' }], 'plugin'), null);
assert.equal(pickMarketAsset([], 'plugin'), null);

// 4. 列表接口：直连源只有一条，加速源代理在前
const directApi = marketApiUrls({ repo: OFFICIAL_REPO, source: 'github' });
assert.equal(directApi.length, 1);
assert.ok(directApi[0].startsWith('https://api.github.com/repos/'));
assert.ok(directApi[0].includes(`/repos/${OFFICIAL_REPO}/releases?per_page=100`));

const proxiedApi = marketApiUrls({ source: 'ghproxy', repo: OFFICIAL_REPO });
assert.equal(proxiedApi.length, 2);
assert.ok(proxiedApi[0].startsWith('https://gh-proxy.com/'));
assert.equal(proxiedApi[1], directApi[0]);

// 5. 下载地址自己拼：中文 tag 与产物名要 encode，域名固定
const urls = marketDownloadUrls(OFFICIAL_REPO, 'themepack-青瓷烟雨', '青瓷 烟雨.zip', {
  source: 'github'
});
assert.ok(urls.direct.startsWith(`https://github.com/${OFFICIAL_REPO}/releases/download/`));
assert.ok(urls.direct.includes(encodeURIComponent('themepack-青瓷烟雨')));
assert.ok(urls.direct.includes(encodeURIComponent('青瓷 烟雨.zip')));
assert.equal(urls.candidates.length, 1);
assert.equal(
  marketDownloadUrls(OFFICIAL_REPO, 'plugin-moread-sample', '../evil.zip', { source: 'github' }),
  null
);
assert.equal(
  marketDownloadUrls(OFFICIAL_REPO, 'v1.2.3', 'a.zip', { source: 'github' }),
  null
);
const proxied = marketDownloadUrls(OFFICIAL_REPO, 'plugin-a', 'a.zip', { source: 'ghproxy' });
assert.equal(proxied.candidates.length, 2);
assert.equal(proxied.candidates[0], `https://gh-proxy.com/${proxied.direct}`);

// 6. 单条 release 归一化
const release = {
  tag_name: 'plugin-moread-office',
  name: 'moread-office 1.1.0',
  body: 'Office format tools for MoRead:\n\n- Import Word `.docx` as Markdown',
  published_at: '2026-11-30T10:37:34Z',
  prerelease: false,
  assets: [
    { name: 'moread-office-1.1.0.zip', size: 3298 },
    { name: 'moread-office-1.1.0.zip.sig', size: 10 }
  ]
};
const item = normalizeMarketRelease(release, { repo: OFFICIAL_REPO, source: 'ghproxy' });
assert.equal(item.kind, 'plugin');
assert.equal(item.name, 'moread-office');
assert.equal(item.title, 'moread-office 1.1.0');
assert.equal(item.version, '1.1.0');
assert.equal(item.assetName, 'moread-office-1.1.0.zip');
assert.equal(item.assetSize, 3298);
assert.ok(item.downloadUrl.startsWith('https://gh-proxy.com/https://github.com/'));
assert.ok(item.pageUrl.startsWith(`https://github.com/${OFFICIAL_REPO}/releases/tag/`));
assert.ok(item.description.includes('Office format tools'));
assert.equal(item.notes.startsWith('Office format tools'), true);

// 7. 不符合 tag 约定或没有 ZIP 的发布被忽略，并按 tag 去重
const list = normalizeMarketList(
  [
    release,
    { ...release, tag_name: 'plugin-moread-office' },
    { ...release, tag_name: 'v1.2.3' },
    { ...release, tag_name: 'plugin-no-asset', assets: [{ name: 'readme.txt' }] },
    {
      ...release,
      tag_name: 'themepack-青瓷烟雨',
      name: '青瓷 · 烟雨',
      assets: [{ name: 'qingci-yanyu.moread-theme.zip', size: 31600 }]
    }
  ],
  { repo: OFFICIAL_REPO, source: 'ghproxy' }
);
assert.equal(list.ok, true);
assert.equal(list.items.length, 2);
assert.equal(list.skipped, 3);
assert.equal(list.items[1].kind, 'themepack');
assert.equal(list.items[1].assetName, 'qingci-yanyu.moread-theme.zip');

// 8. 摘要去掉 Markdown；版本号可从标题 / 产物名提取
assert.equal(summarize('# 标题\n\n- **加粗** 与 `code`'), '标题 加粗 与 code');
assert.equal(extractVersion('moread-en 1.0.0', 'moread-en-1.0.0.zip'), '1.0.0');
assert.equal(extractVersion('青瓷 · 烟雨', 'qingci-yanyu.moread-theme.zip'), '');
assert.equal(normalizeMarketList(null).ok, false);
assert.equal(normalizeMarketRelease(null), null);

console.log('market tests passed');
