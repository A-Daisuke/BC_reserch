import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import {
  ulpDist,
  extractNumber,
  compareValues,
  compareCallSets,
  classifyBreakageLayer,
  isSignificantlySlower,
  diffFuncTimings,
  buildFilteredTestCmd,
  installLibraryVersion,
  type TestFramework,
} from '../src/dynamic';

vi.mock('child_process', () => ({
  spawnSync: vi.fn().mockReturnValue({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from('') }),
  execSync: vi.fn().mockReturnValue(''),
}));

// ---- ulpDist ----

describe('ulpDist', () => {
  it('同じ数値 → 0', () => {
    expect(ulpDist(1.0, 1.0)).toBe(0);
    expect(ulpDist(0, 0)).toBe(0);
    expect(ulpDist(-5.5, -5.5)).toBe(0);
  });

  it('隣接するfloat → 1', () => {
    const a = 1.0;
    const b = 1.0 + Number.EPSILON;
    expect(ulpDist(a, b)).toBe(1);
  });

  it('非有限数を含む → Infinity', () => {
    expect(ulpDist(Infinity, 1.0)).toBe(Infinity);
    expect(ulpDist(1.0, -Infinity)).toBe(Infinity);
    expect(ulpDist(NaN, 1.0)).toBe(Infinity);
  });

  it('符号違い → 大きいULP', () => {
    expect(ulpDist(1.0, -1.0)).toBeGreaterThan(4);
  });

  it('ゼロ付近', () => {
    expect(ulpDist(0, Number.MIN_VALUE)).toBe(1);
  });
});

// ---- extractNumber ----

describe('extractNumber', () => {
  it('数値型 → そのまま返す', () => {
    expect(extractNumber(42)).toBe(42);
    expect(extractNumber(3.14)).toBe(3.14);
    expect(extractNumber(0)).toBe(0);
    expect(extractNumber(-7)).toBe(-7);
    expect(extractNumber(Infinity)).toBe(Infinity);
  });

  it('数値文字列 → 数値に変換', () => {
    expect(extractNumber('42')).toBe(42);
    expect(extractNumber('3.14')).toBe(3.14);
    expect(extractNumber('0')).toBe(0);
    expect(extractNumber('-1')).toBe(-1);
    expect(extractNumber('1e3')).toBe(1000);
  });

  it('NaN文字列 → null', () => {
    expect(extractNumber('abc')).toBeNull();
    expect(extractNumber('[large]')).toBeNull();
    expect(extractNumber('[unserializable]')).toBeNull();
    // '' は Number('') === 0 なので 0 になる（null ではない）
    expect(extractNumber('')).toBe(0);
  });

  it('null / undefined → null', () => {
    expect(extractNumber(null)).toBeNull();
    expect(extractNumber(undefined)).toBeNull();
  });

  it('配列・オブジェクト（非Big.js）→ null', () => {
    expect(extractNumber([1, 2, 3])).toBeNull();
    expect(extractNumber({ value: 1 })).toBeNull();
    expect(extractNumber({})).toBeNull();
  });

  it('Big.js形式オブジェクト {s, e, c} → 数値', () => {
    // Big(1) → {s:1, e:0, c:[1]}
    expect(extractNumber({ s: 1, e: 0, c: [1] })).toBe(1);
    // Big(-3.14) → {s:-1, e:0, c:[3,1,4]}
    const result = extractNumber({ s: -1, e: 0, c: [3, 1, 4] });
    expect(result).not.toBeNull();
    expect(result).toBeCloseTo(-3.14, 5);
  });

  it('Big.js形式だがcが空 → null', () => {
    expect(extractNumber({ s: 1, e: 0, c: [] })).toBeNull();
  });
});

// ---- compareValues ----

describe('compareValues', () => {
  it('同じプリミティブ → equal', () => {
    expect(compareValues(1, 1).kind).toBe('equal');
    expect(compareValues('foo', 'foo').kind).toBe('equal');
    expect(compareValues(null, null).kind).toBe('equal');
    expect(compareValues(true, false).kind).toBe('different');
  });

  it('同じオブジェクト（JSON比較）→ equal', () => {
    expect(compareValues({ a: 1, b: 'x' }, { a: 1, b: 'x' }).kind).toBe('equal');
    expect(compareValues([1, 2, 3], [1, 2, 3]).kind).toBe('equal');
  });

  it('異なるオブジェクト → different', () => {
    expect(compareValues({ a: 1 }, { a: 2 }).kind).toBe('different');
    expect(compareValues([1], [2]).kind).toBe('different');
  });

  it('[unserializable] を含む → unserializable', () => {
    expect(compareValues('[unserializable]', 42).kind).toBe('unserializable');
    expect(compareValues(42, '[unserializable]').kind).toBe('unserializable');
    expect(compareValues('[unserializable]', '[unserializable]').kind).toBe('unserializable');
  });

  it('数値文字列 vs 数値（等価）→ equal', () => {
    expect(compareValues('1.0', 1).kind).toBe('equal');
    expect(compareValues(42, '42').kind).toBe('equal');
  });

  it('ULP差が4以内 → ulp-diff', () => {
    const a = 1.0;
    const b = a + Number.EPSILON;
    const r = compareValues(a, b);
    expect(r.kind).toBe('ulp-diff');
    expect(r.ulpDiff).toBe(1);
  });

  it('ULP差が5以上 → different', () => {
    expect(compareValues(1.0, 2.0).kind).toBe('different');
  });

  it('[large] は文字列として比較 → different（どちらかが[large]）', () => {
    expect(compareValues('[large]', 'something').kind).toBe('different');
    expect(compareValues('foo', '[large]').kind).toBe('different');
  });

  it('[large] 同士 → equal（同じ文字列）', () => {
    expect(compareValues('[large]', '[large]').kind).toBe('equal');
  });

  it('null vs undefined → different', () => {
    expect(compareValues(null, undefined).kind).toBe('different');
  });

  it('0 の科学表記 "0e+0" vs 数値 0 → equal（数値として等価）', () => {
    expect(compareValues('0', '0e+0').kind).toBe('equal');
    expect(compareValues(0, '0e+0').kind).toBe('equal');
  });

  it('JSONシリアライズが循環参照を持つ → unserializable', () => {
    const circ: Record<string, unknown> = {};
    circ['self'] = circ;
    expect(compareValues(circ, 1).kind).toBe('unserializable');
  });
});

// ---- compareCallSets ----

type CR = { name: string; args: unknown; result: unknown; durationMs: number };

function rec(name: string, args: unknown, result: unknown): CR {
  return { name, args, result, durationMs: 0 };
}

describe('compareCallSets', () => {
  it('old空・new空 → 空配列', () => {
    expect(compareCallSets([], [])).toEqual([]);
  });

  it('old空・newあり → 全件 unmatched', () => {
    const result = compareCallSets([], [rec('fn', [1], 'a')]);
    expect(result).toHaveLength(1);
    expect(result[0].comparison).toBe('unmatched');
    expect(result[0].oldResult).toBeNull();
  });

  it('oldあり・new空 → 結果なし（oldの余りは捨てる）', () => {
    const result = compareCallSets([rec('fn', [1], 'a')], []);
    expect(result).toHaveLength(0);
  });

  it('同じ呼び出し・同じ結果 → equal', () => {
    const result = compareCallSets(
      [rec('parse', ['src'], { type: 'Program' })],
      [rec('parse', ['src'], { type: 'Program' })],
    );
    expect(result[0].comparison).toBe('equal');
  });

  it('同じ引数・結果が違う → different', () => {
    const result = compareCallSets(
      [rec('fn', [1], 'old')],
      [rec('fn', [1], 'new')],
    );
    expect(result[0].comparison).toBe('different');
    expect(result[0].oldResult).toBe('old');
    expect(result[0].newResult).toBe('new');
  });

  it('引数が違うと別キーとして unmatched', () => {
    const result = compareCallSets(
      [rec('fn', [1], 'a')],
      [rec('fn', [2], 'b')],
    );
    expect(result[0].comparison).toBe('unmatched');
  });

  it('同じ呼び出しが複数回ある場合は順番にマッチ（shift）', () => {
    const result = compareCallSets(
      [rec('fn', [1], 'first'), rec('fn', [1], 'second')],
      [rec('fn', [1], 'first'), rec('fn', [1], 'second')],
    );
    expect(result[0].comparison).toBe('equal');
    expect(result[1].comparison).toBe('equal');
  });

  it('old 2回・new 3回 → 2件マッチ + 1件 unmatched', () => {
    const result = compareCallSets(
      [rec('fn', [1], 'a'), rec('fn', [1], 'b')],
      [rec('fn', [1], 'a'), rec('fn', [1], 'b'), rec('fn', [1], 'c')],
    );
    expect(result).toHaveLength(3);
    expect(result[2].comparison).toBe('unmatched');
  });

  it('funcName が違えば別キー', () => {
    const result = compareCallSets(
      [rec('fn1', [], 'x')],
      [rec('fn2', [], 'x')],
    );
    expect(result[0].comparison).toBe('unmatched');
    expect(result[0].funcName).toBe('fn2');
  });
});

// ---- VersionStats ヘルパー ----

function makeStats(
  passed: number,
  failed: number,
  opts: {
    timedOut?: boolean;
    failureKind?: 'Timeout' | 'OOM' | 'AssertionError' | 'ToolError' | 'Other';
  } = {},
) {
  return {
    version: '1.0.0',
    runs: [],
    medianWallMs: 100,
    passed,
    failed,
    timedOut: opts.timedOut ?? false,
    failureDetail: opts.failureKind ? { kind: opts.failureKind } : null,
    calls: [],
    funcTimings: [],
  };
}

// ---- classifyBreakageLayer ----

describe('classifyBreakageLayer', () => {
  it('old通過・new通過 → none', () => {
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(5, 0), [], [])).toBe('none');
  });

  it('old失敗・new失敗 → pre-existing', () => {
    expect(classifyBreakageLayer(makeStats(0, 1), makeStats(0, 1), [], [])).toBe('pre-existing');
  });

  it('old失敗・new通過 → fixed', () => {
    expect(classifyBreakageLayer(makeStats(0, 1), makeStats(5, 0), [], [])).toBe('fixed');
  });

  it('old通過・newタイムアウト → layer3-time', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { timedOut: true }), [], [],
    )).toBe('layer3-time');
  });

  it('old通過・failureDetail=Timeout → layer3-time', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'Timeout' }), [], [],
    )).toBe('layer3-time');
  });

  it('old通過・failureDetail=OOM → layer3-memory', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'OOM' }), [], [],
    )).toBe('layer3-memory');
  });

  it('退行 + different比較あり → layer2', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 'a', newResult: 'b', comparison: 'different' as const }];
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(0, 1), comparisons, [])).toBe('layer2');
  });

  it('退行 + ulp-diffのみ → layer3-precision', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 1.0, newResult: 1.0 + Number.EPSILON, comparison: 'ulp-diff' as const }];
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(0, 1), comparisons, [])).toBe('layer3-precision');
  });

  // 問題3修正: タイミングデータは layer3-time 判定に使わない
  // （エラーで最後まで回せなかったテストの実行速度が誤って layer3-time になるのを防ぐ）
  it('退行 + 有意に遅い + タイムアウトなし → layer3-time にならず unknown', () => {
    const timingDiff = [{ name: 'fn', oldMedianMs: 1, newMedianMs: 10, count: 5, ratioNewOld: 10, lowConfidence: false }];
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(0, 1), [], timingDiff)).toBe('unknown');
  });

  it('退行 + 比較なし + 時間変化なし → unknown', () => {
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(0, 1), [], [])).toBe('unknown');
  });

  it('退行 + equal比較のみ → unknown', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 'x', newResult: 'x', comparison: 'equal' as const }];
    expect(classifyBreakageLayer(makeStats(5, 0), makeStats(0, 1), comparisons, [])).toBe('unknown');
  });

  it('timedOut が different より優先される', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 'a', newResult: 'b', comparison: 'different' as const }];
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { timedOut: true }), comparisons, [],
    )).toBe('layer3-time');
  });

  it('OOM が different より優先される', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 'a', newResult: 'b', comparison: 'different' as const }];
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'OOM' }), comparisons, [],
    )).toBe('layer3-memory');
  });

  it('AssertionError だが ulpLevel 空 → unknown（精度誤検知の防止）', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'AssertionError' }), [], [],
    )).toBe('unknown');
  });

  it('passed=0 / failed=0 の old → oldPassed=true（failed==0）', () => {
    // 辺境: テスト出力なし、両方 failed=0 → none
    expect(classifyBreakageLayer(makeStats(0, 0), makeStats(0, 0), [], [])).toBe('none');
  });

  // 問題3追加検証: エラーで完走できなかった場合も layer3-time に流れない
  it('ToolError → tool-error (layer3-time でない)', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'ToolError' }), [], [],
    )).toBe('tool-error');
  });

  it('Other エラー + different なし → runtime-error (layer3-time でない)', () => {
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'Other' }), [], [],
    )).toBe('runtime-error');
  });

  it('Other エラー + different あり → layer2（戻り値差を優先）', () => {
    const comparisons = [{ funcName: 'fn', args: [], oldResult: 'a', newResult: 'b', comparison: 'different' as const }];
    expect(classifyBreakageLayer(
      makeStats(5, 0), makeStats(0, 1, { failureKind: 'Other' }), comparisons, [],
    )).toBe('layer2');
  });
});

// ---- isSignificantlySlower ----

describe('isSignificantlySlower', () => {
  it('空 → false', () => {
    expect(isSignificantlySlower([])).toBe(false);
  });

  it('全て lowConfidence → false', () => {
    expect(isSignificantlySlower([
      { name: 'fn', oldMedianMs: 1, newMedianMs: 10, count: 2, ratioNewOld: 10, lowConfidence: true },
    ])).toBe(false);
  });

  it('ratio <= 2.0 → false', () => {
    expect(isSignificantlySlower([
      { name: 'fn', oldMedianMs: 1, newMedianMs: 2, count: 5, ratioNewOld: 2.0, lowConfidence: false },
    ])).toBe(false);
  });

  it('ratio > 2.0 かつ lowConfidence=false → true', () => {
    expect(isSignificantlySlower([
      { name: 'fn', oldMedianMs: 1, newMedianMs: 3, count: 5, ratioNewOld: 3.0, lowConfidence: false },
    ])).toBe(true);
  });

  it('複数あり、1つだけ有意に遅い → true', () => {
    expect(isSignificantlySlower([
      { name: 'a', oldMedianMs: 1, newMedianMs: 1.5, count: 5, ratioNewOld: 1.5, lowConfidence: false },
      { name: 'b', oldMedianMs: 1, newMedianMs: 5, count: 5, ratioNewOld: 5.0, lowConfidence: false },
    ])).toBe(true);
  });

  it('高ratioだが count < 3 (lowConfidence) → false', () => {
    expect(isSignificantlySlower([
      { name: 'fn', oldMedianMs: 1, newMedianMs: 100, count: 2, ratioNewOld: 100, lowConfidence: true },
    ])).toBe(false);
  });
});

// ---- diffFuncTimings ----

type FTS = { name: string; count: number; medianMs: number; totalMs: number };
function ts(name: string, count: number, medianMs: number): FTS {
  return { name, count, medianMs, totalMs: medianMs * count };
}

describe('diffFuncTimings', () => {
  it('空 → 空', () => {
    expect(diffFuncTimings([], [])).toEqual([]);
  });

  it('old にあり new にない → 除外', () => {
    expect(diffFuncTimings([ts('fn', 5, 1)], [])).toEqual([]);
  });

  it('new にあり old にない → 除外（双方向ではない）', () => {
    expect(diffFuncTimings([], [ts('fn', 5, 1)])).toEqual([]);
  });

  it('両方にある → ratio を計算', () => {
    const result = diffFuncTimings([ts('fn', 5, 1)], [ts('fn', 5, 3)]);
    expect(result).toHaveLength(1);
    expect(result[0].ratioNewOld).toBe(3.0);
    expect(result[0].name).toBe('fn');
  });

  it('oldMedianMs=0 → ratio=0（ゼロ除算なし）', () => {
    const result = diffFuncTimings([ts('fn', 5, 0)], [ts('fn', 5, 5)]);
    expect(result[0].ratioNewOld).toBe(0);
  });

  it('count < 3 → lowConfidence=true', () => {
    const result = diffFuncTimings([ts('fn', 2, 1)], [ts('fn', 2, 5)]);
    expect(result[0].lowConfidence).toBe(true);
  });

  it('count >= 3 → lowConfidence=false', () => {
    const result = diffFuncTimings([ts('fn', 3, 1)], [ts('fn', 3, 5)]);
    expect(result[0].lowConfidence).toBe(false);
  });

  it('ratio の降順にソート', () => {
    const result = diffFuncTimings(
      [ts('a', 5, 1), ts('b', 5, 1), ts('c', 5, 1)],
      [ts('a', 5, 2), ts('b', 5, 5), ts('c', 5, 1)],
    );
    expect(result[0].name).toBe('b');
    expect(result[1].name).toBe('a');
    expect(result[2].name).toBe('c');
  });

  it('count は新旧の max を使用', () => {
    const result = diffFuncTimings([ts('fn', 3, 1)], [ts('fn', 7, 2)]);
    expect(result[0].count).toBe(7);
  });
});

// ---- buildFilteredTestCmd (問題1: 使用関数のみのテスト実行) ----

describe('buildFilteredTestCmd', () => {
  it('testNames が空の場合は元のコマンドをそのまま返す', () => {
    expect(buildFilteredTestCmd('npm test', 'jest', new Set())).toBe('npm test');
  });

  it('jest: --testNamePattern を追加', () => {
    const result = buildFilteredTestCmd('jest', 'jest', new Set(['foo test']));
    expect(result).toContain('--testNamePattern=');
    expect(result).toContain('foo test');
  });

  it('mocha: --grep を追加', () => {
    const result = buildFilteredTestCmd('mocha', 'mocha', new Set(['my test']));
    expect(result).toContain('--grep');
    expect(result).toContain('my test');
  });

  it('vitest: --testNamePattern を追加', () => {
    const result = buildFilteredTestCmd('npx vitest run', 'vitest', new Set(['suite > case']));
    expect(result).toContain('--testNamePattern=');
    expect(result).toContain('suite');
  });

  // 問題1修正の核心: unknown フレームワークでは名前フィルタをかけず元のコマンドに戻す
  it('unknown フレームワーク: フィルタせず元のコマンドを返す（全テストへフォールバック）', () => {
    const result = buildFilteredTestCmd('npm test', 'unknown', new Set(['fn test']));
    expect(result).toBe('npm test');
  });

  it('複数のテスト名を OR パターンに結合', () => {
    const result = buildFilteredTestCmd('jest', 'jest', new Set(['test A', 'test B']));
    expect(result).toContain('test A');
    expect(result).toContain('test B');
    expect(result).toContain('|');
  });

  it('正規表現メタ文字をエスケープする', () => {
    const result = buildFilteredTestCmd('jest', 'jest', new Set(['fn(x)']));
    // JSON.stringify が \ を \\ にするため出力文字列中では \\( になる
    expect(result).toContain('fn\\\\(x\\\\)');
  });
});

// ---- installLibraryVersion (問題2: 依存込みインストール) ----

const mockedSpawnSync = vi.mocked(spawnSync);

describe('installLibraryVersion', () => {
  beforeEach(() => {
    mockedSpawnSync.mockReturnValue({ status: 0, stdout: Buffer.from(''), stderr: Buffer.from(''), pid: 0, output: [], signal: null, error: undefined } as ReturnType<typeof spawnSync>);
  });

  afterEach(() => {
    mockedSpawnSync.mockClear();
  });

  it('npm install {pkg}@{version} --no-save ... を spawnSync で呼び出す', () => {
    installLibraryVersion('/tmp/client', 'lodash', '4.17.21');
    expect(mockedSpawnSync).toHaveBeenCalledWith(
      'npm',
      expect.arrayContaining(['install', 'lodash@4.17.21', '--no-save']),
      expect.objectContaining({ cwd: '/tmp/client' }),
    );
  });

  it('--prefer-offline --no-audit --no-fund --legacy-peer-deps を含む', () => {
    installLibraryVersion('/tmp/client', 'lodash', '4.0.0');
    const args = mockedSpawnSync.mock.calls[0][1] as string[];
    expect(args).toContain('--prefer-offline');
    expect(args).toContain('--no-audit');
    expect(args).toContain('--no-fund');
    expect(args).toContain('--legacy-peer-deps');
  });

  it('npm install が非ゼロ終了した場合はエラーをスロー', () => {
    mockedSpawnSync.mockReturnValue({ status: 1, stdout: Buffer.from(''), stderr: Buffer.from('ERESOLVE'), pid: 0, output: [], signal: null, error: undefined } as ReturnType<typeof spawnSync>);
    expect(() => installLibraryVersion('/tmp/client', 'lodash', '4.0.0')).toThrow(/npm install.*failed/);

  });
});
