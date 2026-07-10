import { Project, SyntaxKind, SourceFile } from 'ts-morph';
import * as path from 'path';
import * as fs from 'fs';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

// ---- 型定義 ----

interface AnalysisResult {
  /** クライアントがimportした名前(ライブラリ関数との照合前) */
  importedNames: string[];
  /** 到達した関数名 -> 最小深さ */
  functions: Map<string, number>;
  /** 深さ上限に達して打ち切られた関数 */
  truncatedAtLimit: string[];
  /** 動的呼び出し(obj[name]()等)を含む関数 */
  dynamicCallSites: Array<{ caller: string; depth: number }>;
}

// ---- module.exports のターゲット名を解決 ----
// module.exports = Promise  → 'Promise'
// module.exports = function shallowEqual(){} → 'shallowEqual'
// それ以外 → null

export function resolveModuleExportsName(libraryFile: SourceFile): string | null {
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    const right = bin.getRight();
    if (right.getKind() === SyntaxKind.Identifier) {
      return right.getText();
    }
    if (right.getKind() === SyntaxKind.FunctionExpression) {
      return (right as any).getName?.() ?? null;
    }
  }
  return null;
}

// ---- module.exports = require('./X') の再エクスポートを解決 ----

export function resolveReExportFile(libraryFile: SourceFile): SourceFile | null {
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    let right = bin.getRight();
    // module.exports = exports = require('./X') のような二重代入
    if (right.getKind() === SyntaxKind.BinaryExpression) {
      right = (right as any).getRight();
    }
    if (right.getKind() !== SyntaxKind.CallExpression) continue;
    const callFn = (right as any).getExpression();
    if (callFn.getKind() !== SyntaxKind.Identifier || callFn.getText() !== 'require') continue;
    const args = (right as any).getArguments();
    if (args.length === 0 || args[0].getKind() !== SyntaxKind.StringLiteral) continue;
    const specifier = args[0].getLiteralText() as string;
    if (!specifier.startsWith('.')) continue;
    const base = path.resolve(path.dirname(libraryFile.getFilePath()), specifier);
    for (const candidate of [base, base + '.js', path.join(base, 'index.js')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return libraryFile.getProject().addSourceFileAtPath(candidate);
      }
    }
  }
  return null;
}

// ---- import 解析 ----

export function matchesLibrary(
  specifier: string,
  libraryFilePath: string,
  clientDir: string,
  libraryPackageName?: string
): boolean {
  // パッケージ名でのマッチ: 'acorn' or 'acorn/acorn'(サブパス)
  if (libraryPackageName != null) {
    if (specifier === libraryPackageName || specifier.startsWith(libraryPackageName + '/')) {
      return true;
    }
  }
  // 相対パスでのマッチ
  const resolved = path.resolve(clientDir, specifier);
  return (
    resolved === libraryFilePath ||
    resolved + '.js' === libraryFilePath ||
    resolved + '.ts' === libraryFilePath
  );
}

export function extractImportedFunctions(
  clientFiles: SourceFile[],
  libraryFile: SourceFile,
  libraryPackageName?: string
): string[] {
  const imported = new Set<string>();
  const libraryFilePath = libraryFile.getFilePath();

  for (const clientFile of clientFiles) {
    const clientDir = path.dirname(clientFile.getFilePath());

    // --- ESM import ---
    for (const importDecl of clientFile.getImportDeclarations()) {
      const specifier = importDecl.getModuleSpecifierValue();
      if (!matchesLibrary(specifier, libraryFilePath, clientDir, libraryPackageName)) continue;

      for (const namedImport of importDecl.getNamedImports()) {
        imported.add(namedImport.getName());
      }
      const defaultImport = importDecl.getDefaultImport();
      if (defaultImport) {
        // CommonJS モジュールの場合は実際の export 名で解決(import agent from 'agent-base' → 'Agent')
        const exportedName = resolveModuleExportsName(libraryFile);
        imported.add(exportedName ?? defaultImport.getText());
      }
    }

    // --- CommonJS require ---
    const requireCalls = clientFile.getDescendantsOfKind(SyntaxKind.CallExpression).filter(call => {
      const expr = call.getExpression();
      if (expr.getKind() !== SyntaxKind.Identifier || expr.getText() !== 'require') return false;
      const args = call.getArguments();
      if (args.length === 0 || args[0].getKind() !== SyntaxKind.StringLiteral) return false;
      const specifier = (args[0] as any).getLiteralText() as string;
      return matchesLibrary(specifier, libraryFilePath, clientDir, libraryPackageName);
    });

    for (const call of requireCalls) {
      const parent = call.getParent();
      if (!parent) continue;

      if (parent.getKind() === SyntaxKind.VariableDeclaration) {
        const nameNode = (parent as any).getNameNode();
        if (nameNode.getKind() === SyntaxKind.ObjectBindingPattern) {
          // const { parse, walk } = require('acorn')
          for (const element of (nameNode as any).getElements()) {
            imported.add(element.getName());
          }
        } else {
          const varName = nameNode.getText();
          // var acorn = require('acorn') → acorn.parse(...) スタイル
          clientFile.getDescendantsOfKind(SyntaxKind.PropertyAccessExpression)
            .filter(pa => pa.getExpression().getText() === varName)
            .forEach(pa => imported.add(pa.getName()));
          // var through = require('through') → through(...) 直接呼び出しスタイル
          const isDirectlyCalled = clientFile.getDescendantsOfKind(SyntaxKind.CallExpression)
            .some(call => {
              const expr = call.getExpression();
              return expr.getKind() === SyntaxKind.Identifier && expr.getText() === varName;
            });
          // var X = require('pkg') → new X() コンストラクタ呼び出しスタイル
          const isConstructorCalled = clientFile.getDescendantsOfKind(SyntaxKind.NewExpression)
            .some(ne => {
              const expr = ne.getExpression();
              return expr.getKind() === SyntaxKind.Identifier && expr.getText() === varName;
            });
          if (isDirectlyCalled || isConstructorCalled) {
            // module.exports = Promise のような代入があれば実際の関数名、無名関数なら __default__
            const exportedName = resolveModuleExportsName(libraryFile);
            imported.add(exportedName ?? '__default__');
          }
        }
      } else if (parent.getKind() === SyntaxKind.PropertyAccessExpression) {
        // require('acorn').parse または require('acorn/acorn_loose').parse_dammit
        imported.add((parent as any).getName());
      }
    }
  }

  return [...imported];
}

// ---- ライブラリ内の全関数を収集 ----
// 対応パターン:
//   1. function foo() {}
//   2. var foo = function() {} / () => {}
//   3. exports.foo = function() {}
//   4. var alias = exports; alias.foo = function() {}  (globule パターン)
//   5. module.exports = function name(){}              (名前付きデフォルト export)
//   6. module.exports = function(){}                   (__default__ として登録)
// + re-export: module.exports = require('./X') → X のファイルを再帰的に解析

function collectFunctionsFromFile(libraryFile: SourceFile, functions: Map<string, any>): void {
  // 1. function 宣言(IIFE 内部も含む)
  for (const func of libraryFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    const name = func.getName();
    if (name) functions.set(name, func);
  }

  // 2. var/const foo = function() {} または () => {}
  for (const varDecl of libraryFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const nameNode = varDecl.getNameNode();
    if (nameNode.getKind() !== SyntaxKind.Identifier) continue;
    const initializer = varDecl.getInitializer();
    if (!initializer) continue;
    const k = initializer.getKind();
    if (k === SyntaxKind.FunctionExpression || k === SyntaxKind.ArrowFunction) {
      functions.set(nameNode.getText(), initializer);
    }
  }

  // 3+4. exports.foo / exportsAlias.foo = function() {}
  // まず exports エイリアスを収集 (var X = exports or var X = module.exports)
  const exportsAliases = new Set<string>(['exports', 'module.exports']);
  for (const varDecl of libraryFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const nameNode = varDecl.getNameNode();
    if (nameNode.getKind() !== SyntaxKind.Identifier) continue;
    const init = varDecl.getInitializer();
    if (!init) continue;
    const initText = init.getText();
    if (initText === 'exports' || initText === 'module.exports') {
      exportsAliases.add(nameNode.getText());
    }
  }
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const left = bin.getLeft();
    const right = bin.getRight();
    if (left.getKind() !== SyntaxKind.PropertyAccessExpression) continue;
    const rk = right.getKind();
    if (rk !== SyntaxKind.FunctionExpression && rk !== SyntaxKind.ArrowFunction) continue;
    const prop = left.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    if (exportsAliases.has(prop.getExpression().getText())) {
      functions.set(prop.getName(), right);
    }
  }

  // 5+6. module.exports = function name(){} or function(){}
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    const right = bin.getRight();
    if (right.getKind() !== SyntaxKind.FunctionExpression && right.getKind() !== SyntaxKind.ArrowFunction) continue;
    const funcName: string | null = right.getKind() === SyntaxKind.FunctionExpression
      ? ((right as any).getName?.() ?? null)
      : null;
    const key = funcName ?? '__default__';
    if (!functions.has(key)) functions.set(key, right);
    break;
  }

  // 7. module.exports = { key: func, key: () => {} } (object literal export)
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    const right = bin.getRight();
    if (right.getKind() !== SyntaxKind.ObjectLiteralExpression) continue;
    for (const prop of (right as any).getProperties()) {
      if (prop.getKind() !== SyntaxKind.PropertyAssignment) continue;
      const key = (prop as any).getName() as string;
      const value = (prop as any).getInitializer();
      const vk = value.getKind();
      if (vk === SyntaxKind.FunctionExpression || vk === SyntaxKind.ArrowFunction) {
        functions.set(key, value);
      } else if (vk === SyntaxKind.Identifier) {
        // { message: formatMessage } → 内部関数名 formatMessage を外部名 message に再マップ
        const innerName = value.getText() as string;
        if (functions.has(innerName)) functions.set(key, functions.get(innerName));
      }
    }
    break;
  }
}

export function collectLibraryFunctions(libraryFile: SourceFile): Map<string, any> {
  const functions = new Map<string, any>();
  const target = resolveReExportFile(libraryFile) ?? libraryFile;
  collectFunctionsFromFile(target, functions);
  return functions;
}

// ---- 依存追跡(BFS) ----

export function trackDependencies(
  startFunctions: string[],
  allFunctions: Map<string, any>,
  maxDepth: number
): AnalysisResult {
  const visited = new Map<string, number>();
  const queued = new Set<string>();
  const truncatedAtLimit: string[] = [];
  const dynamicCallSites: Array<{ caller: string; depth: number }> = [];

  const queue: Array<{ name: string; depth: number }> = [];

  for (const fn of startFunctions) {
    if (allFunctions.has(fn) && !queued.has(fn)) {
      queue.push({ name: fn, depth: 0 });
      queued.add(fn);
    }
  }

  while (queue.length > 0) {
    const { name, depth } = queue.shift()!;
    if (visited.has(name)) continue;
    visited.set(name, depth);

    if (depth >= maxDepth) {
      truncatedAtLimit.push(name);
      continue;
    }

    const funcDecl = allFunctions.get(name)!;
    const callExprs = funcDecl.getDescendantsOfKind(SyntaxKind.CallExpression);

    for (const call of callExprs) {
      const expr = call.getExpression();
      const kind = expr.getKind();

      if (kind === SyntaxKind.Identifier) {
        const calleeName = expr.getText();
        if (allFunctions.has(calleeName) && !queued.has(calleeName)) {
          queue.push({ name: calleeName, depth: depth + 1 });
          queued.add(calleeName);
        }
      } else if (kind === SyntaxKind.ElementAccessExpression) {
        dynamicCallSites.push({ caller: name, depth });
      }
    }
  }

  return { importedNames: startFunctions, functions: visited, truncatedAtLimit, dynamicCallSites };
}

// ---- 出力 ----

function printResults(
  result: AnalysisResult,
  allFunctions: Map<string, any>,
  maxDepth: number
): void {
  const byDepth = new Map<number, string[]>();
  for (const [name, depth] of result.functions) {
    if (!byDepth.has(depth)) byDepth.set(depth, []);
    byDepth.get(depth)!.push(name);
  }

  const depthLevels = [...byDepth.keys()].sort((a, b) => a - b);

  console.log('=== 対象関数と深さ ===');
  for (const d of depthLevels) {
    const fns = byDepth.get(d)!.sort();
    console.log(`深さ${d}: ${fns.join(', ')}`);
  }

  console.log('\n=== 深さの分布 ===');
  for (const d of depthLevels) {
    const count = byDepth.get(d)!.length;
    console.log(`深さ${d}: ${count}個`);
  }
  console.log(`合計: ${result.functions.size}個`);

  const excluded = [...allFunctions.keys()].filter(n => !result.functions.has(n));
  if (excluded.length > 0) {
    console.log(`\n=== 対象外(import経路なし) ===`);
    console.log(excluded.sort().join(', '));
  }

  if (result.truncatedAtLimit.length > 0) {
    console.log(`\n=== 深さ上限(${maxDepth})で打ち切り ===`);
    console.log(result.truncatedAtLimit.join(', '));
    console.log('※ これらの関数の依存先は追跡されていない');
  }

  if (result.dynamicCallSites.length > 0) {
    console.log(`\n=== 追跡不能な動的呼び出し ===`);
    for (const { caller, depth } of result.dynamicCallSites) {
      console.log(`  ${caller}(深さ${depth}) 内に動的呼び出しあり`);
    }
  }
}

// ---- エントリーポイント ----

export function analyze(options: {
  /** クライアントのファイルパス、またはディレクトリパス(全.ts/.jsをスキャン) */
  clientPath: string;
  /** ライブラリのエントリーファイルパス */
  libraryPath: string;
  /** npm パッケージ名('big.js'等)。指定するとパッケージ名でのimportもマッチ */
  libraryPackageName?: string;
  maxDepth?: number;
}): AnalysisResult {
  const { clientPath, libraryPath, libraryPackageName, maxDepth = 10 } = options;

  const project = new Project({
    compilerOptions: { allowJs: true, checkJs: false, noEmit: true },
    skipAddingFilesFromTsConfig: true,
  });

  // クライアント: ファイル or ディレクトリ
  let clientFiles: SourceFile[];
  const stat = fs.statSync(clientPath);
  if (stat.isDirectory()) {
    const tsFiles = fs.readdirSync(clientPath, { recursive: true, encoding: 'utf8' })
      .filter((f): f is string => {
        if (typeof f !== 'string') return false;
        if (!/\.(ts|js)$/.test(f) || f.includes('node_modules')) return false;
        return fs.statSync(path.join(clientPath, f)).isFile();
      });
    clientFiles = tsFiles.map(f => project.addSourceFileAtPath(path.join(clientPath, f)));
    console.log(`クライアント: ${clientPath}/ (${clientFiles.length}ファイル)`);
  } else {
    clientFiles = [project.addSourceFileAtPath(clientPath)];
    console.log(`クライアント: ${clientPath}`);
  }

  const libraryFile = project.addSourceFileAtPath(libraryPath);
  console.log(`ライブラリ  : ${libraryPath}`);
  if (libraryPackageName) console.log(`パッケージ名: ${libraryPackageName}`);
  console.log(`深さ上限    : ${maxDepth}\n`);

  // 1. import 解析
  const importedFunctions = extractImportedFunctions(clientFiles, libraryFile, libraryPackageName);
  console.log(`importされた関数: ${importedFunctions.length > 0 ? importedFunctions.join(', ') : '(なし)'}`);

  // 2. ライブラリの全関数収集(ネスト込み)
  const allFunctions = collectLibraryFunctions(libraryFile);
  console.log(`ライブラリ定義関数(${allFunctions.size}個): ${[...allFunctions.keys()].join(', ')}\n`);

  // 3. 依存追跡
  const result = trackDependencies(importedFunctions, allFunctions, maxDepth);

  // 4. 出力
  printResults(result, allFunctions, maxDepth);

  return result;
}

// ---- バッチ結果の型 ----

export interface BatchEntry {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  importedFunctions: string[];
  reachableFunctions: Array<{ name: string; depth: number }>;
  depthDistribution: Record<number, number>;
  truncatedAtLimit: string[];
  status: 'ok' | 'error';
  error?: string;
}

// ---- data/ 配下の全取得済みペアを一括解析 ----

export function resolveLibraryEntry(libDir: string): string {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(libDir, 'package.json'), 'utf8'));

  // exports フィールドを優先: { ".": { "require": "...", "default": "..." } } 等
  const exp = pkgJson.exports;
  if (exp) {
    let candidate: string | null = null;
    if (typeof exp === 'string') {
      candidate = exp;
    } else if (typeof exp === 'object' && exp !== null) {
      const dot = exp['.'] ?? exp;
      if (typeof dot === 'string') candidate = dot;
      else if (typeof dot === 'object' && dot !== null) {
        // require > default > import の優先度（静的解析は CJS を優先）
        candidate = dot['require'] ?? dot['default'] ?? dot['import'] ?? null;
        if (typeof candidate !== 'string') candidate = null;
      }
    }
    if (candidate) {
      const base = path.join(libDir, candidate);
      for (const c of [base, base + '.js', path.join(base, 'index.js')]) {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
      }
    }
  }

  const main = pkgJson.main ?? 'index.js';
  const base = path.join(libDir, main);
  // Node.js と同様に拡張子なしの場合は .js を試す
  for (const candidate of [base, base + '.js', path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`File not found: ${base}`);
}

export function resolveClientDir(pairDir: string): string {
  const srcDir = path.join(pairDir, 'client', 'src');
  return fs.existsSync(srcDir) ? srcDir : path.join(pairDir, 'client');
}

// result/analysis-results.json からペアごとキャッシュを初期化(初回移行用)
function seedCacheFromResult(dataDir: string, resultPath: string): void {
  if (!fs.existsSync(resultPath)) return;
  const { entries } = JSON.parse(fs.readFileSync(resultPath, 'utf8')) as { entries: BatchEntry[] };
  let seeded = 0;
  for (const entry of entries) {
    const cachePath = path.join(dataDir, entry.pairId, 'analysis.json');
    if (!fs.existsSync(cachePath) && fs.existsSync(path.join(dataDir, entry.pairId))) {
      fs.writeFileSync(cachePath, JSON.stringify(entry, null, 2));
      seeded++;
    }
  }
  if (seeded > 0) console.log(`[migrate] ${seeded}件のキャッシュを既存結果から初期化しました\n`);
}

async function runBatch(dataDir: string, maxDepth: number, options: {
  pkgFilter?: Set<string>;
  force?: boolean;
  resultDir?: string;
  concurrency?: number;
} = {}): Promise<void> {
  const { pkgFilter, force = false, concurrency = DEFAULT_CONCURRENCY, resultDir: _resultDir } = options;
  const resultDir = _resultDir ?? path.resolve(__dirname, '../result');
  const resultPath = path.join(resultDir, 'analysis-results.json');

  if (!force) seedCacheFromResult(dataDir, resultPath);

  const allPairs = fs.readdirSync(dataDir)
    .filter(name => fs.existsSync(path.join(dataDir, name, 'meta.json')));

  const targetPairs = pkgFilter
    ? allPairs.filter(pairId =>
        [...pkgFilter].some(p => pairId.startsWith(p.replace(/[@/]/g, '_') + '__'))
      )
    : allPairs;

  // スキップ対象を事前に振り分け
  const uncached: string[] = [];
  let skipped = 0;
  for (const pairId of targetPairs) {
    if (!force && fs.existsSync(path.join(dataDir, pairId, 'analysis.json'))) {
      skipped++;
    } else {
      uncached.push(pairId);
    }
  }

  console.log(`対象: ${targetPairs.length}件 / 全: ${allPairs.length}件 (新規: ${uncached.length} / スキップ: ${skipped} / 並列数: ${concurrency})\n`);

  let computed = 0, errored = 0, done = 0;

  if (uncached.length > 0) {
    const pool = new WorkerPool<{ pairId: string; dataDir: string; maxDepth: number }, { pairId: string; status: string }>(
      __filename, concurrency,
    );

    await Promise.all(uncached.map(pairId =>
      pool.submit({ pairId, dataDir, maxDepth }).then(result => {
        done++;
        if (result.status === 'ok') computed++; else errored++;
        if (done % 500 === 0 || done === uncached.length) {
          console.log(`進捗: ${skipped + done}/${targetPairs.length} (新規: ${computed} / エラー: ${errored})`);
        }
      }).catch(err => {
        done++;
        errored++;
        console.error(`[error] ${pairId}: ${err instanceof Error ? err.message : String(err)}`);
      })
    ));

    await pool.close();
  }

  // 全ペアの analysis.json をマージして result/analysis-results.json を更新
  const entries: BatchEntry[] = [];
  for (const pairId of allPairs) {
    const cachePath = path.join(dataDir, pairId, 'analysis.json');
    if (fs.existsSync(cachePath)) {
      entries.push(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
    }
  }

  fs.mkdirSync(resultDir, { recursive: true });
  fs.writeFileSync(resultPath, JSON.stringify({ analyzedAt: new Date().toISOString(), entries }, null, 2));

  console.log(`\n=== バッチ完了 ===`);
  console.log(`新規解析: ${computed}件 / スキップ: ${skipped}件 / エラー: ${errored}件`);
  console.log(`総エントリ: ${entries.length}件`);
  console.log(`結果: ${resultPath}`);
}

// ---- ワーカーモード ----
if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', (task: { pairId: string; dataDir: string; maxDepth: number } | null) => {
    if (task === null) { process.exit(0); }
    const { pairId, dataDir, maxDepth } = task;
    const pairDir   = path.join(dataDir, pairId);
    const cachePath = path.join(pairDir, 'analysis.json');

    let entry: BatchEntry;
    try {
      const meta        = JSON.parse(fs.readFileSync(path.join(pairDir, 'meta.json'), 'utf8'));
      const libraryPath = resolveLibraryEntry(path.join(pairDir, 'lib_new'));
      const clientPath  = resolveClientDir(pairDir);
      const pkg         = meta.csvRow.L__npm_pkg as string;
      const result      = analyze({ clientPath, libraryPath, libraryPackageName: pkg, maxDepth });

      const depthDist: Record<number, number> = {};
      for (const depth of result.functions.values()) {
        depthDist[depth] = (depthDist[depth] ?? 0) + 1;
      }
      entry = {
        pairId, pkg,
        newVersion:         meta.newVersion,
        oldVersion:         meta.oldVersion,
        importedFunctions:  result.importedNames,
        reachableFunctions: [...result.functions.entries()]
                              .map(([name, depth]) => ({ name, depth }))
                              .sort((a, b) => a.depth - b.depth),
        depthDistribution:  depthDist,
        truncatedAtLimit:   result.truncatedAtLimit,
        status: 'ok',
      };
    } catch (err) {
      let meta: Record<string, any> = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(pairDir, 'meta.json'), 'utf8')); } catch {}
      entry = {
        pairId,
        pkg:               meta.csvRow?.L__npm_pkg ?? '',
        newVersion:        meta.newVersion ?? '',
        oldVersion:        meta.oldVersion ?? '',
        importedFunctions: [],
        reachableFunctions:[],
        depthDistribution: {},
        truncatedAtLimit:  [],
        status: 'error',
        error:  err instanceof Error ? err.message : String(err),
      };
    }

    fs.writeFileSync(cachePath, JSON.stringify(entry, null, 2));
    parentPort!.postMessage({ pairId, status: entry.status });
  });
}

// ---- CLI ----
// 引数なし    → fixture モード
// --data      → data/ 配下の全ペアを一括解析
// --client .. → 単一ペア指定

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (flag: string) => {
    const i = args.indexOf(flag);
    return i !== -1 ? args[i + 1] : undefined;
  };

  if (args.length === 0) {
    analyze({
      clientPath:  path.resolve(__dirname, '../fixtures/client/app.js'),
      libraryPath: path.resolve(__dirname, '../fixtures/library/index.js'),
      maxDepth: 10,
    });
  } else if (args.includes('--data')) {
    const dataDirArg   = get('--data-dir');
    const resultDirArg = get('--result-dir');
    const dataDir   = dataDirArg   ? path.resolve(dataDirArg)   : path.resolve(__dirname, '../data');
    const resultDir = resultDirArg ? path.resolve(resultDirArg) : undefined;
    const depth       = get('--depth');
    const pkgArg      = get('--pkg');
    const concurrency = get('--concurrency') ? parseInt(get('--concurrency')!) : undefined;
    const force       = args.includes('--force');
    const pkgFilter   = pkgArg ? new Set(pkgArg.split(',').map(s => s.trim())) : undefined;
    runBatch(dataDir, depth ? parseInt(depth) : 10, { pkgFilter, force, resultDir, concurrency })
      .catch(err => { console.error(err); process.exit(1); });
  } else {
    const clientPath  = get('--client')  ?? '';
    const libraryPath = get('--library') ?? '';
    const pkg         = get('--pkg');
    const depth       = get('--depth');

    if (!clientPath || !libraryPath) {
      console.error('使い方:');
      console.error('  tsx src/analyzer.ts                                                       # fixture');
      console.error('  tsx src/analyzer.ts --data [--pkg p1,p2] [--force] [--depth N] [--concurrency N]');
      console.error('  tsx src/analyzer.ts --client <path> --library <file> [--pkg <name>] [--depth N]');
      process.exit(1);
    }

    analyze({
      clientPath:         path.resolve(clientPath),
      libraryPath:        path.resolve(libraryPath),
      libraryPackageName: pkg,
      maxDepth:           depth ? parseInt(depth) : 10,
    });
  }
}
