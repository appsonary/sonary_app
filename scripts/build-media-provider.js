/**
 * scripts/build-media-provider.js
 *
 * Empacota `media-provider/` (e seus imports puros internos) em um único arquivo
 * `media-provider/dist/bundle.js` auto-contido + `media-provider/dist/manifest.json`
 * com hash SHA-256 calculado automaticamente.
 *
 * Usa `@babel/core` já instalado no projeto (zero devDependencies extras).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const babel = require('@babel/core');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const ENTRY_FILE = path.join(PROJECT_ROOT, 'media-provider', 'extensionEntry.ts');
const DIST_DIR = path.join(PROJECT_ROOT, 'media-provider', 'dist');
const BUNDLE_PATH = path.join(DIST_DIR, 'bundle.js');
const MANIFEST_PATH = path.join(DIST_DIR, 'manifest.json');

const BASE_ALLOWED_HOSTS = [
  'www.youtube.com',
  'music.youtube.com',
  '*.googlevideo.com',
  'invidious.projectsegfau.lt',
  'invidious.f5.si',
  'inv.nadeko.net',
];

function resolveLocalModule(fromFile, request) {
  if (!request.startsWith('.')) {
    throw new Error(`Import externo não permitido no bundle de extensão: "${request}" em ${fromFile}`);
  }
  const base = path.resolve(path.dirname(fromFile), request);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.js`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }
  throw new Error(`Módulo não encontrado: "${request}" a partir de ${fromFile}`);
}

function toModuleId(absPath) {
  return path.relative(PROJECT_ROOT, absPath).split(path.sep).join('/');
}

function collectAndCompile(entryAbs) {
  const modules = new Map();
  const queue = [entryAbs];

  while (queue.length > 0) {
    const filePath = queue.shift();
    const id = toModuleId(filePath);
    if (modules.has(id)) continue;

    const source = fs.readFileSync(filePath, 'utf8');
    const deps = new Map();

    const rewriteRequiresPlugin = () => ({
      visitor: {
        CallExpression(p) {
          if (
            p.node.callee.type === 'Identifier' &&
            p.node.callee.name === 'require' &&
            p.node.arguments.length === 1 &&
            p.node.arguments[0].type === 'StringLiteral'
          ) {
            const req = p.node.arguments[0].value;
            const resolved = resolveLocalModule(filePath, req);
            const targetId = toModuleId(resolved);
            deps.set(req, targetId);
            p.node.arguments[0].value = targetId;
            if (!modules.has(targetId)) {
              queue.push(resolved);
            }
          }
        },
      },
    });

    const transformed = babel.transformSync(source, {
      filename: filePath,
      babelrc: false,
      configFile: false,
      presets: [
        [
          '@babel/preset-env',
          {
            modules: 'commonjs',
            targets: { chrome: '90' },
          },
        ],
        '@babel/preset-typescript',
      ],
      plugins: [rewriteRequiresPlugin],
      compact: true,
      comments: false,
    });

    if (!transformed || !transformed.code) {
      throw new Error(`Falha ao transpilar ${id}`);
    }

    modules.set(id, transformed.code);
  }

  return modules;
}

function buildBundleSource(entryAbs, modules) {
  const entryId = toModuleId(entryAbs);
  const sortedIds = Array.from(modules.keys()).sort();
  const entries = sortedIds
    .map((id) => `${JSON.stringify(id)}:function(require,module,exports){\n${modules.get(id)}\n}`)
    .join(',\n');

  return [
    '(function(){',
    '"use strict";',
    `var __modules={${entries}};`,
    'var __cache={};',
    'function __require(id){',
    '  if(__cache[id])return __cache[id].exports;',
    '  var fn=__modules[id];',
    '  if(!fn)throw new Error("Module not found: "+id);',
    '  var mod={exports:{}};',
    '  __cache[id]=mod;',
    '  fn(__require,mod,mod.exports);',
    '  return mod.exports;',
    '}',
    `__require(${JSON.stringify(entryId)});`,
    '})();',
    '',
  ].join('\n');
}

function extractFallbackHosts() {
  const hosts = new Set(BASE_ALLOWED_HOSTS);
  const fallbackFile = path.join(PROJECT_ROOT, 'media-provider', 'infra', 'fallbackInstances.ts');
  if (fs.existsSync(fallbackFile)) {
    const src = fs.readFileSync(fallbackFile, 'utf8');
    const matches = src.matchAll(/baseUrl:\s*['"](https:\/\/[^'"]+)['"]/g);
    for (const m of matches) {
      try {
        hosts.add(new URL(m[1]).hostname.toLowerCase());
      } catch {}
    }
  }
  return Array.from(hosts);
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, 'package.json'), 'utf8'));
  const modules = collectAndCompile(ENTRY_FILE);
  const bundleCode = buildBundleSource(ENTRY_FILE, modules);
  const sha256 = crypto.createHash('sha256').update(bundleCode, 'utf8').digest('hex');

  fs.mkdirSync(DIST_DIR, { recursive: true });
  fs.writeFileSync(BUNDLE_PATH, bundleCode, 'utf8');

  const manifest = {
    schemaVersion: 1,
    id: 'sonary-ytm-provider',
    name: 'Sonary Media Provider (Dev)',
    version: pkg.version || '1.0.0',
    description:
      'Extensão de busca, catálogo, rádio e extração de áudio para validação na branch dev.',
    repo: 'https://github.com/appsonary/sonary_app',
    entry: './bundle.js',
    sha256,
    allowedHosts: extractFallbackHosts(),
    syncRules: {
      mediaIdPattern: '^[a-zA-Z0-9_-]{11}$',
      directLinkHosts: [
        'youtube.com',
        'www.youtube.com',
        'm.youtube.com',
        'music.youtube.com',
        'youtu.be',
        'www.youtu.be',
      ],
      letterboxThumbSubstrings: ['hqdefault.jpg', 'sddefault.jpg'],
      fallbackArtworkTemplate: 'https://i.ytimg.com/vi/{id}/hqdefault.jpg',
      stripArtistSuffixes: ['- Topic', 'VEVO', '(VEVO)', '[Topic]'],
      syntheticArtistNames: [
        'Release - Topic',
        'Various Artists - Topic',
        'Vários Artistas - Topic',
      ],
      versionSuffixes: [
        'a colors show',
        'colors show',
        'tiny desk',
        'tiny desk concert',
        'live lounge',
      ],
    },
  };

  fs.writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[build-media-provider] OK: ${modules.size} módulos -> ${Buffer.byteLength(bundleCode, 'utf8')} bytes (sha256=${sha256.slice(0, 12)}...)`
  );
}

main();
