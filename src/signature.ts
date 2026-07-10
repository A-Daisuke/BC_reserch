import { Project, SyntaxKind, SourceFile, Node } from 'ts-morph';
import * as path from 'path';
import * as fs from 'fs';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

// ---- 型定義 ----

interface ParamSig {
  name: string;
  type: string;
  optional: boolean;
  hasDefault: boolean;
}

interface FuncSig {
  name: string;
  params: ParamSig[];
  returnType: string;
  isAsync: boolean;
  isGenerator: boolean;
  source: 'dts' | 'jsdoc' | 'ast';
}

interface FuncComparison {
  name: string;
  oldSig: FuncSig | null;
  newSig: FuncSig | null;
  changed: boolean;
  reasons: string[];
}

export interface PairResult {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  tier: 1 | 2;
  functions: FuncComparison[];
  status: 'ok' | 'error';
  error?: string;
}

// ---- analysis-results.json の入力型 ----

export interface AnalysisEntry {
  pairId: string;
  pkg: string;
  newVersion: string;
  oldVersion: string;
  reachableFunctions: Array<{ name: string; depth: number }>;
  status: 'ok' | 'error';
  error?: string;
}

// ---- ライブラリエントリの解決 ----

function resolveLibraryEntry(libDir: string): string {
  const pkgJson = JSON.parse(fs.readFileSync(path.join(libDir, 'package.json'), 'utf8'));

  const exp = pkgJson.exports;
  if (exp) {
    let candidate: string | null = null;
    if (typeof exp === 'string') {
      candidate = exp;
    } else if (typeof exp === 'object' && exp !== null) {
      const dot = exp['.'] ?? exp;
      if (typeof dot === 'string') candidate = dot;
      else if (typeof dot === 'object' && dot !== null) {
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
  for (const candidate of [base, base + '.js', path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`File not found: ${base}`);
}

// ---- .d.ts ファイルの解決 ----

function resolveDtsFile(libDir: string): string | null {
  const pkgJsonPath = path.join(libDir, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) return null;
  const pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'));

  const typesField = pkgJson.types ?? pkgJson.typings;
  if (typesField) {
    const candidate = path.join(libDir, typesField);
    if (fs.existsSync(candidate)) return candidate;
  }

  // メインファイルと同名の .d.ts
  const main = pkgJson.main ?? 'index.js';
  const mainBase = path.join(libDir, main).replace(/\.js$/, '');
  const mainDts = mainBase + '.d.ts';
  if (fs.existsSync(mainDts)) return mainDts;

  // index.d.ts
  const indexDts = path.join(libDir, 'index.d.ts');
  if (fs.existsSync(indexDts)) return indexDts;

  return null;
}

// ---- module.exports = require('./X') 再エクスポート解決 ----

function resolveReExportFile(libraryFile: SourceFile): SourceFile | null {
  for (const bin of libraryFile.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
    if (bin.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
    if (bin.getLeft().getText() !== 'module.exports') continue;
    let right = bin.getRight();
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

// ---- JSDoc からパラメータ型を抽出 ----

function extractJsDocParamType(node: Node, paramName: string): string {
  try {
    const jsDocs = (node as any).getJsDocs?.();
    if (!jsDocs || jsDocs.length === 0) return 'unknown';
    for (const doc of jsDocs) {
      const tags = doc.getTags?.() ?? [];
      for (const tag of tags) {
        if (tag.getTagName() !== 'param') continue;
        const tagText = tag.getText();
        const nameMatch = tagText.match(/@param\s+(?:\{([^}]*)\}\s+)?(\w+)/);
        if (nameMatch && nameMatch[2] === paramName && nameMatch[1]) {
          return nameMatch[1];
        }
      }
    }
  } catch { /* ignore */ }
  return 'unknown';
}

function extractJsDocReturnType(node: Node): string {
  try {
    const jsDocs = (node as any).getJsDocs?.();
    if (!jsDocs || jsDocs.length === 0) return 'unknown';
    for (const doc of jsDocs) {
      const tags = doc.getTags?.() ?? [];
      for (const tag of tags) {
        const tagName = tag.getTagName();
        if (tagName !== 'returns' && tagName !== 'return') continue;
        const tagText = tag.getText();
        const typeMatch = tagText.match(/@returns?\s+\{([^}]*)\}/);
        if (typeMatch) return typeMatch[1];
      }
    }
  } catch { /* ignore */ }
  return 'unknown';
}

// ---- AST ノードからシグネチャを抽出 ----

function extractSigFromNode(name: string, node: Node, dtsMap: Map<string, FuncSig> | null): FuncSig {
  // .d.ts があれば優先
  if (dtsMap && dtsMap.has(name)) {
    return dtsMap.get(name)!;
  }

  const kind = node.getKind();
  const isFuncDecl = kind === SyntaxKind.FunctionDeclaration;
  const isFuncExpr = kind === SyntaxKind.FunctionExpression;
  const isArrow    = kind === SyntaxKind.ArrowFunction;

  if (!isFuncDecl && !isFuncExpr && !isArrow) {
    return { name, params: [], returnType: 'unknown', isAsync: false, isGenerator: false, source: 'ast' };
  }

  const isAsync     = (node as any).isAsync?.() ?? false;
  const isGenerator = isFuncDecl || isFuncExpr ? ((node as any).isGenerator?.() ?? false) : false;

  const parameters = (node as any).getParameters?.() ?? [];
  const hasJsDocType = parameters.some((p: any) => {
    try {
      const typeNode = p.getTypeNode?.();
      if (typeNode) return false; // already has TS type
      const jsType = extractJsDocParamType(node, p.getName?.() ?? '');
      return jsType !== 'unknown';
    } catch { return false; }
  });

  const source: 'dts' | 'jsdoc' | 'ast' = hasJsDocType ? 'jsdoc' : 'ast';

  const params: ParamSig[] = parameters.map((p: any) => {
    const paramName = p.getName?.() ?? 'unknown';
    const optional = p.isOptional?.() ?? false;
    const hasDefault = p.hasInitializer?.() ?? false;

    let paramType = 'unknown';
    try {
      const typeNode = p.getTypeNode?.();
      if (typeNode) {
        paramType = typeNode.getText();
      } else {
        const jsType = extractJsDocParamType(node, paramName);
        if (jsType !== 'unknown') paramType = jsType;
      }
    } catch { /* ignore */ }

    return { name: paramName, type: paramType, optional, hasDefault };
  });

  let returnType = 'unknown';
  try {
    const returnTypeNode = (node as any).getReturnTypeNode?.();
    if (returnTypeNode) {
      returnType = returnTypeNode.getText();
    } else {
      const jsReturn = extractJsDocReturnType(node);
      if (jsReturn !== 'unknown') returnType = jsReturn;
    }
  } catch { /* ignore */ }

  const finalSource: 'dts' | 'jsdoc' | 'ast' =
    returnType !== 'unknown' || params.some(p => p.type !== 'unknown') ? source : 'ast';

  return { name, params, returnType, isAsync, isGenerator, source: finalSource };
}

// ---- .d.ts からシグネチャマップを構築 ----

function extractDtsSigs(dtsPath: string): Map<string, FuncSig> {
  const map = new Map<string, FuncSig>();
  try {
    const project = new Project({
      compilerOptions: { allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true },
      skipAddingFilesFromTsConfig: true,
    });
    const sf = project.addSourceFileAtPath(dtsPath);

    // function declarations in d.ts
    for (const func of sf.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
      const name = func.getName();
      if (!name) continue;
      const params: ParamSig[] = func.getParameters().map(p => ({
        name: p.getName(),
        type: p.getTypeNode()?.getText() ?? 'unknown',
        optional: p.isOptional(),
        hasDefault: p.hasInitializer(),
      }));
      const returnType = func.getReturnTypeNode()?.getText() ?? 'unknown';
      map.set(name, { name, params, returnType, isAsync: func.isAsync(), isGenerator: func.isGenerator(), source: 'dts' });
    }

    // interface / namespace method signatures
    for (const iface of sf.getDescendantsOfKind(SyntaxKind.InterfaceDeclaration)) {
      for (const method of iface.getMethods()) {
        const name = method.getName();
        if (!name) continue;
        const params: ParamSig[] = method.getParameters().map(p => ({
          name: p.getName(),
          type: p.getTypeNode()?.getText() ?? 'unknown',
          optional: p.isOptional(),
          hasDefault: p.hasInitializer(),
        }));
        const returnType = method.getReturnTypeNode()?.getText() ?? 'unknown';
        if (!map.has(name)) {
          map.set(name, { name, params, returnType, isAsync: false, isGenerator: false, source: 'dts' });
        }
      }
    }
  } catch { /* ignore dts parse errors */ }
  return map;
}

// ---- ライブラリの全関数を収集 ----

function collectFunctionsFromFile(libraryFile: SourceFile, functions: Map<string, Node>): void {
  // 1. function 宣言
  for (const func of libraryFile.getDescendantsOfKind(SyntaxKind.FunctionDeclaration)) {
    const name = func.getName();
    if (name) functions.set(name, func);
  }

  // 2. var/const foo = function() {} or () => {}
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

  // 7. module.exports = { key: func, key: () => {} }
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
        const innerName = value.getText() as string;
        if (functions.has(innerName)) functions.set(key, functions.get(innerName)!);
      }
    }
    break;
  }
}

function collectLibraryFunctions(libraryFile: SourceFile): Map<string, Node> {
  const functions = new Map<string, Node>();
  const target = resolveReExportFile(libraryFile) ?? libraryFile;
  collectFunctionsFromFile(target, functions);
  return functions;
}

// ---- シグネチャ比較 ----

function compareSigs(name: string, oldSig: FuncSig | null, newSig: FuncSig | null): FuncComparison {
  if (!oldSig && !newSig) {
    return { name, oldSig, newSig, changed: false, reasons: [] };
  }
  if (!oldSig || !newSig) {
    const reason = !oldSig ? '旧バージョンに関数なし' : '新バージョンに関数なし';
    return { name, oldSig, newSig, changed: true, reasons: [reason] };
  }

  const reasons: string[] = [];

  if (oldSig.isAsync !== newSig.isAsync) {
    reasons.push(`isAsync: ${oldSig.isAsync} → ${newSig.isAsync}`);
  }
  if (oldSig.isGenerator !== newSig.isGenerator) {
    reasons.push(`isGenerator: ${oldSig.isGenerator} → ${newSig.isGenerator}`);
  }
  if (oldSig.params.length !== newSig.params.length) {
    reasons.push(`引数の数: ${oldSig.params.length} → ${newSig.params.length}`);
  }

  const minLen = Math.min(oldSig.params.length, newSig.params.length);
  for (let i = 0; i < minLen; i++) {
    const op = oldSig.params[i];
    const np = newSig.params[i];
    if (op.name !== np.name) {
      reasons.push(`引数[${i}]名: ${op.name} → ${np.name}`);
    }
    if (op.hasDefault !== np.hasDefault) {
      reasons.push(`引数[${i}].hasDefault: ${op.hasDefault} → ${np.hasDefault}`);
    }
    if (op.optional !== np.optional) {
      reasons.push(`引数[${i}].optional: ${op.optional} → ${np.optional}`);
    }
    if (op.type !== 'unknown' && np.type !== 'unknown' && op.type !== np.type) {
      reasons.push(`引数[${i}]型: ${op.type} → ${np.type}`);
    }
  }

  if (oldSig.returnType !== 'unknown' && newSig.returnType !== 'unknown' && oldSig.returnType !== newSig.returnType) {
    reasons.push(`戻り値型: ${oldSig.returnType} → ${newSig.returnType}`);
  }

  return { name, oldSig, newSig, changed: reasons.length > 0, reasons };
}

// ---- 単一ペアのシグネチャ解析 ----

export function analyzePair(entry: AnalysisEntry, dataDir: string): PairResult {
  const pairDir = path.join(dataDir, entry.pairId);
  const newLibDir = path.join(pairDir, 'lib_new');
  const oldLibDir = path.join(pairDir, 'lib_old');

  const funcNames = entry.reachableFunctions.map(f => f.name);

  // 新バージョン
  const newProject = new Project({
    compilerOptions: { allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true },
    skipAddingFilesFromTsConfig: true,
  });
  const newEntry = resolveLibraryEntry(newLibDir);
  const newFile  = newProject.addSourceFileAtPath(newEntry);
  const newFuncs = collectLibraryFunctions(newFile);
  const newDtsPath = resolveDtsFile(newLibDir);
  const newDtsMap  = newDtsPath ? extractDtsSigs(newDtsPath) : null;

  // 旧バージョン
  let oldFuncs: Map<string, Node> | null = null;
  let oldDtsMap: Map<string, FuncSig> | null = null;
  if (fs.existsSync(oldLibDir)) {
    try {
      const oldProject = new Project({
        compilerOptions: { allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true },
        skipAddingFilesFromTsConfig: true,
      });
      const oldEntry = resolveLibraryEntry(oldLibDir);
      const oldFile  = oldProject.addSourceFileAtPath(oldEntry);
      oldFuncs = collectLibraryFunctions(oldFile);
      const oldDtsPath = resolveDtsFile(oldLibDir);
      oldDtsMap = oldDtsPath ? extractDtsSigs(oldDtsPath) : null;
    } catch { /* oldFuncs remains null */ }
  }

  const functions: FuncComparison[] = funcNames.map(name => {
    const newNode = newFuncs.get(name) ?? null;
    const oldNode = oldFuncs ? (oldFuncs.get(name) ?? null) : null;

    const newSig = newNode ? extractSigFromNode(name, newNode, newDtsMap) : (newDtsMap?.get(name) ?? null);
    const oldSig = oldNode ? extractSigFromNode(name, oldNode, oldDtsMap) : (oldDtsMap?.get(name) ?? null);

    return compareSigs(name, oldSig, newSig);
  });

  const anyChanged = functions.some(f => f.changed);
  const tier: 1 | 2 = anyChanged ? 1 : 2;

  return {
    pairId: entry.pairId,
    pkg: entry.pkg,
    newVersion: entry.newVersion,
    oldVersion: entry.oldVersion,
    tier,
    functions,
    status: 'ok',
  };
}

// ---- バッチ処理 ----

async function runBatch(options: {
  pkgFilter?: Set<string>;
  force?: boolean;
  dataDir?: string;
  resultDir?: string;
  concurrency?: number;
}): Promise<void> {
  const { pkgFilter, force = false, concurrency = DEFAULT_CONCURRENCY } = options;

  const dataDir   = options.dataDir   ?? path.resolve(__dirname, '../data');
  const resultDir = options.resultDir ?? path.resolve(__dirname, '../result');
  const inputPath = path.join(resultDir, 'analysis-results.json');

  if (!fs.existsSync(inputPath)) {
    console.error(`入力ファイルが見つかりません: ${inputPath}`);
    process.exit(1);
  }

  const { entries: allEntries } = JSON.parse(fs.readFileSync(inputPath, 'utf8')) as { entries: AnalysisEntry[] };

  const targets = allEntries.filter(e =>
    e.status === 'ok' && e.reachableFunctions.length > 0 &&
    (!pkgFilter || [...pkgFilter].some(p => e.pairId.startsWith(p.replace(/[@/]/g, '_') + '__')))
  );

  const uncached: AnalysisEntry[] = [];
  let skipped = 0;
  for (const entry of targets) {
    if (!force && fs.existsSync(path.join(dataDir, entry.pairId, 'signature.json'))) {
      skipped++;
    } else {
      uncached.push(entry);
    }
  }

  console.log(`対象: ${targets.length}件 (新規: ${uncached.length} / スキップ: ${skipped} / 並列数: ${concurrency})\n`);

  let computed = 0, errored = 0, done = 0;

  if (uncached.length > 0) {
    const pool = new WorkerPool<{ entry: AnalysisEntry; dataDir: string }, { pairId: string; status: string }>(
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

  // 全ペアの signature.json をマージ
  const mergedEntries: PairResult[] = [];
  for (const entry of allEntries) {
    if (entry.status !== 'ok' || entry.reachableFunctions.length === 0) continue;
    const cachePath = path.join(dataDir, entry.pairId, 'signature.json');
    if (fs.existsSync(cachePath)) {
      mergedEntries.push(JSON.parse(fs.readFileSync(cachePath, 'utf8')));
    }
  }

  const tier1 = mergedEntries.filter(e => e.tier === 1 && e.status === 'ok').length;
  const tier2 = mergedEntries.filter(e => e.tier === 2 && e.status === 'ok').length;
  const errors = mergedEntries.filter(e => e.status === 'error').length;

  const output = {
    analyzedAt: new Date().toISOString(),
    summary: { total: mergedEntries.length, tier1_sig_changed: tier1, tier2_sig_same: tier2, error: errors },
    entries: mergedEntries,
  };

  fs.mkdirSync(resultDir, { recursive: true });
  const outputPath = path.join(resultDir, 'signature-results.json');
  fs.writeFileSync(outputPath, JSON.stringify(output, null, 2));

  console.log(`\n=== バッチ完了 ===`);
  console.log(`新規解析: ${computed}件 / スキップ: ${skipped}件 / エラー: ${errored}件`);
  console.log(`tier1(シグネチャ変化): ${tier1}件 / tier2(同じ): ${tier2}件`);
  console.log(`結果: ${outputPath}`);
}

// ---- ワーカーモード ----
if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', (task: { entry: AnalysisEntry; dataDir: string } | null) => {
    if (task === null) { process.exit(0); }
    const { entry, dataDir } = task!;
    const cachePath = path.join(dataDir, entry.pairId, 'signature.json');

    let result: PairResult;
    try {
      result = analyzePair(entry, dataDir);
    } catch (err) {
      result = {
        pairId: entry.pairId, pkg: entry.pkg,
        newVersion: entry.newVersion, oldVersion: entry.oldVersion,
        tier: 1, functions: [], status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
    }

    fs.writeFileSync(cachePath, JSON.stringify(result, null, 2));
    parentPort!.postMessage({ pairId: result.pairId, status: result.status });
  });
}

// ---- CLI ----

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (flag: string) => { const i = args.indexOf(flag); return i !== -1 ? args[i + 1] : undefined; };
  const pkgArg       = get('--pkg');
  const dataDirArg   = get('--data-dir');
  const resultDirArg = get('--result-dir');
  const concurrency  = get('--concurrency') ? parseInt(get('--concurrency')!) : undefined;
  const force        = args.includes('--force');
  const pkgFilter    = pkgArg ? new Set(pkgArg.split(',').map(s => s.trim())) : undefined;
  const dataDir      = dataDirArg   ? path.resolve(dataDirArg)   : undefined;
  const resultDir    = resultDirArg ? path.resolve(resultDirArg) : undefined;
  runBatch({ pkgFilter, force, dataDir, resultDir, concurrency })
    .catch(err => { console.error(err); process.exit(1); });
}
