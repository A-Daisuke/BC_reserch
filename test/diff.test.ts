import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { analyzePair } from '../src/diff';

// ---- helpers ----

let tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-test-'));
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

// SigEntry を組み立てるヘルパー。pairId は tmp ディレクトリ直下のサブパスになる。
function makeEntry(fns: string[]) {
  return {
    pairId: 'mylib__1.0.0__owner_repo',
    pkg: 'mylib',
    newVersion: '1.0.0',
    oldVersion: '0.9.0',
    tier: 2 as const,
    functions: fns.map(n => ({ name: n, changed: false })),
    status: 'ok' as const,
  };
}

// dataDir/pairId/{lib_old,lib_new} にファイルを書き込む
function setupLibs(d: string, oldCode: string, newCode: string, pkg = 'mylib') {
  const pid = 'mylib__1.0.0__owner_repo';
  const pkg_json = JSON.stringify({ name: pkg, main: 'index.js' });
  write(d, `${pid}/lib_old/index.js`, oldCode);
  write(d, `${pid}/lib_old/package.json`, pkg_json);
  write(d, `${pid}/lib_new/index.js`, newCode);
  write(d, `${pid}/lib_new/package.json`, pkg_json);
}

// ---- 基本ケース ----

describe('diff.analyzePair – 本体変化検出', () => {
  it('関数本体が同一 → changed=false / bodyChanged=false', () => {
    const d = tmpDir();
    const code = 'function parse(src) { return src.trim(); } module.exports = { parse };';
    setupLibs(d, code, code);

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(false);
    expect(result.functions[0].changed).toBe(false);
  });

  it('関数本体が変わった → changed=true / bodyChanged=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function parse(src) { return src.trim(); } module.exports = { parse };',
      'function parse(src) { return src.toUpperCase(); } module.exports = { parse };',
    );

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(true);
    expect(result.functions[0].changed).toBe(true);
    expect(result.functions[0].oldHash).not.toBeNull();
    expect(result.functions[0].newHash).not.toBeNull();
    expect(result.functions[0].oldHash).not.toBe(result.functions[0].newHash);
  });

  it('コメントのみ変更 → ハッシュ変わらず changed=false', () => {
    const d = tmpDir();
    setupLibs(d,
      'function parse(src) { /* old */ return src; } module.exports = { parse };',
      'function parse(src) { /* new */ return src; } module.exports = { parse };',
    );

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('空白のみの違い → ハッシュ変わらず changed=false', () => {
    const d = tmpDir();
    setupLibs(d,
      'function parse(src) { return src; } module.exports = { parse };',
      'function parse(src){return src;} module.exports = { parse };',
    );

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('複数関数のうち一つが変化 → bodyChanged=true', () => {
    const d = tmpDir();
    setupLibs(d,
      'function parse() { return 1; } function stringify() { return "a"; } module.exports = { parse, stringify };',
      'function parse() { return 1; } function stringify() { return "b"; } module.exports = { parse, stringify };',
    );

    const result = analyzePair(makeEntry(['parse', 'stringify']), d);
    expect(result.bodyChanged).toBe(true);
    const parseFunc = result.functions.find(f => f.name === 'parse')!;
    const stringifyFunc = result.functions.find(f => f.name === 'stringify')!;
    expect(parseFunc.changed).toBe(false);
    expect(stringifyFunc.changed).toBe(true);
  });

  it('追跡対象の関数が存在しない → oldHash=null / newHash=null / changed=false', () => {
    const d = tmpDir();
    setupLibs(d,
      'function other() { return 1; }',
      'function other() { return 1; }',
    );

    const result = analyzePair(makeEntry(['nonexistent']), d);
    expect(result.functions[0].changed).toBe(false);
    expect(result.functions[0].oldHash).toBeNull();
    expect(result.functions[0].newHash).toBeNull();
  });

  it('空の関数リスト → bodyChanged=false', () => {
    const d = tmpDir();
    const code = 'function parse() {} module.exports = { parse };';
    setupLibs(d, code, code);

    const result = analyzePair(makeEntry([]), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(false);
    expect(result.functions).toHaveLength(0);
  });
});

// ---- エントリ解決パターン ----

describe('diff.analyzePair – resolveLibraryEntry', () => {
  it('main フィールドで解決', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function parse() { return 1; } module.exports = { parse };';
    write(d, `${pid}/lib_old/src/main.js`, code);
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: './src/main.js' }));
    write(d, `${pid}/lib_new/src/main.js`, code);
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: './src/main.js' }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(false);
  });

  it('exports 文字列で解決', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function parse() { return 1; } module.exports = { parse };';
    write(d, `${pid}/lib_old/dist/index.js`, code);
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', exports: './dist/index.js' }));
    write(d, `${pid}/lib_new/dist/index.js`, code);
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', exports: './dist/index.js' }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(false);
  });

  it('exports オブジェクト .require フィールドで解決', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function parse() { return 42; } module.exports = { parse };';
    write(d, `${pid}/lib_old/cjs/index.js`, code);
    write(d, `${pid}/lib_old/package.json`,
      JSON.stringify({ name: 'mylib', exports: { require: './cjs/index.js' } }));
    write(d, `${pid}/lib_new/cjs/index.js`, code);
    write(d, `${pid}/lib_new/package.json`,
      JSON.stringify({ name: 'mylib', exports: { require: './cjs/index.js' } }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.bodyChanged).toBe(false);
  });

  it('exports["."]. require フィールドで解決', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function parse() {} module.exports = { parse };';
    write(d, `${pid}/lib_old/cjs/index.js`, code);
    write(d, `${pid}/lib_old/package.json`,
      JSON.stringify({ name: 'mylib', exports: { '.': { require: './cjs/index.js' } } }));
    write(d, `${pid}/lib_new/cjs/index.js`, code);
    write(d, `${pid}/lib_new/package.json`,
      JSON.stringify({ name: 'mylib', exports: { '.': { require: './cjs/index.js' } } }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.status).toBe('ok');
    expect(result.bodyChanged).toBe(false);
  });

  it('lib_new が存在しない → throws', () => {
    const d = tmpDir();
    expect(() => analyzePair(makeEntry(['parse']), d)).toThrow();
  });

  it('lib_old が存在しない → oldHash=null・newHash!=null → changed=true', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    const code = 'function parse() { return 1; } module.exports = { parse };';
    write(d, `${pid}/lib_new/index.js`, code);
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));

    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].oldHash).toBeNull();
    expect(result.functions[0].newHash).not.toBeNull();
    expect(result.functions[0].changed).toBe(true);
  });
});

// ---- module.exports パターン ----

describe('diff.analyzePair – collectFunctionsFromFile パターン', () => {
  it('Pattern 1: function 宣言 + module.exports = { key: varRef }', () => {
    const d = tmpDir();
    setupLibs(d,
      'function myFunc() { return "old"; } module.exports = { myFunc };',
      'function myFunc() { return "new"; } module.exports = { myFunc };',
    );
    const result = analyzePair(makeEntry(['myFunc']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('Pattern 2: var foo = () => {} (アロー関数)', () => {
    const d = tmpDir();
    setupLibs(d,
      'var compute = () => { return 1; }; module.exports = { compute };',
      'var compute = () => { return 2; }; module.exports = { compute };',
    );
    const result = analyzePair(makeEntry(['compute']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('Pattern 5: module.exports = function namedFn() {}', () => {
    const d = tmpDir();
    setupLibs(d,
      'module.exports = function myExport() { return 1; }',
      'module.exports = function myExport() { return 2; }',
    );
    const result = analyzePair(makeEntry(['myExport']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('Pattern 6: module.exports = function() {} → __default__', () => {
    const d = tmpDir();
    setupLibs(d,
      'module.exports = function() { return 1; }',
      'module.exports = function() { return 1; }',
    );
    const result = analyzePair(makeEntry(['__default__']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('Pattern 7: module.exports = { key: func } インライン', () => {
    const d = tmpDir();
    setupLibs(d,
      'module.exports = { parse: function() { return 1; } }',
      'module.exports = { parse: function() { return 2; } }',
    );
    const result = analyzePair(makeEntry(['parse']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('Pattern 8: class メソッドは ClassName.prototype.methodName キーで収集される', () => {
    const d = tmpDir();
    // bodyHash は MethodDeclaration に非対応（FunctionDeclaration/Expression/ArrowFunction のみ）。
    // そのため oldHash/newHash どちらも null → changed=false。
    // ノードが収集されること自体は functions の has() で確認できる（diff 内部確認は不可）。
    const code = 'class Parser { parse() { return 1; } } module.exports = { Parser };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['Parser.prototype.parse']), d);
    // 収集はされるが bodyHash=null のため changed=false
    expect(result.functions[0].oldHash).toBeNull();
    expect(result.functions[0].newHash).toBeNull();
    expect(result.functions[0].changed).toBe(false);
  });

  it('Pattern 8: class メソッド 変化なし', () => {
    const d = tmpDir();
    const code = 'class Util { format(x) { return String(x); } } module.exports = { Util };';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['Util.prototype.format']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('Pattern 9: prototype 代入 → ClassName.prototype.methodName キー', () => {
    const d = tmpDir();
    setupLibs(d,
      'function Formatter() {} Formatter.prototype.format = function() { return "old"; }; module.exports = Formatter;',
      'function Formatter() {} Formatter.prototype.format = function() { return "new"; }; module.exports = Formatter;',
    );
    const result = analyzePair(makeEntry(['Formatter.prototype.format']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('Pattern 9: prototype 代入 変化なし', () => {
    const d = tmpDir();
    const code = 'function Fmt() {} Fmt.prototype.run = function() { return 0; }; module.exports = Fmt;';
    setupLibs(d, code, code);
    const result = analyzePair(makeEntry(['Fmt.prototype.run']), d);
    expect(result.functions[0].changed).toBe(false);
  });

  it('exports.foo = function() {} パターン', () => {
    const d = tmpDir();
    setupLibs(d,
      'exports.helper = function() { return "v1"; };',
      'exports.helper = function() { return "v2"; };',
    );
    const result = analyzePair(makeEntry(['helper']), d);
    expect(result.functions[0].changed).toBe(true);
  });

  it('module.exports = require("./sub") 再エクスポート', () => {
    const d = tmpDir();
    const pid = 'mylib__1.0.0__owner_repo';
    // lib_old: index.js → re-export sub.js
    write(d, `${pid}/lib_old/index.js`, 'module.exports = require("./sub");');
    write(d, `${pid}/lib_old/sub.js`, 'module.exports = { calc: function() { return 1; } };');
    write(d, `${pid}/lib_old/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));
    write(d, `${pid}/lib_new/index.js`, 'module.exports = require("./sub");');
    write(d, `${pid}/lib_new/sub.js`, 'module.exports = { calc: function() { return 2; } };');
    write(d, `${pid}/lib_new/package.json`, JSON.stringify({ name: 'mylib', main: 'index.js' }));

    const result = analyzePair(makeEntry(['calc']), d);
    expect(result.functions[0].changed).toBe(true);
  });
});

// ---- メタデータのパススルー ----

describe('diff.analyzePair – メタデータ', () => {
  it('pairId / pkg / バージョン情報が正しく引き継がれる', () => {
    const d = tmpDir();
    const code = 'function f() {} module.exports = { f };';
    setupLibs(d, code, code);

    const entry = makeEntry(['f']);
    const result = analyzePair(entry, d);
    expect(result.pairId).toBe(entry.pairId);
    expect(result.pkg).toBe(entry.pkg);
    expect(result.newVersion).toBe(entry.newVersion);
    expect(result.oldVersion).toBe(entry.oldVersion);
  });
});
