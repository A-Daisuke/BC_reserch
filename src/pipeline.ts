// ---- ストリーミングパイプライン ----
// 1ペアずつ fetch → step1(analyze) → step2(signature) → step3(diff) → step4(dynamic) → 大容量削除
// 70,000件対応: lib_new/, lib_old/, client/ を処理後に削除してディスクを解放
//
// CLI:
//   npx tsx src/pipeline.ts                                                    # 全件
//   npx tsx src/pipeline.ts --limit 100                                       # 先頭100件のみ
//   npx tsx src/pipeline.ts --pkg acorn,big.js                                # パッケージ指定
//   npx tsx src/pipeline.ts --runs 2                                          # 動的解析の実行回数
//   npx tsx src/pipeline.ts --concurrency 4                                   # 並列ペア数
//   npx tsx src/pipeline.ts --csv test_result_failure_only.csv                # CSVファイル指定
//   npx tsx src/pipeline.ts --csv test_result_failure_only.csv --data-dir data_failure --result-dir result_failure
//
// 集計ファイル更新 (パイプライン完了後):
//   npx tsx src/analyzer.ts --data
//   npx tsx src/signature.ts
//   npx tsx src/diff.ts
//   npx tsx src/dynamic.ts

import * as fs from 'fs';
import * as path from 'path';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

import { parseCsv, makePairId, fetchPair, type CsvRow } from './fetch';
import { analyze, resolveLibraryEntry, resolveClientDir } from './analyzer';
import { analyzePair as sigAnalyzePair }  from './signature';
import { analyzePair as diffAnalyzePair } from './diff';
import { analyzePair as dynAnalyzePair }  from './dynamic';

const PROJECT_ROOT = path.resolve(__dirname, '..');

// ---- 大容量ディレクトリの削除 ----

export function cleanupLargeFiles(pairDir: string): void {
  for (const sub of ['lib_new', 'lib_old', 'client']) {
    const p = path.join(pairDir, sub);
    if (fs.existsSync(p)) {
      try { fs.rmSync(p, { recursive: true, force: true }); } catch {}
    }
  }
}

// ---- 完全処理済みか判定 ----
// true → skip (dynamic.json 存在、または途中ステップで終端と確定済み)

export function isFullyProcessed(pairDir: string): boolean {
  if (fs.existsSync(path.join(pairDir, 'dynamic.json'))) return true;

  const diffPath = path.join(pairDir, 'diff.json');
  if (fs.existsSync(diffPath)) {
    try {
      const d = JSON.parse(fs.readFileSync(diffPath, 'utf8'));
      if (d.status === 'error' || !d.bodyChanged) return true;
    } catch {}
  }

  const sigPath = path.join(pairDir, 'signature.json');
  if (fs.existsSync(sigPath)) {
    try {
      const s = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
      if (s.status === 'error' || s.tier !== 2) return true;
    } catch {}
  }

  const anPath = path.join(pairDir, 'analysis.json');
  if (fs.existsSync(anPath)) {
    try {
      const a = JSON.parse(fs.readFileSync(anPath, 'utf8'));
      if (a.status === 'error' || (a.reachableFunctions?.length ?? 0) === 0) return true;
    } catch {}
  }

  // fetch 失敗済み: meta.json がなく error.json がある場合
  // ネットワーク起因の一時エラーは再試行する。git/npm の永続エラーはスキップ。
  if (!fs.existsSync(path.join(pairDir, 'meta.json')) &&
       fs.existsSync(path.join(pairDir, 'error.json'))) {
    try {
      const { error } = JSON.parse(fs.readFileSync(path.join(pairDir, 'error.json'), 'utf8'));
      if (typeof error === 'string' && (
        error.includes('fetch failed') ||
        error.includes('ECONNRESET') ||
        error.includes('ETIMEDOUT') ||
        error.includes('ENOTFOUND')
      )) return false; // 一時エラー → 再試行
    } catch {}
    return true; // 永続エラー（git/npm）→ スキップ
  }

  return false;
}

// ---- step 1: 静的解析 ----
// analyze() の詳細ログは抑制して進捗だけ表示

function runStep1(pairId: string, pairDir: string, meta: Record<string, unknown>): Record<string, unknown> {
  const csvRow = meta.csvRow as Record<string, string>;
  const pkg    = csvRow.L__npm_pkg;

  const libraryPath = resolveLibraryEntry(path.join(pairDir, 'lib_new'));
  const clientPath  = resolveClientDir(pairDir);

  const origLog = console.log;
  console.log = () => {};
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any;
  try {
    result = analyze({ clientPath, libraryPath, libraryPackageName: pkg, maxDepth: 10 });
  } finally {
    console.log = origLog;
  }

  const depthDist: Record<number, number> = {};
  for (const depth of result.functions.values()) depthDist[depth] = (depthDist[depth] ?? 0) + 1;

  return {
    pairId,
    pkg,
    newVersion: meta.newVersion,
    oldVersion: meta.oldVersion,
    importedFunctions:  result.importedNames,
    reachableFunctions: [...result.functions.entries()]
      .map(([name, depth]) => ({ name, depth }))
      .sort((a, b) => a.depth - b.depth),
    depthDistribution: depthDist,
    truncatedAtLimit:  result.truncatedAtLimit,
    status: 'ok',
  };
}

// ---- 1ペアの完全処理 ----

async function processPair(row: CsvRow, runsN: number, dataDir: string, force = false): Promise<'skip' | 'ok' | 'error'> {
  const pairId  = makePairId(row);
  const pairDir = path.join(dataDir, pairId);

  if (force) {
    for (const f of ['meta.json', 'analysis.json', 'signature.json', 'diff.json', 'dynamic.json']) {
      try { fs.rmSync(path.join(pairDir, f)); } catch {}
    }
    cleanupLargeFiles(pairDir); // 中途半端に残った大容量ディレクトリも除去
  }

  if (isFullyProcessed(pairDir)) {
    process.stdout.write(`[done] ${pairId}\n`);
    return 'skip';
  }

  process.stdout.write(`\n[pair] ${pairId}\n`);

  // ---- fetch ----
  if (!fs.existsSync(path.join(pairDir, 'meta.json'))) {
    // fetchPair は内部でエラーをキャッチして error.json を書くだけ（再スローしない）
    const fetchResult = await fetchPair(row, dataDir);
    if (fetchResult.status === 'error' || !fs.existsSync(path.join(pairDir, 'meta.json'))) {
      process.stderr.write(`  [fetch error] ${fetchResult.error ?? 'no meta.json'}\n`);
      // 中途半端に残った大容量ファイルを解放
      cleanupLargeFiles(pairDir);
      return 'error';
    }
  }

  const meta = JSON.parse(fs.readFileSync(path.join(pairDir, 'meta.json'), 'utf8'));

  // ---- step 1: analyze ----
  const anPath = path.join(pairDir, 'analysis.json');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let analysis: any;
  if (!fs.existsSync(anPath)) {
    try {
      analysis = runStep1(pairId, pairDir, meta);
      const reach = (analysis.reachableFunctions as unknown[]).length;
      process.stdout.write(`  [s1] reachable=${reach}\n`);
    } catch (err) {
      process.stderr.write(`  [s1 error] ${err}\n`);
      analysis = {
        pairId, pkg: (meta.csvRow as Record<string,string>).L__npm_pkg,
        newVersion: meta.newVersion, oldVersion: meta.oldVersion,
        importedFunctions: [], reachableFunctions: [], depthDistribution: {}, truncatedAtLimit: [],
        status: 'error', error: String(err),
      };
    }
    fs.writeFileSync(anPath, JSON.stringify(analysis, null, 2));
  } else {
    analysis = JSON.parse(fs.readFileSync(anPath, 'utf8'));
  }

  if (analysis.status !== 'ok' || analysis.reachableFunctions.length === 0) {
    cleanupLargeFiles(pairDir);
    return 'ok';
  }

  // ---- step 2: signature ----
  const sigPath = path.join(pairDir, 'signature.json');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let sig: any;
  if (!fs.existsSync(sigPath)) {
    try {
      // sigAnalyzePair の型は AnalysisEntry を期待するが BatchEntry は上位互換
      sig = sigAnalyzePair(analysis as never, dataDir);
      process.stdout.write(`  [s2] tier=${sig.tier}\n`);
    } catch (err) {
      process.stderr.write(`  [s2 error] ${err}\n`);
      sig = {
        pairId, pkg: analysis.pkg, newVersion: analysis.newVersion, oldVersion: analysis.oldVersion,
        tier: 1, functions: [], status: 'error', error: String(err),
      };
    }
    fs.writeFileSync(sigPath, JSON.stringify(sig, null, 2));
  } else {
    sig = JSON.parse(fs.readFileSync(sigPath, 'utf8'));
  }

  if (sig.status !== 'ok' || sig.tier !== 2) {
    cleanupLargeFiles(pairDir);
    return 'ok';
  }

  // ---- step 3: diff ----
  const diffPath = path.join(pairDir, 'diff.json');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let diff: any;
  if (!fs.existsSync(diffPath)) {
    try {
      diff = diffAnalyzePair(sig as never, dataDir);
      process.stdout.write(`  [s3] bodyChanged=${diff.bodyChanged}\n`);
    } catch (err) {
      process.stderr.write(`  [s3 error] ${err}\n`);
      diff = {
        pairId, pkg: sig.pkg, newVersion: sig.newVersion, oldVersion: sig.oldVersion,
        bodyChanged: false, functions: [], status: 'error', error: String(err),
      };
    }
    fs.writeFileSync(diffPath, JSON.stringify(diff, null, 2));
  } else {
    diff = JSON.parse(fs.readFileSync(diffPath, 'utf8'));
  }

  if (diff.status !== 'ok' || !diff.bodyChanged) {
    cleanupLargeFiles(pairDir);
    return 'ok';
  }

  // ---- step 4: dynamic ----
  const dynPath = path.join(pairDir, 'dynamic.json');
  if (!fs.existsSync(dynPath)) {
    try {
      const dyn = dynAnalyzePair(diff as never, dataDir, runsN);
      process.stdout.write(`  [s4] layer=${dyn.breakageLayer} regressed=${dyn.testRegressed}\n`);
      fs.writeFileSync(dynPath, JSON.stringify(dyn, null, 2));
    } catch (err) {
      process.stderr.write(`  [s4 error] ${err}\n`);
      fs.writeFileSync(dynPath, JSON.stringify({
        ...diff, old: null, new: null, hasTests: false, testCommand: '',
        testRegressed: false, testImproved: false, timeDeltaMs: null,
        callComparisons: [], funcTimingDiff: [], breakageLayer: 'unknown',
        status: 'error', error: String(err),
      }, null, 2));
    }
  }

  cleanupLargeFiles(pairDir);
  return 'ok';
}

// ---- ワーカーモード ----
// ワーカーは 1ペア分の processPair を実行して結果を返す

if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', async (task: { row: CsvRow; runsN: number; dataDir: string; force?: boolean } | null) => {
    if (task === null) { process.exit(0); }
    const { row, runsN, dataDir, force } = task!;
    try {
      const status = await processPair(row, runsN, dataDir, force);
      parentPort!.postMessage({ pairId: makePairId(row), status });
    } catch (err) {
      parentPort!.postMessage({ pairId: makePairId(row), status: 'error', error: String(err) });
    }
  });
}

// ---- メイン ----

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const get  = (f: string) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : undefined; };

  const limitArg     = get('--limit');
  const pkgArg       = get('--pkg');
  const runsN        = parseInt(get('--runs') ?? '3');
  const concurrency  = parseInt(get('--concurrency') ?? String(DEFAULT_CONCURRENCY));
  const csvArg       = get('--csv');
  const dataDirArg   = get('--data-dir');
  const resultDirArg = get('--result-dir');
  const force        = args.includes('--force');

  const dataDir   = dataDirArg   ? path.resolve(PROJECT_ROOT, dataDirArg)   : path.join(PROJECT_ROOT, 'data');
  const resultDir = resultDirArg ? path.resolve(PROJECT_ROOT, resultDirArg) : path.join(PROJECT_ROOT, 'result');

  const csvPath = csvArg
    ? path.resolve(PROJECT_ROOT, csvArg)
    : path.join(PROJECT_ROOT, 'test_result.csv');
  if (!fs.existsSync(csvPath)) {
    console.error(`CSV ファイルが見つかりません: ${csvPath}`);
    process.exit(1);
  }

  let rows = parseCsv(fs.readFileSync(csvPath, 'utf8'));
  console.log(`CSV 読み込み: ${rows.length}件`);

  if (pkgArg) {
    const pkgs = new Set(pkgArg.split(',').map(s => s.trim()));
    rows = rows.filter(r => pkgs.has(r.L__npm_pkg));
    console.log(`パッケージフィルタ後: ${rows.length}件`);
  }
  if (limitArg) {
    rows = rows.slice(0, parseInt(limitArg));
    console.log(`--limit 適用後: ${rows.length}件`);
  }

  fs.mkdirSync(dataDir,   { recursive: true });
  fs.mkdirSync(resultDir, { recursive: true });

  console.log(`並列数: ${concurrency}\n`);

  let done = 0, errored = 0, total = 0;
  const start = Date.now();

  const pool = new WorkerPool<{ row: CsvRow; runsN: number; dataDir: string; force?: boolean }, { pairId: string; status: string }>(
    __filename, concurrency,
  );

  await Promise.all(rows.map(row =>
    pool.submit({ row, runsN, dataDir, force }).then(result => {
      total++;
      if (result.status !== 'error') done++; else errored++;
      if (total % 50 === 0 || total === rows.length) {
        const elapsed = ((Date.now() - start) / 1000).toFixed(0);
        console.log(`\n=== 進捗: ${total}/${rows.length} (完了: ${done} / エラー: ${errored} / ${elapsed}s) ===\n`);
      }
    }).catch(err => {
      total++;
      errored++;
      console.error(`[error] ${makePairId(row)}: ${err instanceof Error ? err.message : String(err)}`);
    })
  ));

  await pool.close();

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`\n=== 完了 ===`);
  console.log(`処理: ${done}件 / エラー: ${errored}件 / 合計: ${rows.length}件 (${elapsed}s)`);
  console.log(`\n集計ファイルを更新するには:`);
  console.log(`  npx tsx src/analyzer.ts --data`);
  console.log(`  npx tsx src/signature.ts`);
  console.log(`  npx tsx src/diff.ts`);
  console.log(`  npx tsx src/dynamic.ts`);
}

if (isMainThread && require.main === module) {
  main().catch(err => { console.error(err); process.exit(1); });
}
