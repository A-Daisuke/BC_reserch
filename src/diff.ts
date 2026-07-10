import { Project, SyntaxKind, SourceFile, Node } from 'ts-morph';
import * as path from 'path';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

// ---- 型定義 ----

interface FuncDiff {
  name: string;
  changed: boolean;
  oldHash: string | null;
  newHash: string | null;
}

export interface PairDiff {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  bodyChanged: boolean;
  functions: FuncDiff[];
  status: 'ok' | 'error';
  error?: string;
}

export interface SigEntry {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  tier: 1 | 2;
  functions: Array<{ name: string; changed: boolean }>;
  status: 'ok' | 'error';
}

// ---- ライブラリエントリ解決 ----

function resolveLibraryEntry(libDir: string): string {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(libDir, 'package.json'), 'utf8'));

  const exp = pkgJson.exports;
  if (exp) {
    let candidate: string | null = null;
    if (typeof exp === 'string') {
      candidate = exp;
    } else if (typeof exp === 'object' && exp !== null) {
      const dot = (exp as Record<string, unknown>)['.'] ?? exp;
      if (typeof dot === 'string') candidate = dot;
      else if (typeof dot === 'object' && dot !== null) {
        const d = dot as Record<string, unknown>;
        candidate = (d['require'] ?? d['default'] ?? d['import'] ?? null) as string | null;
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
  for (const candidate of [base, base + '.js', path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`File not found: ${base}`);
}

// ---- module.exports = require('./X') 再エクスポート解決 ----

function resolveReExportFile(libraryFile: SourceFile): SourceFile | null {
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    let right = bin.getRight();
    if (right.getKind() === SyntaxKind.BinaryExpression) right = (right as any).getRight();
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

// ---- 関数ノードの収集 ----

function collectFunctionsFromFile(libraryFile: SourceFile, functions: Map<string, Node>): void {
  // 1. function 宣言
  for (const func of libraryFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    const name = func.getName();
    if (name) functions.set(name, func);
  }
  // 2. var foo = function() {} or () => {}
  for (const varDecl of libraryFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const nameNode = varDecl.getNameNode();
    if (nameNode.getKind() !== SyntaxKind.Identifier) continue;
    const init = varDecl.getInitializer();
    if (!init) continue;
    const k = init.getKind();
    if (k === SyntaxKind.FunctionExpression || k === SyntaxKind.ArrowFunction) {
      functions.set(nameNode.getText(), init);
    }
  }
  // 3+4. exports.foo / exportsAlias.foo = function() {}
  const exportsAliases = new Set<string>(['exports', 'module.exports']);
  for (const varDecl of libraryFile.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
    const nameNode = varDecl.getNameNode();
    if (nameNode.getKind() !== SyntaxKind.Identifier) continue;
    const init = varDecl.getInitializer();
    if (init && (init.getText() === 'exports' || init.getText() === 'module.exports')) {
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
      ? ((right as any).getName?.() ?? null) : null;
    const key = funcName ?? '__default__';
    if (!functions.has(key)) functions.set(key, right);
    break;
  }
  // 7. module.exports = { key: func }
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
        const inner = value.getText() as string;
        if (functions.has(inner)) functions.set(key, functions.get(inner)!);
      }
    }
    break;
  }

  // 8. クラスメソッド: class Foo { method() {} }
  // キー形式: "ClassName.prototype.methodName"
  for (const classDecl of libraryFile.getDescendantsOfKind(SyntaxKind.ClassDeclaration)) {
    const className = classDecl.getName();
    if (!className) continue;
    for (const method of classDecl.getDescendantsOfKind(SyntaxKind.MethodDeclaration)) {
      const methodName = (method as any).getName?.() as string | undefined;
      if (!methodName || methodName === 'constructor') continue;
      functions.set(`${className}.prototype.${methodName}`, method);
    }
  }

  // 9. プロトタイプへの代入: X.prototype.y = function() {}
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    const left = bin.getLeft();
    const right = bin.getRight();
    const rk = right.getKind();
    if (rk !== SyntaxKind.FunctionExpression && rk !== SyntaxKind.ArrowFunction) continue;
    if (left.getKind() !== SyntaxKind.PropertyAccessExpression) continue;
    const outerProp = left.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    const outerExpr = outerProp.getExpression();
    // X.prototype.y の形: outerExpr が PropertyAccessExpression で名前が 'prototype'
    if (outerExpr.getKind() !== SyntaxKind.PropertyAccessExpression) continue;
    const innerProp = outerExpr.asKindOrThrow(SyntaxKind.PropertyAccessExpression);
    if (innerProp.getName() !== 'prototype') continue;
    const className = innerProp.getExpression().getText();
    const methodName = outerProp.getName();
    functions.set(`${className}.prototype.${methodName}`, right);
  }
}

function collectLibraryFunctions(libraryFile: SourceFile): Map<string, Node> {
  const functions = new Map<string, Node>();
  const target = resolveReExportFile(libraryFile) ?? libraryFile;
  collectFunctionsFromFile(target, functions);
  return functions;
}

// ---- 関数本体の正規化ハッシュ ----
// ts-morph の print({ removeComments: true }) でASTを正規化出力し、
// 空白をさらに正規化してSHA-256の先頭16文字を返す

function bodyHash(funcNode: Node): string | null {
  try {
    const kind = funcNode.getKind();
    let bodyNode: Node | null = null;
    if (kind === SyntaxKind.FunctionDeclaration || kind === SyntaxKind.FunctionExpression) {
      bodyNode = (funcNode as any).getBody?.() ?? null;
    } else if (kind === SyntaxKind.ArrowFunction) {
      bodyNode = (funcNode as any).getBody?.() ?? null;
    }
    if (!bodyNode) return null;
    const canonical = bodyNode.print({ removeComments: true }).replace(/\s+/g, ' ').trim();
    return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

// ---- 単一ペアの差分解析 ----

export function analyzePair(entry: SigEntry, dataDir: string): PairDiff {
  const pairDir = path.join(dataDir, entry.pairId);
  const newLibDir = path.join(pairDir, 'lib_new');
  const oldLibDir = path.join(pairDir, 'lib_old');

  const makeProject = () => new Project({
    compilerOptions: { allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true },
    skipAddingFilesFromTsConfig: true,
  });

  const newProject = makeProject();
  const newFile = newProject.addSourceFileAtPath(resolveLibraryEntry(newLibDir));
  const newFuncs = collectLibraryFunctions(newFile);

  let oldFuncs: Map<string, Node> = new Map();
  if (fs.existsSync(oldLibDir)) {
    try {
      const oldProject = makeProject();
      const oldFile = oldProject.addSourceFileAtPath(resolveLibraryEntry(oldLibDir));
      oldFuncs = collectLibraryFunctions(oldFile);
    } catch { /* oldFuncs remains empty */ }
  }

  const funcNames = entry.functions.map(f => f.name);
  const diffs: FuncDiff[] = funcNames.map(name => {
    const newNode = newFuncs.get(name) ?? null;
    const oldNode = oldFuncs.get(name) ?? null;
    const newH = newNode ? bodyHash(newNode) : null;
    const oldH = oldNode ? bodyHash(oldNode) : null;
    const changed = newH !== oldH;
    return { name, changed, oldHash: oldH, newHash: newH };
  });

  return {
    pairId: entry.pairId,
    pkg: entry.pkg,
    newVersion: entry.newVersion,
    oldVersion: entry.oldVersion,
    bodyChanged: diffs.some(f => f.changed),
    functions: diffs,
    status: 'ok',
  };
}

// ---- バッチ処理 ----

async function runBatch(options: { pkgFilter?: Set<string>; force?: boolean; dataDir?: string; resultDir?: string; concurrency?: number }): Promise<void> {
  const { pkgFilter, force = false, concurrency = DEFAULT_CONCURRENCY } = options;

  const dataDir   = options.dataDir   ?? path.resolve(__dirname, '../data');
  const resultDir = options.resultDir ?? path.resolve(__dirname, '../result');
  const inputPath = path.join(resultDir, 'signature-results.json');

  if (!fs.existsSync(inputPath)) {
    console.error(`入力ファイルが見つかりません: ${inputPath}`);
    process.exit(1);
  }

  const { entries: allSigEntries } = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as { entries: SigEntry[] };

  const targets = allSigEntries.filter(e =>
    e.tier === 2 && e.status === 'ok' &&
    (!pkgFilter || [...pkgFilter].some(p => e.pairId.startsWith(p.replace(/[@/]/g, '_') + '__')))
  );

  const uncached: SigEntry[] = [];
  let skipped = 0;
  for (const entry of targets) {
    if (!force && fs.existsSync(path.join(dataDir, entry.pairId, 'diff.json'))) {
      skipped++;
    } else {
      uncached.push(entry);
    }
  }

  console.log(`対象: ${targets.length}件 (新規: ${uncached.length} / スキップ: ${skipped} / 並列数: ${concurrency})\n`);

  let computed = 0, errored = 0, done = 0;

  if (uncached.length > 0) {
    const pool = new WorkerPool<{ entry: SigEntry; dataDir: string }, { pairId: string; status: string }>(
      __filename, concurrency,
    );

    await Promise.all(uncached.map(entry =>
      pool.submit({ entry, dataDir }).then(result => {
        done++;
        if (result.status !== 'error') computed++; else errored++;
        if (done % 500 === 0 || done === uncached.length) {
          console.log(`進捗: ${skipped + done}/${targets.length} (新規: ${computed} / エラー: ${errored})`);
        }
      }).catch(err => {
        done++;
        errored++;
        console.error(`[error] ${entry.pairId}: ${err instanceof Error ? err.message : String(err)}`);
      })
    ));

    await pool.close();
  }

  // 全tier2の diff.json をマージ
  const mergedEntries: PairDiff[] = [];
  for (const e of allSigEntries) {
    if (e.tier !== 2 || e.status !== 'ok') continue;
    const cachePath = path.join(dataDir, e.pairId, 'diff.json');
    if (fs.existsSync(cachePath)) {
      mergedEntries.push(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
    }
  }

  const bodyChanged   = mergedEntries.filter(e => e.bodyChanged && e.status === 'ok').length;
  const bodyUnchanged = mergedEntries.filter(e => !e.bodyChanged && e.status === 'ok').length;
  const errors        = mergedEntries.filter(e => e.status === 'error').length;

  const output = {
    analyzedAt: new Date().toISOString(),
    summary: { total: mergedEntries.length, bodyChanged, bodyUnchanged, error: errors },
    entries: mergedEntries,
  };

  fs.mkdirSync(resultDir, { recursive: true });
  const outputPath = path.join(resultDir, 'diff-results.json');
  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2));

  console.log(`\n=== バッチ完了 ===`);
  console.log(`新規解析: ${computed}件 / スキップ: ${skipped}件 / エラー: ${errored}件`);
  console.log(`本体変化あり(ステップ4へ): ${bodyChanged}件`);
  console.log(`本体変化なし(対象外)    : ${bodyUnchanged}件`);
  console.log(`結果: ${outputPath}`);
}

// ---- ワーカーモード ----
if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', (task: { entry: SigEntry; dataDir: string } | null) => {
    if (task === null) { process.exit(0); }
    const { entry, dataDir } = task!;
    const cachePath = path.join(dataDir, entry.pairId, 'diff.json');

    let result: PairDiff;
    try {
      result = analyzePair(entry, dataDir);
    } catch (err) {
      result = {
        pairId: entry.pairId, pkg: entry.pkg,
        newVersion: entry.newVersion, oldVersion: entry.oldVersion,
        bodyChanged: false, functions: [], status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    fs.writeFileSync(cachePath, JSON.stringify(result, null, 2));
    parentPort!.postMessage({ pairId: result.pairId, status: result.status });
  });
}

// ---- CLI ----
// npx tsx src/diff.ts                               # 全件（キャッシュ済みスキップ）
// npx tsx src/diff.ts --force                       # 全件強制再実行
// npx tsx src/diff.ts --pkg acorn                   # acorn のみ
// npx tsx src/diff.ts --concurrency 4               # 並列数指定

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (flag: string) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : undefined; };
  const pkgArg      = get('--pkg');
  const dataDirArg  = get('--data-dir');
  const resultDirArg = get('--result-dir');
  const concurrency = get('--concurrency') ? parseInt(get('--concurrency')!) : undefined;
  const force       = args.includes('--force');
  const pkgFilter   = pkgArg ? new Set(pkgArg.split(',').map(s => s.trim())) : undefined;
  const dataDir     = dataDirArg   ? path.resolve(dataDirArg)   : undefined;
  const resultDir   = resultDirArg ? path.resolve(resultDirArg) : undefined;
  runBatch({ pkgFilter, force, dataDir, resultDir, concurrency })
    .catch(err => { console.error(err); process.exit(1); });
}
