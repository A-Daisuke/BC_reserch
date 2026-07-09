// ---- 全ステップ結合 CSV エクスポート ----
// data/{pairId}/ 以下の analysis.json / signature.json / diff.json / dynamic.json を読み込み
// 1ペア1行の results.csv を result/ に出力する
//
// CLI:
//   npx tsx src/export.ts
//   npx tsx src/export.ts --data-dir data --result-dir result

import * as fs from 'fs';
import * as path from 'path';

const PROJECT_ROOT = path.resolve(__dirname, '..');

// ---- CSV ヘルパー ----

function esc(v: unknown): string {
  const s = v == null ? '' : String(v);
  if (s.includes('"') || s.includes(',') || s.includes('\n') || s.includes('\r')) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

function csvRow(fields: unknown[]): string {
  return fields.map(esc).join(',');
}

// ---- JSON 安全読み込み ----

function readJson(p: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

// ---- ヘッダー ----

const HEADER = [
  'pairId', 'pkg', 'oldVersion', 'newVersion',

  // Step 1: 静的解析（到達可能関数）
  's1_status',
  's1_reachableCount',
  's1_importedCount',
  's1_truncated',
  's1_reachableFuncs',      // | 区切り

  // Step 2: シグネチャ比較
  's2_status',
  's2_tier',
  's2_sigChangedCount',
  's2_sigChangedFuncs',     // | 区切り
  's2_sigReasons',          // | 区切り（全変化理由）

  // Step 3: 本体 AST 差分
  's3_status',
  's3_bodyChanged',
  's3_bodyChangedCount',
  's3_bodyChangedFuncs',    // | 区切り

  // Step 4: 動的解析
  's4_status',
  's4_hasTests',
  's4_testRegressed',
  's4_testImproved',
  's4_breakageLayer',
  's4_timeDeltaMs',
  's4_oldMedianWallMs',
  's4_newMedianWallMs',
  's4_oldPassed',
  's4_oldFailed',
  's4_newPassed',
  's4_newFailed',
  's4_oldTimedOut',
  's4_newTimedOut',
  's4_oldFailureKind',
  's4_newFailureKind',
  's4_newFailureMessage',   // 新バージョン側の失敗メッセージ（先頭200字）
  's4_returnDiffCount',     // 戻り値が different だった呼び出し件数
  's4_returnDiffFuncs',     // | 区切り（重複なし）
  's4_timingChangedCount',  // 有意に遅くなった関数数
  's4_timingChangedFuncs',  // | 区切り
  's4_instrumentWorked',
].join(',');

// ---- 1ペア分の行を生成 ----

function buildRow(pairId: string, pairDir: string): string {
  const an  = readJson(path.join(pairDir, 'analysis.json'));
  const sig = readJson(path.join(pairDir, 'signature.json'));
  const dif = readJson(path.join(pairDir, 'diff.json'));
  const dyn = readJson(path.join(pairDir, 'dynamic.json'));

  // 共通フィールド（最初に見つかったものを使う）
  const base       = an ?? sig ?? dif ?? dyn ?? {};
  const pkg        = (base.pkg        as string) ?? '';
  const oldVersion = (base.oldVersion as string) ?? '';
  const newVersion = (base.newVersion as string) ?? '';

  // ---- Step 1 ----
  const s1_status         = an ? (an.status as string) : 'missing';
  const reachable         = (an?.reachableFunctions as Array<{ name: string }>) ?? [];
  const imported          = (an?.importedFunctions  as string[]) ?? [];
  const truncated         = (an?.truncatedAtLimit    as string[]) ?? [];
  const s1_reachableCount = reachable.length;
  const s1_importedCount  = imported.length;
  const s1_truncated      = truncated.length > 0;
  const s1_reachableFuncs = reachable.map(f => f.name).join('|');

  // ---- Step 2 ----
  const s2_status  = sig ? (sig.status as string) : 'missing';
  const sigFuncs   = (sig?.functions as Array<{ name: string; changed: boolean; reasons: string[] }>) ?? [];
  const sigChanged = sigFuncs.filter(f => f.changed);
  const s2_tier            = sig != null ? (sig.tier as number ?? '') : '';
  const s2_sigChangedCount = sigChanged.length;
  const s2_sigChangedFuncs = sigChanged.map(f => f.name).join('|');
  const s2_sigReasons      = sigChanged.flatMap(f => f.reasons ?? []).join('|');

  // ---- Step 3 ----
  const s3_status  = dif ? (dif.status as string) : 'missing';
  const difFuncs   = (dif?.functions as Array<{ name: string; changed: boolean }>) ?? [];
  const difChanged = difFuncs.filter(f => f.changed);
  const s3_bodyChanged      = dif != null ? (dif.bodyChanged as boolean ?? '') : '';
  const s3_bodyChangedCount = difChanged.length;
  const s3_bodyChangedFuncs = difChanged.map(f => f.name).join('|');

  // ---- Step 4 ----
  const s4_status  = dyn ? (dyn.status as string) : 'missing';
  const oldStats   = (dyn?.old as Record<string, unknown>) ?? null;
  const newStats   = (dyn?.new as Record<string, unknown>) ?? null;

  const s4_hasTests      = dyn != null ? (dyn.hasTests      as boolean ?? '') : '';
  const s4_testRegressed = dyn != null ? (dyn.testRegressed as boolean ?? '') : '';
  const s4_testImproved  = dyn != null ? (dyn.testImproved  as boolean ?? '') : '';
  const s4_breakageLayer = (dyn?.breakageLayer as string) ?? '';
  const s4_timeDeltaMs   = (dyn?.timeDeltaMs   as number | null) ?? '';

  const s4_oldMedianWallMs = (oldStats?.medianWallMs as number) ?? '';
  const s4_newMedianWallMs = (newStats?.medianWallMs as number) ?? '';
  const s4_oldPassed   = (oldStats?.passed   as number) ?? '';
  const s4_oldFailed   = (oldStats?.failed   as number) ?? '';
  const s4_newPassed   = (newStats?.passed   as number) ?? '';
  const s4_newFailed   = (newStats?.failed   as number) ?? '';
  const s4_oldTimedOut = (oldStats?.timedOut as boolean) ?? '';
  const s4_newTimedOut = (newStats?.timedOut as boolean) ?? '';

  const oldFail = (oldStats?.failureDetail as Record<string, string>) ?? null;
  const newFail = (newStats?.failureDetail as Record<string, string>) ?? null;
  const s4_oldFailureKind    = oldFail?.kind    ?? '';
  const s4_newFailureKind    = newFail?.kind    ?? '';
  const s4_newFailureMessage = (newFail?.message ?? '').slice(0, 200);

  const callComps   = (dyn?.callComparisons as Array<{ funcName: string; comparison: string }>) ?? [];
  const returnDiffs = callComps.filter(c => c.comparison === 'different');
  const s4_returnDiffCount = returnDiffs.length;
  const s4_returnDiffFuncs = [...new Set(returnDiffs.map(c => c.funcName))].join('|');

  const timingDiffs   = (dyn?.funcTimingDiff as Array<{ name: string; ratioNewOld: number; lowConfidence: boolean }>) ?? [];
  const timingChanged = timingDiffs.filter(t => !t.lowConfidence && t.ratioNewOld > 2.0);
  const s4_timingChangedCount = timingChanged.length;
  const s4_timingChangedFuncs = timingChanged.map(t => t.name).join('|');

  const s4_instrumentWorked = dyn != null ? (dyn.instrumentWorked as boolean ?? '') : '';

  return csvRow([
    pairId, pkg, oldVersion, newVersion,
    s1_status, s1_reachableCount, s1_importedCount, s1_truncated, s1_reachableFuncs,
    s2_status, s2_tier, s2_sigChangedCount, s2_sigChangedFuncs, s2_sigReasons,
    s3_status, s3_bodyChanged, s3_bodyChangedCount, s3_bodyChangedFuncs,
    s4_status, s4_hasTests, s4_testRegressed, s4_testImproved, s4_breakageLayer,
    s4_timeDeltaMs, s4_oldMedianWallMs, s4_newMedianWallMs,
    s4_oldPassed, s4_oldFailed, s4_newPassed, s4_newFailed,
    s4_oldTimedOut, s4_newTimedOut,
    s4_oldFailureKind, s4_newFailureKind, s4_newFailureMessage,
    s4_returnDiffCount, s4_returnDiffFuncs,
    s4_timingChangedCount, s4_timingChangedFuncs,
    s4_instrumentWorked,
  ]);
}

// ---- メイン ----

function main(): void {
  const args = process.argv.slice(2);
  const get  = (f: string) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : undefined; };

  const dataDir   = get('--data-dir')
    ? path.resolve(PROJECT_ROOT, get('--data-dir')!)
    : path.join(PROJECT_ROOT, 'data');
  const resultDir = get('--result-dir')
    ? path.resolve(PROJECT_ROOT, get('--result-dir')!)
    : path.join(PROJECT_ROOT, 'result');
  const outPath = path.join(resultDir, 'results.csv');

  if (!fs.existsSync(dataDir)) {
    console.error(`data ディレクトリが見つかりません: ${dataDir}`);
    process.exit(1);
  }

  fs.mkdirSync(resultDir, { recursive: true });

  const pairIds = fs.readdirSync(dataDir).filter(name => {
    const dir = path.join(dataDir, name);
    return fs.statSync(dir).isDirectory() &&
      (fs.existsSync(path.join(dir, 'meta.json')) || fs.existsSync(path.join(dir, 'analysis.json')));
  });

  console.log(`対象: ${pairIds.length} ペア → ${outPath}`);

  const ws = fs.createWriteStream(outPath, { encoding: 'utf8' });
  ws.write(HEADER + '\n');

  let done = 0;
  const start = Date.now();

  for (const pairId of pairIds) {
    ws.write(buildRow(pairId, path.join(dataDir, pairId)) + '\n');
    done++;
    if (done % 5000 === 0) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(0);
      console.log(`  ${done}/${pairIds.length} (${elapsed}s)`);
    }
  }

  ws.end(() => {
    const elapsed = ((Date.now() - start) / 1000).toFixed(1);
    console.log(`完了: ${done} 件 (${elapsed}s) → ${outPath}`);
  });
}

main();
