import { spawnSync } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { performance } from 'perf_hooks';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

// ---- 判定パラメータ ----
// 関数の新旧実行時間比がこの閾値を超えれば「有意に遅い」と判定する
const TIME_RATIO_THRESHOLD = 2.0;
// タイミング判定に使う最低呼び出し回数（これ未満は信頼度が低いため除外）
const MIN_CALL_COUNT_FOR_TIMING = 3;

// ---- 型定義 ----

interface CallRecord {
  name: string;
  args: unknown;
  result: unknown;
  durationMs: number;
}

interface FuncTimingSummary {
  name: string;
  count: number;
  medianMs: number;
  totalMs: number;
}

type ReturnValueCompare = 'equal' | 'ulp-diff' | 'different' | 'unserializable' | 'unmatched';

interface CallComparison {
  funcName: string;
  args: unknown;
  oldResult: unknown;
  newResult: unknown;
  comparison: ReturnValueCompare;
  ulpDiff?: number;
}

type FailureKind = 'Timeout' | 'OOM' | 'AssertionError' | 'ToolError' | 'Other';
interface FailureDetail {
  kind: FailureKind;
  message?: string;
}

type BreakageLayer =
  | 'none'
  | 'layer2'
  | 'layer3-time'
  | 'layer3-precision'
  | 'layer3-memory'
  | 'fixed'
  | 'pre-existing'
  | 'tool-error'
  | 'runtime-error'
  | 'unknown';

interface RunResult {
  exitCode: number;
  timedOut: boolean;
  wallMs: number;
  passed: number;
  failed: number;
  failureDetail: FailureDetail | null;
  calls: CallRecord[];
}

interface VersionStats {
  version: string;
  runs: Array<{ wallMs: number; passed: number; failed: number; timedOut: boolean }>;
  medianWallMs: number;
  passed: number;
  failed: number;
  timedOut: boolean;
  failureDetail: FailureDetail | null;
  calls: CallRecord[];
  funcTimings: FuncTimingSummary[];
}

interface FuncTimingDiff {
  name: string;
  oldMedianMs: number;
  newMedianMs: number;
  count: number;
  ratioNewOld: number;
  // count < MIN_CALL_COUNT_FOR_TIMING の場合は信頼度が低い
  lowConfidence: boolean;
}

export interface PairDynResult {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  hasTests: boolean;
  testCommand: string;
  old: VersionStats | null;
  new: VersionStats | null;
  testRegressed: boolean;
  testImproved: boolean;
  timeDeltaMs: number | null;
  callComparisons: CallComparison[];
  funcTimingDiff: FuncTimingDiff[];
  breakageLayer: BreakageLayer;
  // 計装が実際に関数呼び出しを捕捉できたか
  // false の場合は層判定が不確実（Jestはモジュールシステムを上書きし計装をバイパスする等）
  instrumentWorked: boolean;
  status: 'ok' | 'skip' | 'error';
  error?: string;
}

export interface DiffEntry {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  bodyChanged: boolean;
  status: 'ok' | 'error';
}

// ---- 計装スクリプト生成 ----

function createInstrumentContent(pkg: string, callsFile: string, trackTestNames = false): string {
  const testNameField = trackTestNames ? "testName: (global.__currentTest || ''), " : '';
  return `'use strict';
const Module = require('module');
const { performance } = require('perf_hooks');
const fs = require('fs');

const TARGET = ${JSON.stringify(pkg)};
const OUTPUT = ${JSON.stringify(callsFile)};
const calls = [];

const _orig = Module._load;
Module._load = function(id, parent, isMain) {
  const result = _orig.apply(this, arguments);
  if (id === TARGET || (typeof id === 'string' && id.startsWith(TARGET + '/'))) {
    return wrap(result, id);
  }
  return result;
};

// Proxy ベースの wrap:
// - 参照等価性 (===) と instanceof を破壊しない
// - プロトタイプチェーン上のメソッドも get トラップで透過的に捕捉
// - 深度カウンタ(depth)でライブラリ内部からの再帰呼び出しは記録しない
// - fnCache で同一関数への複数アクセス時の参照一貫性を保証
function wrap(exp, label) {
  if (exp === null || (typeof exp !== 'function' && typeof exp !== 'object')) return exp;

  // 同一オブジェクトの二重 Proxy 生成を防ぐ
  if (_wrapCache && _wrapCache.has(exp)) return _wrapCache.get(exp);

  var fnCache = new Map();
  var depth = 0;

  function wrapMethod(fn, methodLabel) {
    if (fnCache.has(fn)) return fnCache.get(fn);
    var wrapped = function() {
      // 深度 > 0 はライブラリ内部からの呼び出し → 記録せずそのまま転送
      if (depth > 0) return fn.apply(this, arguments);
      depth++;
      var t0 = performance.now();
      var ret;
      try { ret = fn.apply(this, arguments); return ret; }
      finally {
        depth--;
        calls.push({
          ${testNameField}name: methodLabel,
          args: safe(Array.prototype.slice.call(arguments)),
          result: safe(ret),
          durationMs: +(performance.now() - t0).toFixed(4),
        });
      }
    };
    fnCache.set(fn, wrapped);
    return wrapped;
  }

  var handler = {
    // プロパティアクセス: 関数なら記録付きラッパーを返す（プロトタイプチェーンも遡る）
    get: function(target, prop, receiver) {
      var val = Reflect.get(target, prop, receiver);
      if (typeof val === 'function' && typeof prop === 'string') {
        return wrapMethod(val, label + '.' + prop);
      }
      return val;
    },
  };

  if (typeof exp === 'function') {
    // 関数として直接呼ばれた場合 (flatten([1,2,3]))
    handler.apply = function(target, thisArg, args) {
      if (depth > 0) return Reflect.apply(target, thisArg, args);
      depth++;
      var t0 = performance.now();
      var ret;
      try { ret = Reflect.apply(target, thisArg, args); return ret; }
      finally {
        depth--;
        calls.push({
          ${testNameField}name: label,
          args: safe(Array.prototype.slice.call(args)),
          result: safe(ret),
          durationMs: +(performance.now() - t0).toFixed(4),
        });
      }
    };
    // コンストラクタとして呼ばれた場合 (new Big(1))
    // Reflect.construct を使うので instanceof が正しく動く
    handler.construct = function(target, args, newTarget) {
      if (depth > 0) return Reflect.construct(target, args, newTarget);
      depth++;
      var t0 = performance.now();
      var ret;
      try { ret = Reflect.construct(target, args, newTarget); return ret; }
      finally {
        depth--;
        calls.push({
          ${testNameField}name: 'new ' + label,
          args: safe(Array.prototype.slice.call(args)),
          result: safe(ret),
          durationMs: +(performance.now() - t0).toFixed(4),
        });
      }
    };
  }

  var proxy = new Proxy(exp, handler);
  if (_wrapCache) _wrapCache.set(exp, proxy);
  return proxy;
}

function safe(v) {
  try {
    const s = JSON.stringify(v);
    if (!s || s.length > 300) return '[large]';
    return JSON.parse(s);
  } catch { return '[unserializable]'; }
}

// モカラッパー問題の対策: mocha バイナリは Node.js ラッパーで _mocha を child_process.spawn する。
// 両プロセスが NODE_OPTIONS を継承するため、writeFileSync だと子プロセスの結果を上書きしてしまう。
// appendFileSync + NDJSON 形式で複数プロセスの呼び出しを安全に結合する。
process.on('exit', () => {
  if (calls.length === 0) return;
  try {
    const lines = calls.map(function(c) { return JSON.stringify(c); }).join('\\n') + '\\n';
    fs.appendFileSync(OUTPUT, lines);
  } catch {}
});

// Proxy を同一の元オブジェクトに対して重複生成しないためのキャッシュ
const _wrapCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
`;
}

// ---- ESM パッケージ向けローダー生成 ----
// Node.js の --experimental-loader (v16+) / --import (v20.6+) に対応したフック。
// CJS の Module._load フックでは ESM "type":"module" パッケージの import をキャッチできない。
// ローダーは load フェーズで対象パッケージのモジュールソースを書き換え、
// エクスポートされた関数を記録付きラッパーに置き換える。
//
// 対応パターン:
//   export function foo() {}           → 関数をラップして再エクスポート
//   export default function() {}       → デフォルトエクスポートをラップ
//   export { foo, bar }               → 既存宣言をラップして再エクスポート
//   export const foo = () => {}        → アロー関数もラップ
//
// 注意: 動的エクスポート (export { x } from '...') は非対応（スルー）

function createEsmLoaderContent(pkg: string, callsFile: string): string {
  const pkgJson = JSON.stringify(pkg);
  const callsJson = JSON.stringify(callsFile);

  return `
// Auto-generated ESM loader for instrumentation
// Used with: --experimental-loader /path/to/esm-loader.mjs

import { performance } from 'perf_hooks';
import fs from 'fs';

const TARGET_PKG = ${pkgJson};
const OUTPUT = ${callsJson};

// CJS hook (instrument.js) と共有するグローバルキュー
if (!globalThis.__instrCalls) globalThis.__instrCalls = [];
const calls = globalThis.__instrCalls;

// エクスポートされた名前のラッパー（ソース書き換えで生成するコードテンプレート）
function makeWrapper(fn, name) {
  return function(...args) {
    const t0 = performance.now();
    let ret;
    try { ret = fn.apply(this, args); return ret; }
    finally {
      calls.push({
        name,
        args: (() => { try { const s = JSON.stringify(args); return s && s.length <= 300 ? JSON.parse(s) : '[large]'; } catch { return '[unserializable]'; } })(),
        result: (() => { try { const s = JSON.stringify(ret); return s && s.length <= 300 ? JSON.parse(s) : '[large]'; } catch { return '[unserializable]'; } })(),
        durationMs: +(performance.now() - t0).toFixed(4),
      });
    }
  };
}

process.on('exit', () => {
  if (calls.length === 0) return;
  try {
    const lines = calls.map(c => JSON.stringify(c)).join('\\n') + '\\n';
    fs.appendFileSync(OUTPUT, lines);
  } catch {}
});

// パッケージURL かどうかを判定
function isTargetUrl(url) {
  return url.includes('/node_modules/' + TARGET_PKG + '/') ||
         url.includes('/node_modules/' + TARGET_PKG + '?');
}

export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (!isTargetUrl(url)) return result;
  if (result.format !== 'module') return result; // CJS は Module._load で対応

  let src = new TextDecoder().decode(result.source instanceof Uint8Array
    ? result.source : Buffer.from(result.source));

  src = injectInstrumentation(src, url);
  return { ...result, source: src };
}

function injectInstrumentation(src, url) {
  // 関数/アロー関数エクスポートをラッパーに置き換える。
  // 正規表現ベースの簡易変換（完全なASTパースは行わない）。
  const pkgLabel = TARGET_PKG;

  // export function name(...) { ... }  →  内部名に変更 + ラッパーをエクスポート
  // export async function name(...) 対応
  const exportFnRe = /^export\\s+(async\\s+)?function\\s+(\\w+)/gm;
  const toWrap = [];
  src = src.replace(exportFnRe, (m, async_, name) => {
    toWrap.push({ name, isDefault: false });
    return (async_ || '') + 'function ' + name;
  });

  // export default function name?(...) { ... }
  const exportDefaultFnRe = /^export\\s+default\\s+(async\\s+)?function\\s*(\\w*)/gm;
  src = src.replace(exportDefaultFnRe, (m, async_, name) => {
    const renamed = name || '__esm_default__';
    toWrap.push({ name: renamed, isDefault: true });
    return (async_ || '') + 'function ' + renamed;
  });

  // export const/let/var name = (...) => ...  または  = function ...
  const exportConstRe = /^export\\s+(const|let|var)\\s+(\\w+)\\s*=\\s*(async\\s+)?(?=function|\\(|\\w+\\s*=>)/gm;
  src = src.replace(exportConstRe, (m, decl, name, async_) => {
    toWrap.push({ name, isDefault: false, isConst: true });
    return decl + ' ' + name + ' = ' + (async_ || '');
  });

  if (toWrap.length === 0) return src; // 変換対象なし

  // 末尾にラッパーを注入
  const wrapLines = toWrap.map(({ name, isDefault, isConst }) => {
    const label = pkgLabel + '.' + name;
    if (isDefault) {
      return 'const __w_' + name + ' = makeWrapper(' + name + ', ' + JSON.stringify(label) + ');\\nexport default __w_' + name + ';';
    }
    if (isConst) {
      return 'const __w_' + name + ' = makeWrapper(' + name + ', ' + JSON.stringify(label) + '); export { __w_' + name + ' as ' + name + ' };';
    }
    return 'const __w_' + name + ' = makeWrapper(' + name + ', ' + JSON.stringify(label) + ');\\nexport { __w_' + name + ' as ' + name + ' };';
  });

  return src + '\\n\\n// -- injected instrumentation --\\n' +
    'function makeWrapper(fn,name){return function(...a){const t0=performance.now();let r;try{r=fn.apply(this,a);return r;}finally{globalThis.__instrCalls&&globalThis.__instrCalls.push({name,args:a,result:r,durationMs:+(performance.now()-t0).toFixed(4)});}}}\\n' +
    wrapLines.join('\\n');
}
`;
}

// ---- テストコマンド取得 ----

const NON_TEST_CMDS_INCLUDES = ['no test specified', 'eslint', 'jshint', 'tslint'];
// startsWith で判定: 'standard'/'xo' は includes だと 'standard ' のみ捕捉でき単体/'xo --quiet' 等を見落とす
const LINTER_CMD_PREFIXES = ['standard', 'xo'];

function getTestCommand(dir: string): string | null {
  const pkgPath = path.join(dir, 'package.json');
  if (!fs.existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const cmd = pkg.scripts?.test as string | undefined;
    if (!cmd) return null;
    if (cmd.startsWith('echo') || cmd.startsWith('exit')) return null;
    if (NON_TEST_CMDS_INCLUDES.some(p => cmd.includes(p))) return null;
    if (LINTER_CMD_PREFIXES.some(p => cmd === p || cmd.startsWith(p + ' '))) return null;
    return cmd;
  } catch { return null; }
}

// ---- テストフレームワーク検出 ----

export type TestFramework = 'jest' | 'mocha' | 'vitest' | 'node-test' | 'unknown';

function detectFramework(clientDir: string): TestFramework {
  const pkgPath = path.join(clientDir, 'package.json');
  if (!fs.existsSync(pkgPath)) return 'unknown';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const deps = { ...(pkg.devDependencies ?? {}), ...(pkg.dependencies ?? {}) };
    const cmd  = (pkg.scripts?.test as string) ?? '';

    if (deps['jest'] || deps['@jest/core'] || /\bjest\b/.test(cmd))  return 'jest';
    if (deps['mocha'] || /\b_?mocha\b/.test(cmd))                    return 'mocha';
    if (deps['vitest'] || /\bvitest\b/.test(cmd))                    return 'vitest';
    if (/node\s+--test/.test(cmd))                                   return 'node-test';

    if (['jest.config.js', 'jest.config.ts', 'jest.config.json']
        .some(f => fs.existsSync(path.join(clientDir, f))))          return 'jest';
    if (['.mocharc.yml', '.mocharc.js', '.mocharc.json']
        .some(f => fs.existsSync(path.join(clientDir, f))))          return 'mocha';
    if (['vitest.config.ts', 'vitest.config.js']
        .some(f => fs.existsSync(path.join(clientDir, f))))          return 'vitest';
  } catch {}
  return 'unknown';
}

// ---- ユニバーサルテスト名トラッカー生成 ----
// NODE_OPTIONS="--require /path/to/tracker.js" で注入する。
// global.it / global.test のセッターを defineProperty で乗っ取り、
// テスト関数の前後で global.__currentTest を書き換える。
// これによりライブラリ Proxy 内で呼ばれたときのテスト名が記録できる。

function createUniversalTestTrackerContent(): string {
  return `'use strict';
// Universal test name tracker — injected via NODE_OPTIONS --require
// Intercepts global it/test assignment so __currentTest is set during each test.

global.__currentTest = '';

const TRACK = ['it', 'test', 'xit', 'xtest', 'fit', 'ftest', 'specify'];

for (const fname of TRACK) {
  try {
    let _fn = undefined;
    Object.defineProperty(global, fname, {
      get() { return _fn; },
      set(newFn) {
        if (!newFn || newFn.__tracked) { _fn = newFn; return; }
        _fn = function(name, testFn, thirdArg) {
          const wrapped = typeof testFn !== 'function' ? testFn : function() {
            global.__currentTest = String(name);
            const restore = function() { global.__currentTest = ''; };
            try {
              var r = testFn.apply(this, arguments);
              if (r && typeof r.then === 'function') {
                return r.then(
                  function(v) { restore(); return v; },
                  function(e) { restore(); throw e; }
                );
              }
              restore();
              return r;
            } catch(e) { restore(); throw e; }
          };
          return newFn.call(this, name, wrapped, thirdArg);
        };
        _fn.__tracked = true;
      },
      configurable: true,
      enumerable: false,
    });
  } catch(e) {}
}
`;
}

// ---- フィルタ済みテストコマンド構築 ----

export function buildFilteredTestCmd(
  testCmd: string,
  framework: TestFramework,
  testNames: Set<string>,
): string {
  if (testNames.size === 0) return testCmd;

  // テスト名を正規表現エスケープして OR パターンに結合
  const escaped = [...testNames]
    .map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|');
  const pattern = `(${escaped})`;

  switch (framework) {
    case 'jest':
      return testCmd + ` --testNamePattern=${JSON.stringify(pattern)}`;
    case 'mocha':
      return testCmd + ` --grep ${JSON.stringify(pattern)}`;
    case 'vitest':
      return testCmd + ` --testNamePattern=${JSON.stringify(pattern)}`;
    default:
      return testCmd;
  }
}

// ---- 発見ウォームアップ: 対象関数を呼んだテスト名を収集 ----
// 新バージョンのライブラリに対してウォームアップを1回実行し、
// テスト名を記録した計装ファイルとユニバーサルトラッカーを組み合わせて
// 実際にライブラリ関数を呼び出したテスト名の Set を返す。

function runDiscoveryWarmup(
  clientDir: string,
  testCmd: string,
  trackerFile: string,
  tmpBase: string,
  pkg: string,
): Set<string> {
  const discoveryCallsFile = path.join(tmpBase, 'discovery-calls.ndjson');
  const discoveryInstrPath = path.join(tmpBase, 'instrument-warmup.js');
  fs.writeFileSync(discoveryInstrPath, createInstrumentContent(pkg, discoveryCallsFile, true));

  // 正規 instrument（instrPath）は含めない: 二重計装による Proxy の入れ子を防ぐ
  // ESM パッケージは CJS フックが効かないため testNames が空になり全テスト実行へフォールバックする
  const warmupNodeOpts = `--require ${discoveryInstrPath} --require ${trackerFile}`;
  const result = runOnce(clientDir, testCmd, discoveryCallsFile, warmupNodeOpts);

  const testNames = new Set<string>();
  for (const c of result.calls) {
    const testName = (c as unknown as Record<string, unknown>).testName as string | undefined;
    if (testName) testNames.add(testName);
  }
  return testNames;
}

// ---- テストファイル探索 ----

function findTestFiles(dir: string, pkg: string): string[] {
  const q1 = `'${pkg}'`, q2 = `"${pkg}"`;
  const pq1 = `'${pkg}/`, pq2 = `"${pkg}/`;
  const queries = [q1, q2, pq1, pq2];

  // Phase 1: test/tests/spec/__tests/ 内で pkg への直接参照を探す
  const testDirs = ['test', 'tests', 'spec', '__tests__']
    .map(d => path.join(dir, d))
    .filter(d => fs.existsSync(d));

  const found: string[] = [];
  for (const d of testDirs) {
    try {
      const files = fs.readdirSync(d, { recursive: true, encoding: 'utf8' }) as string[];
      for (const f of files) {
        if (typeof f !== 'string' || !/\.[jt]s$/.test(f)) continue;
        const full = path.join(d, f);
        if (!fs.statSync(full).isFile()) continue;
        const src = fs.readFileSync(full, 'utf8');
        if (queries.some(q => src.includes(q))) found.push(full);
      }
    } catch {}
  }
  if (found.length > 0) return found;

  // Phase 2: client 全体スキャン (node_modules・ドットディレクトリ除外)
  // テストが間接的に pkg を使う場合(lib/*.js 経由)やルートの test.js に対応
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop()!;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
        stack.push(path.join(d, entry.name));
      } else if (/\.[jt]s$/.test(entry.name)) {
        const fp = path.join(d, entry.name);
        try {
          const src = fs.readFileSync(fp, 'utf8');
          if (queries.some(q => src.includes(q))) return [fp];
        } catch {}
      }
    }
  }
  return [];
}

// ---- npm install ----

function installDeps(dir: string): void {
  const r = spawnSync('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund'], {
    cwd: dir, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL',
  });
  if (r.status !== 0) throw new Error(`npm install failed: ${r.stderr?.toString().slice(0, 200)}`);
}

// ---- ライブラリ差し替え（依存込みインストール）----
// fs.cpSync でコードだけコピーする旧実装は新バージョンの追加依存を解決できない。
// npm install {pkg}@{version} で依存ごと正しく入れ替える。

export function installLibraryVersion(clientDir: string, pkg: string, version: string): void {
  const r = spawnSync(
    'npm', ['install', `${pkg}@${version}`, '--no-save', '--prefer-offline', '--no-audit', '--no-fund', '--legacy-peer-deps'],
    { cwd: clientDir, stdio: 'pipe', timeout: 120_000, killSignal: 'SIGKILL' },
  );
  if (r.status !== 0) {
    throw new Error(`npm install ${pkg}@${version} failed: ${r.stderr?.toString().slice(0, 300)}`);
  }
}

// ---- 失敗詳細の抽出 ----

function extractFailureDetail(
  exitCode: number,
  timedOut: boolean,
  stdout: string,
  stderr: string,
): FailureDetail | null {
  if (exitCode === 0) return null;
  if (timedOut) return { kind: 'Timeout' };

  const combined = stdout + '\n' + stderr;
  if (combined.includes('JavaScript heap out of memory') || combined.includes('ENOMEM')) {
    return { kind: 'OOM' };
  }

  const assertMatch = combined.match(/AssertionError[^:\n]*:?\s*([^\n]{0,120})/);
  if (assertMatch) return { kind: 'AssertionError', message: assertMatch[1].trim() };

  // ツール起因エラー:
  //   - dynpair- を含む → 一時ディレクトリのパスがエラーに漏れている（ツール設定の問題）
  //   - Cannot find module で相対パスでない → npm パッケージ不在（Fix1後は大幅減のはず）
  if (combined.includes('dynpair-')) {
    return { kind: 'ToolError', message: 'tool tmp-dir path in output: ' + stderr.slice(0, 150) };
  }
  const moduleMatch = combined.match(/Cannot find module '([^']+)'/);
  if (moduleMatch && !moduleMatch[1].startsWith('.') && !moduleMatch[1].startsWith('/')) {
    return { kind: 'ToolError', message: `MODULE_NOT_FOUND: ${moduleMatch[1]}` };
  }

  const errTypeMatch = stderr.match(/^([A-Z][A-Za-z]+Error)[:\s]/m);
  if (errTypeMatch) return { kind: 'Other', message: errTypeMatch[1] + ': ' + stderr.slice(0, 150) };

  return { kind: 'Other', message: stderr.slice(0, 150) };
}

// ---- テスト1回実行 ----

const TIMEOUT_MS = 60_000;

function runOnce(
  clientDir: string,
  testCmd: string,
  callsFile: string,
  nodeOptions: string,
): RunResult {
  fs.writeFileSync(callsFile, '');  // NDJSON: 空ファイルで初期化（appendFileSync で追記）
  const binPath = path.join(clientDir, 'node_modules', '.bin');
  const envPath = binPath + path.delimiter + (process.env.PATH ?? '');
  const t0 = performance.now();
  const r = spawnSync('sh', ['-c', testCmd], {
    cwd: clientDir,
    env: { ...process.env, PATH: envPath, NODE_OPTIONS: nodeOptions },
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 5 * 1024 * 1024,
  });
  const wallMs = performance.now() - t0;
  const stdout = r.stdout ?? '';
  const stderr = r.stderr ?? '';
  const exitCode = r.status ?? -1;
  const timedOut = r.signal === 'SIGTERM' || wallMs > TIMEOUT_MS * 0.95;

  let passed = 0, failed = 0;
  const mp = (stdout + stderr).match(/(\d+)\s+passing/);
  const mf = (stdout + stderr).match(/(\d+)\s+failing/);
  if (mp) { passed = +mp[1]; failed = +(mf?.[1] ?? '0'); }
  else {
    const jp = (stdout + stderr).match(/Tests:.*?(\d+)\s+passed/);
    const jf = (stdout + stderr).match(/Tests:.*?(\d+)\s+failed/);
    if (jp) { passed = +jp[1]; failed = +(jf?.[1] ?? '0'); }
    else { passed = exitCode === 0 ? 1 : 0; failed = exitCode !== 0 ? 1 : 0; }
  }

  let calls: CallRecord[] = [];
  try {
    const raw = fs.readFileSync(callsFile, 'utf8');
    // NDJSON: 1行1レコード。複数プロセス(mocha ラッパー + _mocha)が appendFileSync で追記する
    calls = raw.trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as CallRecord);
  } catch {}

  return {
    exitCode, timedOut, wallMs, passed, failed,
    failureDetail: extractFailureDetail(exitCode, timedOut, stdout, stderr),
    calls,
  };
}

// ---- 関数ごとの時間集計 ----

function median(arr: number[]): number {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function aggregateFuncTimings(calls: CallRecord[]): FuncTimingSummary[] {
  const byName = new Map<string, number[]>();
  for (const c of calls) {
    const arr = byName.get(c.name) ?? [];
    arr.push(c.durationMs);
    byName.set(c.name, arr);
  }
  return [...byName.entries()].map(([name, times]) => ({
    name,
    count: times.length,
    totalMs: +times.reduce((a, b) => a + b, 0).toFixed(4),
    medianMs: +median(times).toFixed(4),
  }));
}

// ---- ウォームアップ + N 回計測 ----

function runVersion(
  clientDir: string,
  testCmd: string,
  callsFile: string,
  nodeOptions: string,
  pkg: string,
  version: string,
  runsN: number,
): VersionStats {
  installLibraryVersion(clientDir, pkg, version);
  runOnce(clientDir, testCmd, callsFile, nodeOptions); // warmup
  const runs: Array<{ wallMs: number; passed: number; failed: number; timedOut: boolean }> = [];
  let lastRun: RunResult | null = null;
  for (let i = 0; i < runsN; i++) {
    const r = runOnce(clientDir, testCmd, callsFile, nodeOptions);
    runs.push({ wallMs: r.wallMs, passed: r.passed, failed: r.failed, timedOut: r.timedOut });
    lastRun = r;
  }
  const last = lastRun!;
  return {
    version,
    runs,
    medianWallMs: +median(runs.map(r => r.wallMs)).toFixed(2),
    passed: last.passed,
    failed: last.failed,
    timedOut: last.timedOut,
    failureDetail: last.failureDetail,
    calls: last.calls,
    funcTimings: aggregateFuncTimings(last.calls),
  };
}

// ---- 戻り値比較 ----

export function ulpDist(a: number, b: number): number {
  if (a === b) return 0;
  if (!isFinite(a) || !isFinite(b)) return Infinity;
  const buf = new ArrayBuffer(8);
  const view = new DataView(buf);
  const ord = (x: number): bigint => {
    view.setFloat64(0, x, false);
    const bits = view.getBigInt64(0, false);
    return bits < 0n ? -0x8000000000000000n - bits : bits;
  };
  const diff = ord(a) - ord(b);
  return Number(diff < 0n ? -diff : diff);
}

export function extractNumber(val: unknown): number | null {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const n = Number(val);
    return isNaN(n) ? null : n;
  }
  if (val && typeof val === 'object') {
    const o = val as Record<string, unknown>;
    // Big.js: {s: sign, e: exponent, c: [digits]}
    if (Array.isArray(o['c']) && typeof o['e'] === 'number' && typeof o['s'] === 'number') {
      const digits = (o['c'] as number[]).join('');
      if (!digits) return null;
      const str = (o['s'] === -1 ? '-' : '') + digits[0] +
        (digits.length > 1 ? '.' + digits.slice(1) : '') + 'e' + (o['e'] as number);
      return Number(str);
    }
  }
  return null;
}

export function compareValues(oldVal: unknown, newVal: unknown): { kind: ReturnValueCompare; ulpDiff?: number } {
  if (oldVal === '[unserializable]' || newVal === '[unserializable]') return { kind: 'unserializable' };
  try {
    if (JSON.stringify(oldVal) === JSON.stringify(newVal)) return { kind: 'equal' };
  } catch { return { kind: 'unserializable' }; }

  const on = extractNumber(oldVal);
  const nn = extractNumber(newVal);
  if (on !== null && nn !== null) {
    if (on === nn) return { kind: 'equal' };
    const ulp = ulpDist(on, nn);
    return ulp <= 4 ? { kind: 'ulp-diff', ulpDiff: ulp } : { kind: 'different' };
  }
  return { kind: 'different' };
}

export function compareCallSets(oldCalls: CallRecord[], newCalls: CallRecord[]): CallComparison[] {
  const results: CallComparison[] = [];
  const oldIdx = new Map<string, CallRecord[]>();
  for (const c of oldCalls) {
    let argsKey: string;
    try { argsKey = JSON.stringify(c.args); } catch { argsKey = '[complex]'; }
    const key = c.name + '|' + argsKey;
    const arr = oldIdx.get(key) ?? [];
    arr.push(c);
    oldIdx.set(key, arr);
  }
  for (const nc of newCalls) {
    let argsKey: string;
    try { argsKey = JSON.stringify(nc.args); } catch { argsKey = '[complex]'; }
    const key = nc.name + '|' + argsKey;
    const queue = oldIdx.get(key);
    if (!queue || queue.length === 0) {
      results.push({ funcName: nc.name, args: nc.args, oldResult: null, newResult: nc.result, comparison: 'unmatched' });
      continue;
    }
    const oc = queue.shift()!;
    const cmp = compareValues(oc.result, nc.result);
    results.push({
      funcName: nc.name, args: nc.args, oldResult: oc.result, newResult: nc.result,
      comparison: cmp.kind, ...(cmp.ulpDiff !== undefined ? { ulpDiff: cmp.ulpDiff } : {}),
    });
  }
  return results;
}

// ---- 関数レベルの時間比較 ----

export function diffFuncTimings(
  oldTimings: FuncTimingSummary[],
  newTimings: FuncTimingSummary[],
): FuncTimingDiff[] {
  const newMap = new Map(newTimings.map(t => [t.name, t]));
  const result: FuncTimingDiff[] = [];
  for (const ot of oldTimings) {
    const nt = newMap.get(ot.name);
    if (!nt) continue;
    const count = Math.max(ot.count, nt.count);
    const ratio  = ot.medianMs > 0 ? +(nt.medianMs / ot.medianMs).toFixed(3) : 0;
    result.push({
      name: ot.name,
      oldMedianMs: ot.medianMs,
      newMedianMs: nt.medianMs,
      count,
      ratioNewOld: ratio,
      lowConfidence: count < MIN_CALL_COUNT_FOR_TIMING,
    });
  }
  return result.sort((a, b) => b.ratioNewOld - a.ratioNewOld);
}

// ---- 破壊層の判定 ----

export function isSignificantlySlower(funcTimingDiff: FuncTimingDiff[]): boolean {
  return funcTimingDiff.some(
    ft => !ft.lowConfidence && ft.ratioNewOld > TIME_RATIO_THRESHOLD
  );
}

export function classifyBreakageLayer(
  oldS: VersionStats,
  newS: VersionStats,
  comparisons: CallComparison[],
  _funcTimingDiff: FuncTimingDiff[],
): BreakageLayer {
  const oldPassed = oldS.failed === 0;
  const newPassed = newS.failed === 0;

  if (oldPassed && newPassed)   return 'none';
  if (!oldPassed && !newPassed) return 'pre-existing';
  if (!oldPassed && newPassed)  return 'fixed';

  // oldPassed && !newPassed → 退行 → 層を判定
  const fd = newS.failureDetail;

  // 真のタイムアウト・OOMは層3で確定
  if (newS.timedOut || fd?.kind === 'Timeout') return 'layer3-time';
  if (fd?.kind === 'OOM')                      return 'layer3-memory';

  // ツール起因エラー: dynpair- パスの漏れ、または npm パッケージ不在
  // 修正1（npm install）後は大幅に減るが、残ったものは「破壊」として数えない
  if (fd?.kind === 'ToolError') return 'tool-error';

  const significant = comparisons.filter(c => c.comparison === 'different');
  const ulpLevel    = comparisons.filter(c => c.comparison === 'ulp-diff');

  // ランタイムエラー系（TypeError等、Other）: 関数が正常完了しなかった可能性がある。
  // 戻り値差ゼロ＝入出力等価とは言えないため layer3 には流さない。
  // 戻り値の差が観測できた場合のみ layer2 に分類し、それ以外は runtime-error とする。
  if (fd?.kind === 'Other') {
    if (significant.length > 0) return 'layer2';
    return 'runtime-error';
  }

  // AssertionError / その他の失敗: 戻り値の差で判定
  if (significant.length > 0) return 'layer2';
  if (ulpLevel.length > 0)    return 'layer3-precision';

  // 戻り値が等価で非機能的変化の証拠がない。
  // 壁時計時間は測定ノイズが多く層3-time に使えないため消去法判定はしない。
  return 'unknown';
}

// ---- 単一ペア解析 ----

export function analyzePair(entry: DiffEntry, dataDir: string, runsN: number): PairDynResult {
  const pairDir    = path.join(dataDir, entry.pairId);
  const clientRoot = path.join(pairDir, 'client');  // 元の client (読み取りのみ)

  // テストコマンドとファイルは元のディレクトリから読む（書き込みなし）
  const testCmd = getTestCommand(clientRoot);
  if (!testCmd) return base(entry, false, '', null, null, [], [], 'unknown', false, 'skip');

  const testFiles = findTestFiles(clientRoot, entry.pkg);
  if (testFiles.length === 0) return base(entry, false, testCmd, null, null, [], [], 'unknown', false, 'skip');

  // 作業用コピーを一時ディレクトリに作成（元の client は一切変更しない）
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'dynpair-'));
  try {
    const tmpClient = path.join(tmpBase, 'client');
    fs.cpSync(clientRoot, tmpClient, { recursive: true });

    // 作業コピーに依存関係をインストール
    try {
      installDeps(tmpClient);
    } catch (err) {
      return base(entry, true, testCmd, null, null, [], [], 'unknown', false, 'error', String(err));
    }

    const instrPath = path.join(tmpBase, 'instrument.js');
    const callsFile = path.join(tmpBase, 'calls.json');
    fs.writeFileSync(instrPath, createInstrumentContent(entry.pkg, callsFile));

    // ESM パッケージ検出: "type":"module" がある場合は --experimental-loader を追加
    // installDeps 後の node_modules を参照する（lib_new/ は pipeline の cleanup で消えている場合がある）
    const installedPkgJson = path.join(tmpClient, 'node_modules', entry.pkg, 'package.json');
    let nodeOptions = `--require ${instrPath}`;
    if (fs.existsSync(installedPkgJson)) {
      try {
        const pkgMeta = JSON.parse(fs.readFileSync(installedPkgJson, 'utf8'));
        if (pkgMeta.type === 'module') {
          const esmLoaderPath = path.join(tmpBase, 'esm-loader.mjs');
          fs.writeFileSync(esmLoaderPath, createEsmLoaderContent(entry.pkg, callsFile));
          nodeOptions += ` --experimental-loader ${esmLoaderPath}`;
        }
      } catch {}
    }

    // ---- 発見ウォームアップ: 新バージョンで実行し対象関数を呼ぶテストを特定 ----
    // unknown フレームワークはトラッカーが機能しないためスキップ（全テスト実行にフォールバック）
    const framework = detectFramework(tmpClient);
    let effectiveTestCmd = testCmd;
    if (framework !== 'unknown') {
      const trackerFile = path.join(tmpBase, 'test-tracker.js');
      fs.writeFileSync(trackerFile, createUniversalTestTrackerContent());
      installLibraryVersion(tmpClient, entry.pkg, entry.newVersion);
      const testNames = runDiscoveryWarmup(
        tmpClient, testCmd, trackerFile, tmpBase, entry.pkg,
      );
      if (testNames.size > 0) {
        effectiveTestCmd = buildFilteredTestCmd(testCmd, framework, testNames);
      }
    }

    const oldStats = runVersion(tmpClient, effectiveTestCmd, callsFile, nodeOptions,
      entry.pkg, entry.oldVersion, runsN);
    const newStats = runVersion(tmpClient, effectiveTestCmd, callsFile, nodeOptions,
      entry.pkg, entry.newVersion, runsN);

    const testRegressed  = oldStats.failed === 0 && newStats.failed > 0;
    const testImproved   = oldStats.failed > 0  && newStats.failed === 0;
    const timeDelta      = +(newStats.medianWallMs - oldStats.medianWallMs).toFixed(2);
    const callComparisons = compareCallSets(oldStats.calls, newStats.calls);
    const funcTimingDiff  = diffFuncTimings(oldStats.funcTimings, newStats.funcTimings);
    const instrumentWorked = oldStats.calls.length > 0 || newStats.calls.length > 0;
    const breakageLayer   = classifyBreakageLayer(oldStats, newStats, callComparisons, funcTimingDiff);

    return {
      ...base(entry, true, testCmd, oldStats, newStats, callComparisons, funcTimingDiff, breakageLayer, instrumentWorked, 'ok'),
      testRegressed, testImproved, timeDeltaMs: timeDelta,
    };
  } catch (err) {
    return base(entry, true, testCmd, null, null, [], [], 'unknown', false, 'error', String(err));
  } finally {
    // 一時コピーを削除（元の client は無変更のまま）
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
}

function base(
  e: DiffEntry,
  hasTests: boolean,
  testCommand: string,
  oldS: VersionStats | null,
  newS: VersionStats | null,
  callComparisons: CallComparison[],
  funcTimingDiff: FuncTimingDiff[],
  breakageLayer: BreakageLayer,
  instrumentWorked: boolean,
  status: PairDynResult['status'],
  error?: string,
): PairDynResult {
  return {
    pairId: e.pairId, pkg: e.pkg, newVersion: e.newVersion, oldVersion: e.oldVersion,
    hasTests, testCommand, old: oldS, new: newS,
    testRegressed: false, testImproved: false, timeDeltaMs: null,
    callComparisons, funcTimingDiff, breakageLayer, instrumentWorked,
    status, ...(error ? { error } : {}),
  };
}

// ---- バッチ処理 ----

async function runBatch(options: { pkgFilter?: Set<string>; force?: boolean; runsN?: number; dataDir?: string; resultDir?: string; concurrency?: number }): Promise<void> {
  const { pkgFilter, force = false, runsN = 3, concurrency = DEFAULT_CONCURRENCY } = options;

  const dataDir   = options.dataDir   ?? path.resolve(__dirname, '../data');
  const resultDir = options.resultDir ?? path.resolve(__dirname, '../result');
  const { entries: allEntries } =
    JSON.parse(fs.readFileSync(path.join(resultDir, 'diff-results.json'), 'utf8')) as { entries: DiffEntry[] };

  const targets = allEntries.filter(e =>
    e.bodyChanged && e.status === 'ok' &&
    (!pkgFilter || [...pkgFilter].some(p => e.pairId.startsWith(p.replace(/[@/]/g, '_') + '__')))
  );

  const uncached: DiffEntry[] = [];
  let skipped = 0;
  for (const entry of targets) {
    if (!force && fs.existsSync(path.join(dataDir, entry.pairId, 'dynamic.json'))) {
      skipped++;
    } else {
      uncached.push(entry);
    }
  }

  console.log(`対象: ${targets.length}件 (新規: ${uncached.length} / スキップ: ${skipped} / 並列数: ${concurrency} / warmup+${runsN}回測定)\n`);

  let computed = 0, done = 0;

  if (uncached.length > 0) {
    const pool = new WorkerPool<{ entry: DiffEntry; dataDir: string; runsN: number }, { pairId: string; status: string }>(
      __filename, concurrency,
    );

    await Promise.all(uncached.map(entry =>
      pool.submit({ entry, dataDir, runsN }).then(result => {
        done++;
        if (result.status !== 'skip') computed++;
        else skipped++;
        if (done % 100 === 0 || done === uncached.length) {
          console.log(`進捗: ${skipped + done}/${targets.length} (実行: ${computed} / スキップ: ${skipped})`);
        }
      }).catch(err => {
        done++;
        console.error(`[error] ${entry.pairId}: ${err instanceof Error ? err.message : String(err)}`);
      })
    ));

    await pool.close();
  }

  // 全エントリをマージ
  const merged: PairDynResult[] = [];
  for (const e of allEntries) {
    if (!e.bodyChanged || e.status !== 'ok') continue;
    const c = path.join(dataDir, e.pairId, 'dynamic.json');
    if (fs.existsSync(c)) merged.push(JSON.parse(fs.readFileSync(c, 'utf8')));
  }

  const ok      = merged.filter(e => e.status === 'ok');
  const byLayer = Object.fromEntries(
    ['none','layer2','layer3-time','layer3-precision','layer3-memory','fixed','pre-existing','tool-error','runtime-error','unknown']
      .map(l => [l, ok.filter(e => e.breakageLayer === l).length])
  );

  // old.calls / new.calls は individual dynamic.json に保持されているので
  // サマリファイルからは除去して文字列長制限 (RangeError) を回避する
  const slimEntries = merged.map(e => {
    const slim: Record<string, unknown> = { ...e };
    if (slim['old'] && typeof slim['old'] === 'object') {
      slim['old'] = { ...(slim['old'] as object), calls: [] };
    }
    if (slim['new'] && typeof slim['new'] === 'object') {
      slim['new'] = { ...(slim['new'] as object), calls: [] };
    }
    return slim;
  });

  const out = {
    analyzedAt: new Date().toISOString(),
    summary: {
      total: merged.length,
      ok: ok.length,
      noTests: merged.filter(e => e.status === 'skip').length,
      error:   merged.filter(e => e.status === 'error').length,
      byBreakageLayer: byLayer,
    },
    entries: slimEntries,
  };

  fs.writeFileSync(path.join(resultDir, 'dynamic-results.json'), JSON.stringify(out));

  console.log(`\n=== バッチ完了 ===`);
  console.log(`実行: ${computed}件 / スキップ: ${skipped}件`);
  console.log(`テストあり(ok): ${ok.length} / テストなし: ${out.summary.noTests} / エラー: ${out.summary.error}`);
  console.log(`破壊層分類:`, byLayer);
  console.log(`結果: ${path.join(resultDir, 'dynamic-results.json')}`);
}

// ---- ワーカーモード ----
if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', (task: { entry: DiffEntry; dataDir: string; runsN: number } | null) => {
    if (task === null) { process.exit(0); }
    const { entry, dataDir, runsN } = task!;
    const cachePath = path.join(dataDir, entry.pairId, 'dynamic.json');

    const result = analyzePair(entry, dataDir, runsN);
    fs.writeFileSync(cachePath, JSON.stringify(result, null, 2));
    parentPort!.postMessage({ pairId: result.pairId, status: result.status });
  });
}

// ---- CLI ----
// npx tsx src/dynamic.ts                           # 全件
// npx tsx src/dynamic.ts --pkg big.js              # パッケージ単位
// npx tsx src/dynamic.ts --pkg big.js --runs 2     # 2回測定
// npx tsx src/dynamic.ts --force                   # 強制再実行
// npx tsx src/dynamic.ts --concurrency 4           # 並列数指定

if (require.main === module) {
  const args    = process.argv.slice(2);
  const get     = (f: string) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : undefined; };
  const pkgArg       = get('--pkg');
  const runsArg      = get('--runs');
  const dataDirArg   = get('--data-dir');
  const resultDirArg = get('--result-dir');
  const concArg      = get('--concurrency');
  runBatch({
    pkgFilter:   pkgArg ? new Set(pkgArg.split(',').map(s => s.trim())) : undefined,
    force:       args.includes('--force'),
    runsN:       runsArg ? parseInt(runsArg) : 3,
    dataDir:     dataDirArg   ? path.resolve(dataDirArg)   : undefined,
    resultDir:   resultDirArg ? path.resolve(resultDirArg) : undefined,
    concurrency: concArg ? parseInt(concArg) : undefined,
  }).catch(err => { console.error(err); process.exit(1); });
}
