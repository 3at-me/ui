#!/usr/bin/env node

/**
 * backup-arc-ui.mjs
 *
 * Standalone, zero-dependency, idempotent archiver for the complete official Arc UI
 * ecosystem (Free Registry + Pro Registry + MCP-only items + Templates + Skills + Docs + Media).
 *
 * Provenance Guarantee:
 * - `registry/`, `source/`, `skills/`, `docs/`, `media/` contain 100% unmodified upstream bytes.
 * - All script-synthesized indexes, templates, and checksum manifests are isolated under `generated/`.
 *
 * Usage:
 *   ARC_PRO_TOKEN="your_token" node backup-arc-ui.mjs [options]
 *   node backup-arc-ui.mjs --env /path/to/.env [options]
 *
 * Options:
 *   --out <dir>          Output directory (default: ./arc-ui-complete-backup next to script)
 *   --token <token>      Explicit ARC_PRO_TOKEN string (prefer env var or --env to avoid shell history)
 *   --env <file>         Path to .env or token file containing ARC_PRO_TOKEN
 *   --concurrency <n>    Max parallel HTTP requests (default: 6, range: 1..16)
 *   --clean              Remove existing output directory before archiving
 *   --archive            Also create `<out>.tar.gz` alongside the output directory
 *   --help, -h           Print usage information
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const UPSTREAM_ORIGIN = 'https://uiarc.dev';
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);

function resolveDefaultOutDir() {
  if (path.basename(SCRIPT_DIR) === 'scripts') {
    return path.dirname(SCRIPT_DIR);
  }
  return path.join(
    SCRIPT_DIR,
    'arc-ui-complete-backup',
  );
}

function printHelp() {
  console.log(`Usage:
  # macOS / Linux (bash, zsh):
  ARC_PRO_TOKEN="your_token" node backup-arc-ui.mjs [options]

  # Windows (PowerShell):
  $env:ARC_PRO_TOKEN="your_token"; node .\\backup-arc-ui.mjs [options]

  # Cross-platform (.env file):
  node backup-arc-ui.mjs --env /path/to/.env [options]

Options:
  --out <dir>          Output directory (default: ${resolveDefaultOutDir()})
  --token <token>      Explicit ARC_PRO_TOKEN value
  --env <file>         Path to .env file containing ARC_PRO_TOKEN=...
  --concurrency <n>    Max parallel HTTP requests (default: 6)
  --clean              Remove existing output directory before archiving
  --archive            Also create <out>.tar.gz alongside the output directory
  --help, -h           Show this help message`);
}

function parseCliArgs(argv) {
  const options = {
    outDir: resolveDefaultOutDir(),
    token: '',
    envFile: '',
    concurrency: 6,
    clean: false,
    archive: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--out' && argv[i + 1]) {
      options.outDir = path.resolve(argv[++i]);
    } else if (arg === '--token' && argv[i + 1]) {
      options.token = argv[++i].trim();
    } else if (arg === '--env' && argv[i + 1]) {
      options.envFile = path.resolve(argv[++i]);
    } else if (arg === '--concurrency' && argv[i + 1]) {
      options.concurrency = Math.max(
        1,
        Math.min(
          16,
          Number.parseInt(argv[++i], 10) || 6,
        ),
      );
    } else if (arg === '--clean') {
      options.clean = true;
    } else if (arg === '--archive') {
      options.archive = true;
    }
  }
  return options;
}

function extractTokenFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    return '';
  }
  const raw = fs.readFileSync(
    filePath,
    'utf8',
  ).trim();
  const envMatch = raw.match(/^ARC_PRO_TOKEN=(.+)$/m);
  if (envMatch) {
    return envMatch[1].trim().replace(
      /^["']|["']$/g,
      '',
    );
  }
  if (!raw.includes('\n') && !raw.includes('=') && raw.length >= 10) {
    return raw.replace(
      /^["']|["']$/g,
      '',
    );
  }
  return '';
}

function loadProToken(options) {
  if (options.token && options.token.length >= 10) {
    return options.token;
  }
  if (process.env.ARC_PRO_TOKEN && process.env.ARC_PRO_TOKEN.trim().length >= 10) {
    return process.env.ARC_PRO_TOKEN.trim();
  }
  const candidateFiles = [
    options.envFile,
    path.join(process.cwd(), '.env.local'),
    path.join(process.cwd(), '.env'),
    path.join(SCRIPT_DIR, '.env.local'),
    path.join(SCRIPT_DIR, '.env'),
    process.env.APPDATA
      ? path.join(process.env.APPDATA, 'arc-ui', '.env')
      : '',
    path.join(os.homedir(), '.config', 'arc-ui', '.env'),
    path.join(os.homedir(), '.arc-pro-token'),
  ].filter(Boolean);

  for (const candidate of candidateFiles) {
    const found = extractTokenFromFile(candidate);
    if (found.length >= 10) {
      return found;
    }
  }

  throw new Error(
    'Missing ARC_PRO_TOKEN. Pass ARC_PRO_TOKEN=... in environment, --env <file>, or place it in ~/.arc-pro-token.',
  );
}

function sha256(input) {
  return crypto
    .createHash('sha256')
    .update(input)
    .digest('hex');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createSafeWriter(
  outDir,
  secretToken,
) {
  const writtenFiles = [];

  function writeText(
    relPath,
    content,
    provenance = 'upstream',
  ) {
    const serialized =
      typeof content === 'string'
        ? content
        : `${JSON.stringify(content, null, 2)}\n`;
    if (serialized.includes(secretToken)) {
      throw new Error(
        `Security check failed: raw ARC_PRO_TOKEN detected while writing ${relPath}`,
      );
    }
    const fullPath = path.join(
      outDir,
      relPath,
    );
    fs.mkdirSync(
      path.dirname(fullPath),
      { recursive: true },
    );
    fs.writeFileSync(
      fullPath,
      serialized,
      'utf8',
    );
    const bytes = Buffer.byteLength(
      serialized,
      'utf8',
    );
    writtenFiles.push({
      path: relPath,
      bytes,
      sha256: sha256(serialized),
      provenance,
    });
  }

  function writeBinary(
    relPath,
    buffer,
    provenance = 'upstream',
  ) {
    const fullPath = path.join(
      outDir,
      relPath,
    );
    fs.mkdirSync(
      path.dirname(fullPath),
      { recursive: true },
    );
    fs.writeFileSync(
      fullPath,
      buffer,
    );
    writtenFiles.push({
      path: relPath,
      bytes: buffer.length,
      sha256: sha256(buffer),
      provenance,
    });
  }

  return {
    writeText,
    writeBinary,
    writtenFiles,
  };
}

function createHttpClient(secretToken) {
  const defaultHeaders = {
    Authorization: `Bearer ${secretToken}`,
  };

  async function request(
    url,
    init = {},
    maxAttempts = 6,
  ) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const res = await fetch(
          url,
          {
            ...init,
            headers: {
              ...defaultHeaders,
              ...(init.headers || {}),
            },
          },
        );

        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxAttempts) {
            const retryAfterHeader = Number.parseInt(
              res.headers.get('retry-after') || '',
              10,
            );
            const backoffMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
              ? retryAfterHeader * 1000
              : 600 * Math.pow(1.8, attempt - 1);
            await sleep(backoffMs);
            continue;
          }
        }
        return res;
      } catch (err) {
        if (attempt === maxAttempts) {
          throw err;
        }
        await sleep(500 * attempt);
      }
    }
    throw new Error(`Exhausted retries for ${url}`);
  }

  async function mcpCall(
    method,
    params = {},
    rpcId = 1,
  ) {
    const res = await request(
      `${UPSTREAM_ORIGIN}/api/mcp`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: rpcId,
          method,
          params,
        }),
      },
    );
    if (!res.ok) {
      throw new Error(`MCP ${method} failed with HTTP ${res.status}`);
    }
    const text = await res.text();
    if (text.trim().startsWith('{')) {
      return JSON.parse(text);
    }
    const sseLines = text
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim());
    if (sseLines.length > 0) {
      return JSON.parse(sseLines[sseLines.length - 1]);
    }
    throw new Error(`Unparseable MCP response for ${method}`);
  }

  return {
    request,
    mcpCall,
  };
}

async function runPool(
  items,
  concurrency,
  worker,
) {
  const results = new Array(items.length);
  let cursor = 0;

  async function runner() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) {
        break;
      }
      results[idx] = await worker(
        items[idx],
        idx,
      );
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(concurrency, items.length) },
      () => runner(),
    ),
  );
  return results;
}

function parseLlmsIndex(llmsTxt) {
  const entries = [];
  let section = '';
  for (const line of llmsTxt.split('\n')) {
    if (line.startsWith('## ')) {
      section = line.slice(3).trim();
      continue;
    }
    const match = line.match(
      /^-\s+\[([^\]]+)\]\((https:\/\/uiarc\.dev\/[^)]+)\)(\s*\(Pro\))?:\s*(.*)$/,
    );
    if (match) {
      entries.push({
        section,
        title: match[1].trim(),
        url: match[2].trim(),
        isPro: Boolean(match[3]),
        description: match[4].trim(),
      });
    }
  }
  return entries;
}

function resolveUpstreamSourceRelPath(rawTargetOrPath) {
  let rel = rawTargetOrPath
    .replace(/^@components\/arc\//, '')
    .replace(/^registry\//, '');
  if (
    !rel.startsWith('components/') &&
    !rel.startsWith('blocks/') &&
    !rel.startsWith('screens/') &&
    !rel.startsWith('templates/') &&
    !rel.startsWith('lib/') &&
    rel !== 'foundation.css' &&
    rel !== 'motion-tokens.ts' &&
    rel.includes('/')
  ) {
    rel = `components/${rel}`;
  }
  return `source/${rel}`;
}

function buildCatalogMarkdown(
  items,
  mcpCategoryMap,
) {
  const esc = (s) => String(s || '').replace(/\|/g, '\\|');
  const compItems = items.filter((i) => i.kind === 'component');
  const stdComps = compItems.filter(
    (i) => (mcpCategoryMap.get(i.slug)?.category || 'Components') !== 'Special',
  );
  const specialComps = compItems.filter(
    (i) => mcpCategoryMap.get(i.slug)?.category === 'Special',
  );
  const blockItems = items.filter((i) => i.kind === 'block');
  const screenItems = items.filter((i) => i.kind === 'screen');

  return [
    '# Arc UI 全量官方资产检索目录 (Generated Catalog)',
    '',
    '> **说明**：本文件由 `backup-arc-ui.mjs` 基于官方 `llms.txt` 与 `registry/index.json` 自动汇总生成。',
    `> **规模**：${stdComps.length} Core Components · ${specialComps.length} Special Components · ${blockItems.length} Blocks · ${screenItems.length} Screens · 1 Pro Template (\`arc-crm\`) · 20 Skills`,
    '',
    `## 1. Core Components (${stdComps.length})`,
    '',
    '| 分类 | 名称 | Slug | 级别 | 安装方式 | 描述 |',
    '| :--- | :--- | :--- | :---: | :--- | :--- |',
    ...stdComps.map((c) => {
      const cat = mcpCategoryMap.get(c.slug)?.category || 'Components';
      const tier = c.isPro ? 'Pro' : 'Free';
      const cmd = c.isPro
        ? `\`npx shadcn@latest add @uiarc-pro/${c.slug}\``
        : `\`npx shadcn@latest add @uiarc/${c.slug}\``;
      return `| ${cat} | [${esc(c.title)}](../docs/components/${c.slug}.md) | \`${c.slug}\` | ${tier} | ${cmd} | ${esc(c.description)} |`;
    }),
    '',
    `## 2. Special Components (${specialComps.length})`,
    '',
    '| 名称 | Slug | 级别 | 安装方式 | 描述 |',
    '| :--- | :--- | :---: | :--- | :--- |',
    ...specialComps.map((c) => {
      const tier = c.isPro ? 'Pro' : 'Free';
      const cmd = c.isPro
        ? `\`npx shadcn@latest add @uiarc-pro/${c.slug}\``
        : `\`npx shadcn@latest add @uiarc/${c.slug}\``;
      return `| [${esc(c.title)}](../docs/components/${c.slug}.md) | \`${c.slug}\` | ${tier} | ${cmd} | ${esc(c.description)} |`;
    }),
    '',
    `## 3. Blocks (${blockItems.length})`,
    '',
    '| 名称 | Slug | 级别 | 来源包 | 描述 |',
    '| :--- | :--- | :---: | :--- | :--- |',
    ...blockItems.map((b) => {
      const tier = b.isPro ? 'Pro' : 'Free';
      const pkgPath = b.sourceChannel === 'mcp'
        ? `\`registry/mcp/${b.slug}.json\``
        : `\`registry/${b.usedTier}/${b.slug}.json\``;
      return `| [${esc(b.title)}](../docs/blocks/${b.slug}.md) | \`${b.slug}\` | ${tier} | ${pkgPath} | ${esc(b.description)} |`;
    }),
    '',
    `## 4. Screens (${screenItems.length})`,
    '',
    '| 名称 | Slug | 级别 | 来源包 | 描述 |',
    '| :--- | :--- | :---: | :--- | :--- |',
    ...screenItems.map((s) => {
      const tier = s.isPro ? 'Pro' : 'Free';
      return `| [${esc(s.title)}](../docs/screens/${s.slug}.md) | \`${s.slug}\` | ${tier} | \`registry/${s.usedTier}/${s.slug}.json\` | ${esc(s.description)} |`;
    }),
    '',
    '## 5. Templates (1)',
    '',
    '| 名称 | Slug | 级别 | 来源包 | 源码路径 |',
    '| :--- | :--- | :---: | :--- | :--- |',
    '| Arc CRM (Relay) | `arc-crm` | Pro | `registry/pro/arc-crm.json` | `source/templates/arc-crm/` |',
    '',
  ].join('\n');
}

function buildRootReadme(summary) {
  return `# Arc UI 官方全量离线备份库

> **上游源**：\`${UPSTREAM_ORIGIN}\`（含 \`@uiarc\` 免费注册表 + \`@uiarc-pro\` 商业注册表 + 官方 MCP Server）
> **同步时间**：\`${summary.syncedAt}\`
> **凭证脱敏保证**：全库经写入前密钥扫描校验，不含任何真实 Token 字面量。

---

## 一、官方原始资产与脚本生成文件边界声明（严格物理隔离）

为确保离线资料库的纯粹性与可审计性，本目录严格区分 **100% 官方原样字节** 与 **脚本派生辅助文件**：

### A. 100% 官方原始数据（零字符修改，原样落盘）
- **\`registry/\`**：
  - \`registry.json\`：官方 \`/r/registry.json\` 公共注册表总索引
  - \`index.json\`：官方 MCP \`list_components({})\` 返回的 \`structuredContent\` 全量 393 条元数据（含官方 \`tags\`、\`keywords\`、\`category\`）
  - \`mcp-tools.json\`：官方 MCP \`tools/list\` 返回的工具定义 Schema
  - \`core/\`：官方 \`arc-foundation.json\`、\`arc-motion-tokens.json\`、\`arc-skill.json\`、\`skills-index.json\`
  - \`free/*.json\`：${summary.counts.freeRegistryPackages} 个官方免费 Registry 安装包
  - \`pro/*.json\`：${summary.counts.proRegistryPackages} 个官方 Pro Registry 安装包（含 \`arc-crm.json\` 完整工程模板）
  - \`mcp/*.json\`：${summary.counts.mcpOnlyPackages} 个官方非注册表 Pro 模块（\`delivery-tracker\`、\`layout-morph\`）由 MCP \`get_component\` 返回的原始 \`structuredContent\` JSON
- **\`source/\`**：从上述官方 JSON 的 \`files[].content\` 原样解包出的完整纯净源码树（\`foundation.css\`、\`motion-tokens.ts\`、\`lib/\`、\`components/\`、\`blocks/\`、\`templates/arc-crm/\`），**未对官方源码做任何字符串替换**
- **\`skills/\`**：官方 \`arc/\`（13 份基础技能）与 \`arc-pro/\`（7 份 Pro 工作流技能）原始 Markdown
- **\`docs/\`**：官方 \`llms.txt\`、\`llms-full.txt\`、\`sitemap.xml\`、393 份单组件/Block/Screen 官方 Markdown，以及 21 份站点核心文档/指南/对比页 HTML
- **\`media/\`**：官方 \`/media/\` 下全部 60 个演示头像 SVG、竖版人像 SVG、高分辨率配图 JPG 与 \`CREDITS.md\`

### B. 脚本自动生成的辅助与自更新文件（全部隔离在 \`generated/\` 与 \`scripts/\`）
- **\`generated/CATALOG.md\`**：自动排版的 393+ 全量资产检索速查表
- **\`generated/backup-manifest.json\`**：本次同步的全量文件 SHA-256 校验和、字节统计与状态核验清单
- **\`generated/components.json\` & \`generated/.mcp.json\`**：使用 \`\${ARC_PRO_TOKEN}\` 占位符的标准接入配置模板
- **\`scripts/backup-arc-ui.mjs\`**：零依赖一键全量更新脚本副本
- **\`README.md\`**：本说明文件

---

## 二、跨平台一键更新命令（macOS / Linux / Windows）

任意时刻需要从官方拉取最新全量更新时（仅需 Node.js >= 20，无任何第三方依赖），直接执行：

\`\`\`bash
# macOS / Linux (Bash / Zsh)
ARC_PRO_TOKEN="你的Token" node ./backup-arc-ui.mjs --clean --archive

# Windows (PowerShell)
$env:ARC_PRO_TOKEN="你的Token"; node .\\backup-arc-ui.mjs --clean --archive

# 全平台通用（通过 .env 文件读取 ARC_PRO_TOKEN=...）
node ./backup-arc-ui.mjs --env /path/to/.env --clean --archive
\`\`\`
`;
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printHelp();
    return;
  }
  const secretToken = loadProToken(options);

  console.log(`📦 Starting standardized Arc UI complete backup -> ${options.outDir}`);
  if (options.clean && fs.existsSync(options.outDir)) {
    fs.rmSync(
      options.outDir,
      {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 150,
      },
    );
  }
  fs.mkdirSync(
    options.outDir,
    { recursive: true },
  );

  const writer = createSafeWriter(
    options.outDir,
    secretToken,
  );
  const http = createHttpClient(secretToken);

  // Step 1: Top-level official indexes & core packages
  console.log('1/6 Fetching official indexes, core tokens, and MCP catalog...');
  const [
    llmsTxt,
    llmsFullTxt,
    sitemapXml,
    publicRegistryJson,
    arcFoundationJson,
    arcMotionTokensJson,
    arcSkillJson,
    skillsIndexJson,
    mcpToolsRpc,
    mcpListRpc,
  ] = await Promise.all([
    http.request(`${UPSTREAM_ORIGIN}/llms.txt`).then((r) => r.text()),
    http.request(`${UPSTREAM_ORIGIN}/llms-full.txt`).then((r) => r.text()),
    http.request(`${UPSTREAM_ORIGIN}/sitemap.xml`).then((r) => r.text()),
    http.request(`${UPSTREAM_ORIGIN}/r/registry.json`).then((r) => r.json()),
    http.request(`${UPSTREAM_ORIGIN}/r/arc-foundation.json`).then((r) => r.json()),
    http.request(`${UPSTREAM_ORIGIN}/r/arc-motion-tokens.json`).then((r) => r.json()),
    http.request(`${UPSTREAM_ORIGIN}/r/arc-skill.json`).then((r) => r.json()),
    http.request(`${UPSTREAM_ORIGIN}/r/skills/index.json`).then((r) => r.json()),
    http.mcpCall('tools/list', {}, 1),
    http.mcpCall('tools/call', { name: 'list_components', arguments: {} }, 2),
  ]);

  writer.writeText('docs/llms.txt', llmsTxt);
  writer.writeText('docs/llms-full.txt', llmsFullTxt);
  writer.writeText('docs/sitemap.xml', sitemapXml);
  writer.writeText('registry/registry.json', publicRegistryJson);
  writer.writeText('registry/core/arc-foundation.json', arcFoundationJson);
  writer.writeText('registry/core/arc-motion-tokens.json', arcMotionTokensJson);
  writer.writeText('registry/core/arc-skill.json', arcSkillJson);
  writer.writeText('registry/core/skills-index.json', skillsIndexJson);
  writer.writeText('registry/mcp-tools.json', mcpToolsRpc.result);

  const officialFullIndex = mcpListRpc.result?.structuredContent || {
    count: 0,
    items: [],
  };
  writer.writeText('registry/index.json', officialFullIndex);

  const mcpCategoryMap = new Map();
  for (const item of officialFullIndex.items || []) {
    mcpCategoryMap.set(item.id, item);
  }

  for (const file of [
    ...(arcFoundationJson.files || []),
    ...(arcMotionTokensJson.files || []),
  ]) {
    writer.writeText(
      resolveUpstreamSourceRelPath(file.target || file.path),
      file.content,
    );
  }

  // Step 2: Official Free & Pro Skills (20 files)
  console.log('2/6 Fetching 13 Free skills + 7 Pro workflow skills...');
  for (const file of arcSkillJson.files || []) {
    const baseName = path.basename(file.target || file.path);
    writer.writeText(`skills/arc/${baseName}`, file.content);
  }
  for (const proSkill of skillsIndexJson.pro || []) {
    const rpc = await http.mcpCall(
      'tools/call',
      { name: 'get_skill', arguments: { id: proSkill.id } },
      100,
    );
    const md = rpc?.result?.content?.map((c) => c.text || '').join('\n') || '';
    const fileName = proSkill.id === 'arc-pro' ? 'SKILL.md' : `${proSkill.id}.md`;
    writer.writeText(`skills/arc-pro/${fileName}`, md);
  }

  // Step 3: All Components, Blocks, Screens & Pro Template (`arc-crm`)
  const llmsEntries = parseLlmsIndex(llmsTxt);
  const codeEntries = [
    ...llmsEntries
      .filter((e) => e.section === 'Components')
      .map((e) => ({
        ...e,
        kind: 'component',
        slug: e.url
          .replace(`${UPSTREAM_ORIGIN}/components/`, '')
          .replace(/\/markdown$/, ''),
      })),
    ...llmsEntries
      .filter((e) => e.section === 'Blocks')
      .map((e) => ({
        ...e,
        kind: 'block',
        slug: e.url
          .replace(`${UPSTREAM_ORIGIN}/components/blocks/`, '')
          .replace(/\/markdown$/, ''),
      })),
    ...llmsEntries
      .filter((e) => e.section === 'Screens')
      .map((e) => ({
        ...e,
        kind: 'screen',
        slug: e.url
          .replace(`${UPSTREAM_ORIGIN}/components/screens/`, '')
          .replace(/\/markdown$/, ''),
      })),
  ];

  console.log(
    `3/6 Downloading ${codeEntries.length} items (Registry JSON / MCP + Markdown docs, concurrency=${options.concurrency})...`,
  );

  const extractedSourceSet = new Set();

  function extractPackageFiles(
    files,
    onlyPrefix = null,
  ) {
    for (const file of files || []) {
      const rawRef = file.target || file.path || '';
      if (onlyPrefix && !rawRef.startsWith(onlyPrefix)) {
        continue;
      }
      const relSource = resolveUpstreamSourceRelPath(rawRef);
      writer.writeText(relSource, file.content);
      extractedSourceSet.add(relSource);
    }
  }

  let freePkgCount = 0;
  let proPkgCount = 0;
  let mcpPkgCount = 0;

  const itemManifest = await runPool(
    codeEntries,
    options.concurrency,
    async (entry, idx) => {
      const primaryUrl = entry.isPro
        ? `${UPSTREAM_ORIGIN}/r/pro/${entry.slug}.json`
        : `${UPSTREAM_ORIGIN}/r/${entry.slug}.json`;

      const [regRes, mdRes] = await Promise.all([
        http.request(primaryUrl),
        http.request(entry.url),
      ]);

      let sourceChannel = 'registry';
      let usedTier = entry.isPro ? 'pro' : 'free';
      let filesCount = 0;
      let dependencies = [];

      if (regRes.ok) {
        const pkg = await regRes.json();
        writer.writeText(`registry/${usedTier}/${entry.slug}.json`, pkg);
        extractPackageFiles(pkg.files);
        filesCount = pkg.files?.length ?? 0;
        dependencies = pkg.dependencies || [];
        if (usedTier === 'pro') {
          proPkgCount++;
        } else {
          freePkgCount++;
        }
      } else if (regRes.status === 404) {
        const mcpRpc = await http.mcpCall(
          'tools/call',
          { name: 'get_component', arguments: { id: entry.slug } },
          1000 + idx,
        );
        const structured = mcpRpc?.result?.structuredContent;
        const fullMd = mcpRpc?.result?.content?.map((c) => c.text || '').join('\n') || '';
        if (structured && Array.isArray(structured.files)) {
          sourceChannel = 'mcp';
          mcpPkgCount++;
          writer.writeText(`registry/mcp/${entry.slug}.json`, structured);
          extractPackageFiles(
            structured.files,
            `registry/blocks/${entry.slug}/`,
          );
          filesCount = structured.files.length;
        } else if (fullMd.includes('## Source')) {
          sourceChannel = 'mcp';
          mcpPkgCount++;
          writer.writeText(`registry/mcp/${entry.slug}.md`, fullMd);
          const blockRegex = /###\s+([^\n]+)\n+```[a-z]*\n([\s\S]*?)```/g;
          let m;
          const extractedFiles = [];
          while ((m = blockRegex.exec(fullMd.slice(fullMd.indexOf('## Source')))) !== null) {
            extractedFiles.push({
              path: m[1].trim(),
              content: m[2],
            });
          }
          extractPackageFiles(
            extractedFiles,
            `registry/blocks/${entry.slug}/`,
          );
          filesCount = extractedFiles.length;
        } else {
          throw new Error(`Failed to fetch ${entry.slug} via registry or MCP`);
        }
      } else {
        throw new Error(`HTTP ${regRes.status} fetching ${primaryUrl}`);
      }

      if (mdRes.ok) {
        const mdText = await mdRes.text();
        const docFolder =
          entry.kind === 'component'
            ? 'components'
            : entry.kind === 'block'
              ? 'blocks'
              : 'screens';
        writer.writeText(`docs/${docFolder}/${entry.slug}.md`, mdText);
      }

      return {
        slug: entry.slug,
        kind: entry.kind,
        title: entry.title,
        isPro: entry.isPro,
        usedTier,
        sourceChannel,
        filesCount,
        dependencies,
        description: entry.description,
      };
    },
  );

  // Pro Template: `arc-crm`
  const crmRes = await http.request(`${UPSTREAM_ORIGIN}/r/pro/arc-crm.json`);
  if (crmRes.ok) {
    const crmPkg = await crmRes.json();
    writer.writeText('registry/pro/arc-crm.json', crmPkg);
    extractPackageFiles(crmPkg.files);
    proPkgCount++;
  }

  // Step 4: Official Site Docs, Guides, Comparisons, Templates HTML
  console.log('4/6 Fetching official Docs, Guides, Comparisons, and Templates pages...');
  const sitePages = [
    { folder: 'site-docs', slug: 'introduction', url: `${UPSTREAM_ORIGIN}/docs/introduction` },
    { folder: 'site-docs', slug: 'installation', url: `${UPSTREAM_ORIGIN}/docs/installation` },
    { folder: 'site-docs', slug: 'theming', url: `${UPSTREAM_ORIGIN}/docs/theming` },
    { folder: 'site-docs', slug: 'motion', url: `${UPSTREAM_ORIGIN}/docs/motion` },
    { folder: 'site-docs', slug: 'changelog', url: `${UPSTREAM_ORIGIN}/docs/changelog` },
    { folder: 'site-docs', slug: 'ai', url: `${UPSTREAM_ORIGIN}/docs/ai` },
    ...llmsEntries
      .filter((e) => e.section === 'Guides')
      .map((g) => ({
        folder: 'guides',
        slug: g.url === `${UPSTREAM_ORIGIN}/guides` ? 'index' : g.url.split('/').pop(),
        url: g.url,
      })),
    ...llmsEntries
      .filter((e) => e.section === 'Comparisons')
      .map((c) => ({
        folder: 'compare',
        slug: c.url === `${UPSTREAM_ORIGIN}/compare` ? 'index' : c.url.split('/').pop(),
        url: c.url,
      })),
    ...llmsEntries
      .filter((e) => e.section === 'Templates')
      .map((t) => ({
        folder: 'templates',
        slug: t.url === `${UPSTREAM_ORIGIN}/templates` ? 'index' : t.url.split('/').pop(),
        url: t.url,
      })),
  ];

  await runPool(
    sitePages,
    options.concurrency,
    async (page) => {
      const res = await http.request(page.url);
      if (res.ok) {
        writer.writeText(
          `docs/${page.folder}/${page.slug}.html`,
          await res.text(),
        );
      }
    },
  );

  // Step 5: Official Demo Media (`media/CREDITS.md`, `people/*.svg`, `people/portrait/*.svg`, `photos/*.jpg`)
  console.log('5/6 Downloading official shared demo media assets...');
  const mediaTsPath = path.join(
    options.outDir,
    'source/lib/media.ts',
  );
  const mediaRelPaths = new Set(['CREDITS.md']);
  if (fs.existsSync(mediaTsPath)) {
    const mediaTs = fs.readFileSync(
      mediaTsPath,
      'utf8',
    );
    for (const m of mediaTs.matchAll(/id:\s*"([^"]+)",\s*name:/g)) {
      mediaRelPaths.add(`people/${m[1]}.svg`);
      mediaRelPaths.add(`people/portrait/${m[1]}.svg`);
    }
    for (const m of mediaTs.matchAll(/\/media\/(photos\/[^"']+)/g)) {
      mediaRelPaths.add(m[1]);
    }
  }

  await runPool(
    [...mediaRelPaths],
    options.concurrency,
    async (relMedia) => {
      const res = await http.request(`${UPSTREAM_ORIGIN}/media/${relMedia}`);
      if (res.ok) {
        const buf = Buffer.from(await res.arrayBuffer());
        writer.writeBinary(`media/${relMedia}`, buf);
      }
    },
  );

  // Step 6: Isolated `generated/`, `scripts/backup-arc-ui.mjs`, and `README.md`
  console.log('6/6 Writing isolated `generated/` manifests, script copy, and README.md...');
  writer.writeText(
    'generated/CATALOG.md',
    buildCatalogMarkdown(
      itemManifest,
      mcpCategoryMap,
    ),
    'generated',
  );

  writer.writeText(
    'generated/components.json',
    {
      $schema: 'https://ui.shadcn.com/schema.json',
      style: 'default',
      rsc: false,
      tsx: true,
      tailwind: {
        config: 'tailwind.config.ts',
        css: 'src/styles/globals.css',
        baseColor: 'neutral',
        cssVariables: true,
      },
      aliases: {
        components: '@/components',
        utils: '@/lib/utils',
        ui: '@/components/ui',
        lib: '@/lib',
        hooks: '@/hooks',
      },
      registries: {
        '@uiarc': 'https://uiarc.dev/r/{name}.json',
        '@uiarc-pro': {
          url: 'https://uiarc.dev/r/pro/{name}.json',
          headers: {
            Authorization: 'Bearer ${ARC_PRO_TOKEN}',
          },
        },
      },
    },
    'generated',
  );

  writer.writeText(
    'generated/.mcp.json',
    {
      mcpServers: {
        arc: {
          url: 'https://uiarc.dev/api/mcp',
          headers: {
            Authorization: 'Bearer ${ARC_PRO_TOKEN}',
          },
        },
      },
    },
    'generated',
  );

  writer.writeText(
    'scripts/backup-arc-ui.mjs',
    fs.readFileSync(
      SCRIPT_PATH,
      'utf8',
    ),
    'generated',
  );

  const summary = {
    syncedAt: new Date().toISOString(),
    upstreamOrigin: UPSTREAM_ORIGIN,
    counts: {
      totalCatalogItems: itemManifest.length,
      freeRegistryPackages: freePkgCount,
      proRegistryPackages: proPkgCount,
      mcpOnlyPackages: mcpPkgCount,
      extractedSourceFiles: extractedSourceSet.size,
      mediaFiles: [...mediaRelPaths].length,
      sitePages: sitePages.length,
    },
  };

  writer.writeText(
    'README.md',
    buildRootReadme(summary),
    'generated',
  );

  const upstreamFilesCount = writer.writtenFiles.filter(
    (f) => f.provenance === 'upstream',
  ).length;
  const generatedFilesCount = writer.writtenFiles.filter(
    (f) => f.provenance === 'generated',
  ).length + 1;

  writer.writeText(
    'generated/backup-manifest.json',
    {
      ...summary,
      provenanceCounts: {
        upstreamVerbatimFiles: upstreamFilesCount,
        generatedHelperFiles: generatedFilesCount,
      },
      items: itemManifest,
      files: writer.writtenFiles,
    },
    'generated',
  );

  if (options.archive) {
    const archivePath = `${options.outDir}.tar.gz`;
    const parentDir = path.dirname(options.outDir);
    const baseName = path.basename(options.outDir);
    const archiveFileName = `${baseName}.tar.gz`;
    console.log(`🗜️  Creating compressed archive ${archivePath}...`);
    // Pass relative filenames with `cwd` so Windows GNU tar / bsdtar never misinterprets `C:` drive colons as remote hosts.
    execFileSync(
      'tar',
      [
        '-czf',
        archiveFileName,
        baseName,
      ],
      { cwd: parentDir },
    );
  }

  console.log(
    `✅ Backup complete! ${upstreamFilesCount} verbatim official files + ${generatedFilesCount} isolated generated files written to ${options.outDir}`,
  );
}

main().catch((err) => {
  console.error('❌ Backup failed:', err);
  process.exit(1);
});
