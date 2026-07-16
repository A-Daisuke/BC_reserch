import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseCsv, makePairId, findPreviousVersion, fetchPair, type CsvRow } from '../src/fetch';

// ---- helpers ----

function makeRow(overrides: Partial<CsvRow> = {}): CsvRow {
  return {
    L__nameWithOwner: 'sindresorhus/camelcase',
    L__npm_pkg: 'camelcase',
    L__commit_version: '^5.3.0',
    S__nameWithOwner: 'owner/repo',
    S__npm_pkg: 'my-pkg',
    S__commit_id: 'abc1234567890',
    L__version: '5.3.1',
    L__hash: 'deadbeef',
    state: 'failure',
    ...overrides,
  };
}

// ---- parseCsv ----

describe('parseCsv', () => {
  it('空文字列 → 空配列', () => {
    expect(parseCsv('')).toEqual([]);
  });

  it('ヘッダーのみ（1行）→ 空配列', () => {
    expect(parseCsv('a,b,c')).toEqual([]);
  });

  it('基本的な2行CSV', () => {
    const csv = 'L__npm_pkg,L__version,S__nameWithOwner,L__nameWithOwner,L__commit_version,S__npm_pkg,S__commit_id,L__hash,state\nacorn,5.0.0,owner/repo,foo/bar,^4.0.0,my-pkg,abc123,hash1,failure';
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0].L__npm_pkg).toBe('acorn');
    expect(rows[0].L__version).toBe('5.0.0');
    expect(rows[0].state).toBe('failure');
  });

  it('クォートフィールド（フィールド内カンマ）', () => {
    const csv = 'a,b\n"hello, world","foo"';
    const rows = parseCsv(csv) as unknown as Record<string, string>[];
    expect(rows[0].a).toBe('hello, world');
    expect(rows[0].b).toBe('foo');
  });

  it('ダブルクォートエスケープ（"" → "）', () => {
    const csv = 'a,b\n"say ""hello""","bar"';
    const rows = parseCsv(csv) as unknown as Record<string, string>[];
    expect(rows[0].a).toBe('say "hello"');
  });

  it('クォート内の改行はサポートされない（実装の制約）', () => {
    // parseCsv は RFC 4180 のマルチライン引用フィールドを実装していない。
    // 改行で行を分割するため、クォート内改行は 2 行として扱われる。
    const csv = 'a,b\n"line1\nline2","c"';
    const rows = parseCsv(csv);
    expect(rows.length).toBeGreaterThanOrEqual(1);
  });

  it('末尾改行があっても正常にパース', () => {
    const csv = 'a,b\nfoo,bar\n';
    expect(parseCsv(csv)).toHaveLength(1);
  });

  it('値が不足している行（ヘッダー列数より少ない）→ 欠損は空文字', () => {
    const csv = 'a,b,c\nfoo,bar';
    const rows = parseCsv(csv) as unknown as Record<string, string>[];
    expect(rows[0].a).toBe('foo');
    expect(rows[0].b).toBe('bar');
    expect(rows[0].c).toBe('');
  });

  it('空行をスキップ', () => {
    const csv = 'a,b\nfoo,bar\n\nbaz,qux\n';
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(2);
  });

  it('全フィールドが空クォート', () => {
    const csv = 'a,b\n"",""';
    const rows = parseCsv(csv) as unknown as Record<string, string>[];
    expect(rows[0].a).toBe('');
    expect(rows[0].b).toBe('');
  });

  it('複数行', () => {
    const csv = 'a,b\nx,1\ny,2\nz,3';
    expect(parseCsv(csv)).toHaveLength(3);
  });
});

// ---- makePairId ----

describe('makePairId', () => {
  it('通常パッケージ', () => {
    const row = makeRow({ L__npm_pkg: 'acorn', L__version: '5.6.0', S__nameWithOwner: 'owner/repo' });
    expect(makePairId(row)).toBe('acorn__5.6.0__owner_repo');
  });

  it('スコープパッケージ（@ を _ に、/ を _ に変換）', () => {
    const row = makeRow({ L__npm_pkg: '@babel/core', L__version: '7.0.0', S__nameWithOwner: 'foo/bar' });
    expect(makePairId(row)).toBe('_babel_core__7.0.0__foo_bar');
  });

  it('パッケージ名にスラッシュを含む（スコープ外）', () => {
    const row = makeRow({ L__npm_pkg: 'some/pkg', L__version: '1.0.0', S__nameWithOwner: 'a/b' });
    expect(makePairId(row)).toBe('some_pkg__1.0.0__a_b');
  });

  it('バージョンにプレリリース文字列', () => {
    const row = makeRow({ L__npm_pkg: 'uuid', L__version: '8.0.0-beta.0', S__nameWithOwner: 'x/y' });
    expect(makePairId(row)).toBe('uuid__8.0.0-beta.0__x_y');
  });

  it('S__nameWithOwner の owner と repo を正しく分割', () => {
    const row = makeRow({ L__npm_pkg: 'lodash', L__version: '4.0.0', S__nameWithOwner: 'myowner/myrepo' });
    expect(makePairId(row)).toBe('lodash__4.0.0__myowner_myrepo');
  });
});

// ---- findPreviousVersion ----

describe('findPreviousVersion', () => {
  let tmpCacheDir: string;

  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
    tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetch-test-cache-'));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  });

  function mockRegistry(time: Record<string, string>, ok = true) {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok,
      status: ok ? 200 : 404,
      json: async () => ({ time }),
    });
  }

  it('直前バージョンを正しく選択', async () => {
    mockRegistry({
      '1.0.0': '2020-01-01T00:00:00.000Z',
      '1.1.0': '2020-06-01T00:00:00.000Z',
      '1.2.0': '2021-01-01T00:00:00.000Z',
    });
    const prev = await findPreviousVersion('pkg', '1.2.0', tmpCacheDir);
    expect(prev).toBe('1.1.0');
  });

  it('プレリリースバージョンを除外', async () => {
    mockRegistry({
      '1.0.0': '2020-01-01T00:00:00.000Z',
      '1.1.0-beta.1': '2020-06-01T00:00:00.000Z',
      '1.1.0': '2020-12-01T00:00:00.000Z',
    });
    const prev = await findPreviousVersion('pkg', '1.1.0', tmpCacheDir);
    expect(prev).toBe('1.0.0');
  });

  it('"created" と "modified" キーを除外', async () => {
    mockRegistry({
      created: '2019-01-01T00:00:00.000Z',
      modified: '2022-01-01T00:00:00.000Z',
      '1.0.0': '2020-01-01T00:00:00.000Z',
      '1.1.0': '2021-01-01T00:00:00.000Z',
    });
    const prev = await findPreviousVersion('pkg', '1.1.0', tmpCacheDir);
    expect(prev).toBe('1.0.0');
  });

  it('前バージョンが存在しない → エラー', async () => {
    mockRegistry({ '1.0.0': '2020-01-01T00:00:00.000Z' });
    await expect(findPreviousVersion('pkg', '1.0.0', tmpCacheDir))
      .rejects.toThrow('No previous stable version');
  });

  it('指定バージョンがレジストリに存在しない → エラー', async () => {
    mockRegistry({ '1.0.0': '2020-01-01T00:00:00.000Z' });
    await expect(findPreviousVersion('pkg', '2.0.0', tmpCacheDir))
      .rejects.toThrow('not found in registry');
  });

  it('レジストリが 4xx を返す → エラー', async () => {
    mockRegistry({}, false);
    await expect(findPreviousVersion('pkg', '1.0.0', tmpCacheDir))
      .rejects.toThrow('npm registry returned');
  });

  it('time フィールドがない → 空オブジェクトとして扱い、バージョン未発見エラー', async () => {
    (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      json: async () => ({}),
    });
    await expect(findPreviousVersion('pkg', '1.0.0', tmpCacheDir))
      .rejects.toThrow('not found in registry');
  });

  it('同時刻のバージョンが複数あっても最新を選択', async () => {
    mockRegistry({
      '1.0.0': '2020-01-01T00:00:00.000Z',
      '1.0.1': '2020-06-01T00:00:00.000Z',
      '1.0.2': '2020-06-01T00:00:00.000Z',
      '1.1.0': '2021-01-01T00:00:00.000Z',
    });
    const prev = await findPreviousVersion('pkg', '1.1.0', tmpCacheDir);
    // どちらか一方が返ればOK
    expect(['1.0.1', '1.0.2']).toContain(prev);
  });
});

// ---- fetchPair ----

describe('fetchPair', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fetchpair-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('meta.json が既に存在する場合は skipped を返す', async () => {
    const row = makeRow();
    const pairId = makePairId(row);
    const pairDir = path.join(tmpDir, pairId);
    fs.mkdirSync(pairDir, { recursive: true });
    fs.writeFileSync(path.join(pairDir, 'meta.json'), '{}');

    const result = await fetchPair(row, tmpDir);
    expect(result.status).toBe('skipped');
    expect(result.pairId).toBe(pairId);
  });

  it('findPreviousVersion 失敗 → error を返し error.json を書く', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network error')));
    const row = makeRow();
    const result = await fetchPair(row, tmpDir);
    vi.unstubAllGlobals();

    expect(result.status).toBe('error');
    expect(result.error).toContain('network error');

    const pairDir = path.join(tmpDir, makePairId(row));
    expect(fs.existsSync(path.join(pairDir, 'error.json'))).toBe(true);
    expect(fs.existsSync(path.join(pairDir, 'meta.json'))).toBe(false);
  });
});
