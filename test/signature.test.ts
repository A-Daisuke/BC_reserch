import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { analyzePair, type AnalysisEntry } from '../src/signature';

// ---- helpers ----

let tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'sig-test-'));
  tmpDirs.push(d);
  return d;
}

function write(dir: string, rel: string, content: string): void {
  const fp = path.join(dir, rel);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content, 'utf8');
}

afterEach(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
});

function makeEntry(fns: string[]): AnalysisEntry {
  return {
    pairId: 'mylib__1.0.0__owner_repo',
    pkg: 'mylib',
    newVersion: '1.0.0',
    oldVersion: '0.9.0',
    reachableFunctions: fns.map((n, i) => ({ name: n, depth: i })),
    status: 'ok',
  };
}

function setupLibs(d: string, oldCode: string, newCode: string) {
  const pid = 'mylib__1.0.0__owner_repo';
  const pkgJson = JSON.stringify({ name: 'mylib', main: 'index.js' });
  write(d, `${pid}/lib_old/index.js`, oldCode);
  write(d, `${pid}/lib_old/package.json`, pkgJson);
  write(d, `${pid}/lib_new/index.js`, newCode);
  write(d, `${pid}/lib_new/package.json`, pkgJson);
}

// ---- Tier 分類 ----

describe('signature.analyzePair – tier 分類', () => {
  it('シグネチャが変わっていない → tier=2', () => {
    const d = tmpDir();
    const code = 'function parse(src) { return src; } module.exports = { parse };';
    setupLibs(d, code, code);

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.tier).toBe(2);
    expect(result.status).toBe('ok');
  });

  it('シグネチャが変わった → tier=1', () => {
    const d = tmpDir();
    setupLibs(d,
      'function parse(src) { return src; } module.exports = { parse };',
      'function parse(src, opts) { return src; } module.exports = { parse };',
    );

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.tier).toBe(1);
  });

  it('一つでも変化があれば tier=1', () => {
    const d = tmpDir();
    setupLibs(d,
      'function a(x) {} function b(y) {} module.exports = { a, b };',
      'function a(x) {} function b(y, z) {} module.exports = { a, b };',
    );

    const result = analyzePair(makeEntry(['a', 'b']), d);
    expect(result.tier).toBe(1);
    const aRes = result.functions.find(f => f.name === 'a')!;
    const bRes = result.functions.find(f => f.name === 'b')!;
    expect(aRes.changed).toBe(false);
    expect(bRes.changed).toBe(true);
  });
});

// ---- 引数の数の変化 ----

describe('signature.analyzePair – 引数の数', () => {
  it('引数が 1 → 2 に増えた → changed=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function f(a) {} module.exports = { f };',
      'function f(a, b) {} module.exports = { f };',
    );
    const result = analyzePair(makeEntry(['f']), d);
    const fn = result.functions[0];
    expect(fn.changed).toBe(true);
    expect(fn.reasons.some(r => r.includes('引数の数'))).toBe(true);
  });

  it('引数が 2 → 1 に減った → changed=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function g(a, b) {} module.exports = { g };',
      'function g(a) {} module.exports = { g };',
    );
    const result = analyzePair(makeEntry(['g']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('引数が 0 → 0 のまま → changed=false', () => {
    const d = tmpDir();
    const code = 'function h() {} module.exports = { h };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['h']), d);
    expect(result.functions[0].changed).toBe(false);
  });
});

// ---- 引数名の変化 ----

describe('signature.analyzePair – 引数名の変化', () => {
  it('引数名が変わった → changed=true かつ reasons に記録', () => {
    const d = tmpDir();
    setupLibs(d,
      'function fn(input) {} module.exports = { fn };',
      'function fn(value) {} module.exports = { fn };',
    );
    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('引数[0]名'))).toBe(true);
  });

  it('引数名が同じなら changed=false', () => {
    const d = tmpDir();
    const code = 'function fn(input) {} module.exports = { fn };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(false);
  });
});

// ---- 引数の optional / default 変化 ----

describe('signature.analyzePair – optional / default', () => {
  it('TypeScript: 引数 optional が追加された → changed=true', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    // Use .d.ts files to get type information
    write(d, `${pid}/lib_old/index.js`, 'function fn(x) {} module.exports = { fn };');
    write(d, `${pid}/lib_old/index.d.ts`, 'export declare function fn(x: string): void;');
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));
    write(d, `${pid}/lib_new/index.js`, 'function fn(x, y) {} module.exports = { fn };');
    write(d, `${pid}/lib_new/index.d.ts`, 'export declare function fn(x: string, y?: number): void;');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));

    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('デフォルト値が追加された → changed=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function fn(x) {} module.exports = { fn };',
      'function fn(x = 0) {} module.exports = { fn };',
    );
    const result = analyzePair(makeEntry(['fn']), d);
    // hasDefault が変わる
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('hasDefault'))).toBe(true);
  });
});

// ---- async / generator 変化 ----

describe('signature.analyzePair – async / generator', () => {
  it('同期 → async に変わった → changed=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function fn(x) { return x; } module.exports = { fn };',
      'async function fn(x) { return x; } module.exports = { fn };',
    );
    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('isAsync'))).toBe(true);
  });

  it('async のまま変わらない → changed=false', () => {
    const d = tmpDir();
    const code = 'async function fn(x) { return x; } module.exports = { fn };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('通常関数 → ジェネレーター → changed=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function fn(n) { return n; } module.exports = { fn };',
      'function* fn(n) { yield n; } module.exports = { fn };',
    );
    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('isGenerator'))).toBe(true);
  });
});

// ---- 型情報の変化（.d.ts 優先） ----

describe('signature.analyzePair – 型情報 (.d.ts)', () => {
  it('.d.ts があれば型情報を使って比較', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    write(d, `${pid}/lib_old/index.js`, 'function parse(x) { return x; } module.exports = { parse };');
    write(d, `${pid}/lib_old/index.d.ts`, 'export declare function parse(x: string): string;');
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));
    write(d, `${pid}/lib_new/index.js`, 'function parse(x) { return x; } module.exports = { parse };');
    write(d, `${pid}/lib_new/index.d.ts`, 'export declare function parse(x: number): number;');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('引数[0]型'))).toBe(true);
  });

  it('型情報が両方 unknown → 型の違いを報告しない', () => {
    const d = tmpDir();
    // JS only, no .d.ts — both params will be 'unknown'
    setupLibs(d,
      'function parse(x) { return x; } module.exports = { parse };',
      'function parse(x) { return x; } module.exports = { parse };',
    );
    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('戻り値型が変わった → changed=true', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    write(d, `${pid}/lib_old/index.js`, 'function fn() {} module.exports = { fn };');
    write(d, `${pid}/lib_old/index.d.ts`, 'export declare function fn(): string;');
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));
    write(d, `${pid}/lib_new/index.js`, 'function fn() {} module.exports = { fn };');
    write(d, `${pid}/lib_new/index.d.ts`, 'export declare function fn(): number;');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js', types: 'index.d.ts' }));

    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('戻り値型'))).toBe(true);
  });

  it('戻り値型が両方 unknown → 型の違いを報告しない', () => {
    const d = tmpDir();
    // JS only, no return type annotation
    setupLibs(d,
      'function fn() { return 1; } module.exports = { fn };',
      'function fn() { return "x"; } module.exports = { fn };',
    );
    const result = analyzePair(makeEntry(['fn']), d);
    // No type info → type difference not detected
    expect(result.functions[0].reasons.some(r => r.includes('戻り値型'))).toBe(false);
  });
});

// ---- 関数の存在有無 ----

describe('signature.analyzePair – 関数の存在有無', () => {
  it('旧バージョンにのみ存在 → changed=true (新バージョンに関数なし)', () => {
    const d = tmpDir();
    setupLibs(d,
      'function oldFn() {} module.exports = { oldFn };',
      'function newFn() {} module.exports = { newFn };',
    );
    const result = analyzePair(makeEntry(['oldFn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].reasons.some(r => r.includes('新バージョンに関数なし'))).toBe(true);
  });

  it('両バージョンに存在しない → changed=false', () => {
    const d = tmpDir();
    setupLibs(d,
      'function other() {} module.exports = { other };',
      'function other() {} module.exports = { other };',
    );
    const result = analyzePair(makeEntry(['nonexistent']), d);
    expect(result.functions[0].changed).toBe(false);
    expect(result.functions[0].reasons).toHaveLength(0);
  });

  it('lib_old が存在しない → oldSig=null → changed=true', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    write(d, `${pid}/lib_new/index.js`, 'function fn() {} module.exports = { fn };');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));

    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].oldSig).toBeNull();
  });
});

// ---- resolveLibraryEntry / エントリ解決 ----

describe('signature.analyzePair – resolveLibraryEntry', () => {
  it('exports 文字列フィールドで解決', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function fn() {} module.exports = { fn };';
    write(d, `${pid}/lib_old/dist/index.js`, code);
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', exports: './dist/index.js' }));
    write(d, `${pid}/lib_new/dist/index.js`, code);
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', exports: './dist/index.js' }));

    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.status).toBe('ok');
    expect(result.tier).toBe(2);
  });

  it('lib_new が存在しない → throws', () => {
    const d = tmpDir();
    expect(() => analyzePair(makeEntry(['fn']), d)).toThrow();
  });

  it('module.exports = require("./sub") 再エクスポート', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    write(d, `${pid}/lib_old/index.js`, 'module.exports = require("./sub");');
    write(d, `${pid}/lib_old/sub.js`, 'function fn(x) {} module.exports = { fn };');
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));
    write(d, `${pid}/lib_new/index.js`, 'module.exports = require("./sub");');
    write(d, `${pid}/lib_new/sub.js`, 'function fn(x, y) {} module.exports = { fn };');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));

    const result = analyzePair(makeEntry(['fn']), d);
    expect(result.tier).toBe(1);
  });
});

// ---- reachableFunctions が空の場合 ----

describe('signature.analyzePair – 空入力', () => {
  it('reachableFunctions が空 → tier=2', () => {
    const d = tmpDir();
    const code = 'function fn() {} module.exports = { fn };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry([]), d);
    expect(result.tier).toBe(2);
    expect(result.functions).toHaveLength(0);
  });
});

// ---- メタデータのパススルー ----

describe('signature.analyzePair – メタデータ', () => {
  it('pairId / pkg / バージョン情報が正しく引き継がれる', () => {
    const d = tmpDir();
    const code = 'function fn() {} module.exports = { fn };';
    setupLibs(d, code, code);

    const entry = makeEntry(['fn']);
    const result = analyzePair(entry, d);
    expect(result.pairId).toBe(entry.pairId);
    expect(result.pkg).toBe(entry.pkg);
    expect(result.newVersion).toBe(entry.newVersion);
    expect(result.oldVersion).toBe(entry.oldVersion);
    expect(result.status).toBe('ok');
  });
});
