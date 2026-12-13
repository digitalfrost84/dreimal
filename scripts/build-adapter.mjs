#!/usr/bin/env node
/**
 * Deterministic builder for threema-backend.cjs.
 *
 * Keeps the immutable vendored threema-desktop prefix from an existing
 * threema-backend.cjs bundle and transpiles adapter/threema-backend-adapter.ts
 * onto it inside a scoped IIFE so adapter symbols never collide with the
 * bundled upstream runtime.
 *
 * Usage:
 *   node scripts/build-adapter.mjs [--base <path>] [--out <path>] [--backup-dir <dir>]
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const ts = require(path.join(repoRoot, 'node_modules', 'typescript'));

const DEFAULT_RUNTIME = path.join(os.homedir(), '.local', 'lib', 'dreimal', 'runtime', 'threema-backend.cjs');
const MARKER = 'let wasmInitialized = false;';
const SCOPED_MARKER = '// === THREEMA-CORE ADAPTER BOUNDARY ===';

function parseArgs(argv) {
  const opts = {
    base: DEFAULT_RUNTIME,
    out: DEFAULT_RUNTIME,
    adapter: path.join(repoRoot, 'adapter', 'threema-backend-adapter.ts'),
    backupDir: path.join(os.homedir(), '.local', 'share', 'dreimal', 'backups'),
    noBackup: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--base' && argv[i + 1]) opts.base = path.resolve(argv[++i]);
    else if (arg === '--out' && argv[i + 1]) opts.out = path.resolve(argv[++i]);
    else if (arg === '--adapter' && argv[i + 1]) opts.adapter = path.resolve(argv[++i]);
    else if (arg === '--backup-dir' && argv[i + 1]) opts.backupDir = path.resolve(argv[++i]);
    else if (arg === '--no-backup') opts.noBackup = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function extractVendorPrefix(bundleText) {
  const scopedIdx = bundleText.indexOf(SCOPED_MARKER);
  if (scopedIdx !== -1) {
    return bundleText.slice(0, scopedIdx);
  }
  const markerIdx = bundleText.indexOf(MARKER);
  if (markerIdx === -1) {
    throw new Error(`Could not locate adapter boundary marker (${MARKER}) in base bundle`);
  }
  return bundleText.slice(0, markerIdx);
}

function transpileAdapterBody(adapterTsSource) {
  const markerIdx = adapterTsSource.indexOf(MARKER);
  if (markerIdx === -1) {
    throw new Error(`Could not locate ${MARKER} in adapter TypeScript source`);
  }
  const tsBody = adapterTsSource.slice(markerIdx);
  const result = ts.transpileModule(tsBody, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      removeComments: false,
      strict: false,
    },
    reportDiagnostics: true,
  });

  const errors = (result.diagnostics || []).filter(
    (d) => d.category === ts.DiagnosticCategory.Error,
  );
  if (errors.length > 0) {
    const formatted = errors
      .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
      .join('\n');
    throw new Error(`TypeScript transpile errors in adapter:\n${formatted}`);
  }

  // Strip ESM `export ` keywords on top-level declarations inside the IIFE
  // and resolve Vite compile-time `import.meta.env.*` defines against the vendor prefix.
  const jsBody = result.outputText
    .replaceAll('import.meta.env.BUILD_ENVIRONMENT', '"production"')
    .replaceAll('import.meta.env.TLS_CERTIFICATE_PINS', 'define_import_meta_env_TLS_CERTIFICATE_PINS_default')
    .replace(/^export\s+(async\s+function|function|const|let|class)\b/gm, '$1')
    .replace(/^export\s+\{[^}]*\};?\s*$/gm, '');

  return jsBody;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseText = fs.readFileSync(opts.base, 'utf8');
  const adapterSource = fs.readFileSync(opts.adapter, 'utf8');

  const prefix = extractVendorPrefix(baseText);
  const adapterJs = transpileAdapterBody(adapterSource);

  const output = [
    prefix,
    SCOPED_MARKER,
    'const { createThreemaBackendAdapter, pairThreemaProfile } = (() => {',
    '  const initLibthreema = __wbg_init;',
    '  const libthreema = { init };',
    '  const assert = assert$2;',
    '  const process = process$1;',
    adapterJs,
    '  return { createThreemaBackendAdapter, pairThreemaProfile };',
    '})();',
    'exports.createThreemaBackendAdapter = createThreemaBackendAdapter;',
    'exports.pairThreemaProfile = pairThreemaProfile;',
    '',
  ].join('\n');

  const outDir = path.dirname(opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const tmpPath = path.join(outDir, `.tmp-${process.pid}-${path.basename(opts.out)}`);
  fs.writeFileSync(tmpPath, output, { mode: 0o600 });

  try {
    // Syntax check via node --check
    execFileSync(process.execPath, ['--check', tmpPath], { stdio: 'pipe' });

    // Load check in a clean subprocess (ensures exports exist and no ReferenceError on load)
    const verifyCode = `
      const mod = require(${JSON.stringify(tmpPath)});
      if (typeof mod.createThreemaBackendAdapter !== 'function') throw new Error('missing createThreemaBackendAdapter');
      if (typeof mod.pairThreemaProfile !== 'function') throw new Error('missing pairThreemaProfile');
      process.stdout.write('VERIFY_OK\\n');
    `;
    const res = execFileSync(process.execPath, ['-e', verifyCode], {
      cwd: path.dirname(opts.base),
      env: {
        ...process.env,
        NODE_PATH: path.join(path.dirname(opts.base), 'node_modules'),
      },
      stdio: 'pipe',
      encoding: 'utf8',
    });
    if (!res.includes('VERIFY_OK')) {
      throw new Error(`Unexpected verify output: ${res}`);
    }

    if (!opts.noBackup && fs.existsSync(opts.out)) {
      fs.mkdirSync(opts.backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
      const bakPath = path.join(opts.backupDir, `${path.basename(opts.out)}.bak-${stamp}`);
      fs.copyFileSync(opts.out, bakPath);
      fs.chmodSync(bakPath, 0o600);
      console.log(`Backup written: ${bakPath}`);
    }

    fs.renameSync(tmpPath, opts.out);
    fs.chmodSync(opts.out, 0o600);
    console.log(`Built adapter bundle: ${opts.out} (${output.length} bytes)`);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}

main();
