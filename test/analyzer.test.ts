import { describe, it, expect, afterEach } from 'vitest';
import { Project } from 'ts-morph';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  matchesLibrary,
  resolveModuleExportsName,
  resolveReExportFile,
  extractImportedFunctions,
  collectLibraryFunctions,
  trackDependencies,
  analyze,
} from '../src/analyzer';

// ---- テスト用ファイルシステムヘルパー ----

let tmpDirs: string[] = [];

function tmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'analyzer-test-'));
  tmpDirs.push(d);
  return d;
}

function write(dir: string, rel: string, content: string): string {
  const fp = path.join(dir, rel);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content, 'utf8');
  return fp;
}

function sourceFile(project: Project, fp: string) {
  return project.addSourceFileAtPath(fp);
}

afterEach(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
  tmpDirs = [];
});

// ---- matchesLibrary ----

describe('matchesLibrary', () => {
  const libPath = '/node_modules/acorn/index.js';

  it('パッケージ名の完全一致', () => {
    expect(matchesLibrary('acorn', libPath, '/project', 'acorn')).toBe(true);
  });

  it('サブパス一致', () => {
    expect(matchesLibrary('acorn/loose', libPath, '/project', 'acorn')).toBe(true);
  });

  it('別パッケージ → false', () => {
    expect(matchesLibrary('acorn-walk', libPath, '/project', 'acorn')).toBe(false);
  });

  it('プレフィックスが部分一致でも false', () => {
    expect(matchesLibrary('acornplus', libPath, '/project', 'acorn')).toBe(false);
  });

  it('libraryPackageName なし → 相対パスのみ判定', () => {
    expect(matchesLibrary('acorn', libPath, '/project', undefined)).toBe(false);
  });

  it('相対パスによる一致 (.js 拡張子自動補完)', () => {
    const d = tmpDir();
    const libFile = write(d, 'lib/index.js', '');
    expect(matchesLibrary('./lib/index', libFile, d, undefined)).toBe(true);
  });

  it('相対パス：.ts 拡張子', () => {
    const d = tmpDir();
    const libFile = write(d, 'lib/index.ts', '');
    expect(matchesLibrary('./lib/index', libFile, d, undefined)).toBe(true);
  });

  it('相対パスが一致しない → false', () => {
    const d = tmpDir();
    const libFile = write(d, 'lib/index.js', '');
    expect(matchesLibrary('./other/index', libFile, d, undefined)).toBe(false);
  });
});

// ---- resolveModuleExportsName ----

describe('resolveModuleExportsName', () => {
  function libFile(code: string) {
    const p = new Project({ useInMemoryFileSystem: true });
    return p.createSourceFile('/lib.js', code);
  }

  it('module.exports = Identifier → 識別子名を返す', () => {
    const f = libFile('module.exports = Promise;');
    expect(resolveModuleExportsName(f)).toBe('Promise');
  });

  it('module.exports = function name() {} → 関数名を返す', () => {
    const f = libFile('module.exports = function myFunc() {};');
    expect(resolveModuleExportsName(f)).toBe('myFunc');
  });

  it('module.exports = function() {} （無名）→ null', () => {
    const f = libFile('module.exports = function() {};');
    expect(resolveModuleExportsName(f)).toBeNull();
  });

  it('module.exports = {} → null（オブジェクトはIdentifier/FunctionExpressionではない）', () => {
    const f = libFile('module.exports = {};');
    expect(resolveModuleExportsName(f)).toBeNull();
  });

  it('module.exports なし → null', () => {
    const f = libFile('exports.foo = function() {};');
    expect(resolveModuleExportsName(f)).toBeNull();
  });
});

// ---- resolveReExportFile ----

describe('resolveReExportFile', () => {
  it('module.exports = require("./lib") → libファイルを返す', () => {
    const d = tmpDir();
    write(d, 'lib.js', 'module.exports = function real() {};');
    const mainPath = write(d, 'index.js', 'module.exports = require("./lib");');
    const p = new Project({ addFilesFromTsConfig: false });
    const main = p.addSourceFileAtPath(mainPath);
    const resolved = resolveReExportFile(main);
    expect(resolved).not.toBeNull();
    expect(resolved!.getFilePath()).toContain('lib.js');
  });

  it('二重代入 module.exports = exports = require("./lib")', () => {
    const d = tmpDir();
    write(d, 'lib.js', 'module.exports = function real() {};');
    const mainPath = write(d, 'index.js', 'module.exports = exports = require("./lib");');
    const p = new Project({ addFilesFromTsConfig: false });
    const main = p.addSourceFileAtPath(mainPath);
    const resolved = resolveReExportFile(main);
    expect(resolved).not.toBeNull();
  });

  it('パッケージ名 require（"."で始まらない）→ null（外部パッケージは辿らない）', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/index.js', 'module.exports = require("lodash");');
    expect(resolveReExportFile(f)).toBeNull();
  });

  it('require なし → null', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/index.js', 'module.exports = {};');
    expect(resolveReExportFile(f)).toBeNull();
  });

  it('対象ファイルが存在しない → null', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/index.js', 'module.exports = require("./nonexistent");');
    expect(resolveReExportFile(f)).toBeNull();
  });
});

// ---- collectLibraryFunctions ----

describe('collectLibraryFunctions', () => {
  function libWith(code: string) {
    const d = tmpDir();
    const fp = write(d, 'index.js', code);
    const p = new Project({ addFilesFromTsConfig: false });
    return collectLibraryFunctions(p.addSourceFileAtPath(fp));
  }

  it('Pattern1: function 宣言', () => {
    const fns = libWith('function parse() {}');
    expect(fns.has('parse')).toBe(true);
  });

  it('Pattern2: var foo = function() {}', () => {
    const fns = libWith('var foo = function() {};');
    expect(fns.has('foo')).toBe(true);
  });

  it('Pattern2: const foo = () => {}', () => {
    const fns = libWith('const foo = () => {};');
    expect(fns.has('foo')).toBe(true);
  });

  it('Pattern3: exports.foo = function() {}', () => {
    const fns = libWith('exports.foo = function() {};');
    expect(fns.has('foo')).toBe(true);
  });

  it('Pattern4: var e = exports; e.bar = function() {}', () => {
    const fns = libWith('var e = exports; e.bar = function() {};');
    expect(fns.has('bar')).toBe(true);
  });

  it('Pattern5: module.exports = function named() {}', () => {
    const fns = libWith('module.exports = function parse() {};');
    expect(fns.has('parse')).toBe(true);
  });

  it('Pattern6: module.exports = function() {} → __default__', () => {
    const fns = libWith('module.exports = function() {};');
    expect(fns.has('__default__')).toBe(true);
  });

  it('Pattern7: module.exports = { foo: function() {}, bar: () => {} }', () => {
    const fns = libWith('module.exports = { foo: function() {}, bar: () => {} };');
    expect(fns.has('foo')).toBe(true);
    expect(fns.has('bar')).toBe(true);
  });

  it('Pattern7: 識別子リマップ { pub: internal }', () => {
    const fns = libWith('function internal() {} module.exports = { pub: internal };');
    expect(fns.has('pub')).toBe(true);
    expect(fns.has('internal')).toBe(true);
  });

  it('re-export: module.exports = require("./lib")', () => {
    const d = tmpDir();
    write(d, 'lib.js', 'function real() {} module.exports = { real };');
    const mainPath = write(d, 'index.js', 'module.exports = require("./lib");');
    const p = new Project({ addFilesFromTsConfig: false });
    const fns = collectLibraryFunctions(p.addSourceFileAtPath(mainPath));
    expect(fns.has('real')).toBe(true);
  });

  it('変数代入（var foo = 42）は関数でないので登録しない', () => {
    const fns = libWith('var notAFunc = 42;');
    expect(fns.has('notAFunc')).toBe(false);
  });

  it('複数パターン混在', () => {
    const fns = libWith(`
      function fn1() {}
      const fn2 = () => {};
      exports.fn3 = function() {};
    `);
    expect(fns.has('fn1')).toBe(true);
    expect(fns.has('fn2')).toBe(true);
    expect(fns.has('fn3')).toBe(true);
  });
});

// ---- extractImportedFunctions ----

describe('extractImportedFunctions', () => {
  function setup(libCode: string, clientCode: string, pkgName = 'mylib') {
    const d = tmpDir();
    const libPath = write(d, 'node_modules/mylib/index.js', libCode);
    const clientPath = write(d, 'client/index.js', clientCode);
    const p = new Project({ addFilesFromTsConfig: false });
    const lib = p.addSourceFileAtPath(libPath);
    const client = p.addSourceFileAtPath(clientPath);
    return extractImportedFunctions([client], lib, pkgName);
  }

  it('ESM named import', () => {
    const r = setup('', "import { parse, walk } from 'mylib';");
    expect(r).toContain('parse');
    expect(r).toContain('walk');
  });

  it('ESM default import（ライブラリがmodule.exports = function named(){}）', () => {
    const r = setup(
      'module.exports = function through() {};',
      "import through from 'mylib';",
    );
    expect(r).toContain('through');
  });

  it('ESM default import（module.exports = 無名）→ defaultImport名', () => {
    const r = setup(
      'module.exports = function() {};',
      "import lib from 'mylib';",
    );
    expect(r).toContain('lib');
  });

  it('CJS destructured: const { parse } = require("mylib")', () => {
    const r = setup('', "const { parse } = require('mylib');");
    expect(r).toContain('parse');
  });

  it('CJS プロパティアクセス: const lib = require("mylib"); lib.fn()', () => {
    const r = setup('', "const lib = require('mylib'); lib.fn();");
    expect(r).toContain('fn');
  });

  it('CJS 直接呼び出し: const fn = require("mylib"); fn()', () => {
    const r = setup(
      'module.exports = function realFn() {};',
      "const fn = require('mylib'); fn();",
    );
    expect(r).toContain('realFn');
  });

  it('CJS コンストラクタ: const Big = require("mylib"); new Big()', () => {
    const r = setup(
      'module.exports = function Big() {};',
      "const Big = require('mylib'); new Big();",
    );
    expect(r).toContain('Big');
  });

  it('チェーン: require("mylib").parse', () => {
    const r = setup('', "require('mylib').parse('src');");
    expect(r).toContain('parse');
  });

  it('動的 require (変数) → 検出されない', () => {
    const r = setup('', "const name = 'mylib'; const m = require(name);");
    expect(r).toHaveLength(0);
  });

  it('別パッケージの require → 検出されない', () => {
    const r = setup('', "const other = require('otherlib'); other.fn();");
    expect(r).toHaveLength(0);
  });

  it('サブパス import: require("mylib/sub") → 検出', () => {
    const d = tmpDir();
    const libPath = write(d, 'node_modules/mylib/index.js', '');
    const clientPath = write(d, 'client/index.js', "const x = require('mylib/extra'); x.foo();");
    const p = new Project({ addFilesFromTsConfig: false });
    const lib = p.addSourceFileAtPath(libPath);
    const client = p.addSourceFileAtPath(clientPath);
    const r = extractImportedFunctions([client], lib, 'mylib');
    expect(r).toContain('foo');
  });

  it('複数クライアントファイル → 全ての import を収集', () => {
    const d = tmpDir();
    const libPath = write(d, 'node_modules/mylib/index.js', '');
    const c1 = write(d, 'client/a.js', "const { fn1 } = require('mylib');");
    const c2 = write(d, 'client/b.js', "const { fn2 } = require('mylib');");
    const p = new Project({ addFilesFromTsConfig: false });
    const lib = p.addSourceFileAtPath(libPath);
    const r = extractImportedFunctions(
      [p.addSourceFileAtPath(c1), p.addSourceFileAtPath(c2)],
      lib, 'mylib',
    );
    expect(r).toContain('fn1');
    expect(r).toContain('fn2');
  });
});

// ---- trackDependencies ----

describe('trackDependencies', () => {
  function libFile(code: string) {
    const p = new Project({ useInMemoryFileSystem: true });
    return p.createSourceFile('/lib.js', code);
  }

  it('startFunctions が allFunctions にない → reachable なし', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', 'function internal() {}');
    const all = new Map([['internal', f.getFunctions()[0]]]);
    const r = trackDependencies(['nonexistent'], all, 10);
    expect(r.functions.size).toBe(0);
  });

  it('直接到達', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', 'function parse() {}');
    const all = new Map([['parse', f.getFunctions()[0]]]);
    const r = trackDependencies(['parse'], all, 10);
    expect(r.functions.has('parse')).toBe(true);
    expect(r.functions.get('parse')).toBe(0);
  });

  it('間接到達（BFS depth=1）', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', `
      function tokenize() {}
      function parse() { tokenize(); }
    `);
    const fns = f.getFunctions();
    const all = new Map<string, any>(fns.map(fn => [fn.getName()!, fn]));
    const r = trackDependencies(['parse'], all, 10);
    expect(r.functions.has('parse')).toBe(true);
    expect(r.functions.has('tokenize')).toBe(true);
    expect(r.functions.get('tokenize')).toBe(1);
  });

  it('maxDepth で打ち切り', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', `
      function a() { b(); }
      function b() { c(); }
      function c() {}
    `);
    const fns = f.getFunctions();
    const all = new Map<string, any>(fns.map(fn => [fn.getName()!, fn]));
    const r = trackDependencies(['a'], all, 1);
    // 'a'(depth=0) と 'b'(depth=1) は visited に追加される
    expect(r.functions.has('a')).toBe(true);
    expect(r.functions.has('b')).toBe(true);
    // depth >= maxDepth の 'b' は truncatedAtLimit に記録される（それ以上たどらない）
    expect(r.truncatedAtLimit).toContain('b');
    // 'b' の先にある 'c' は到達されない
    expect(r.functions.has('c')).toBe(false);
  });

  it('循環参照でも無限ループしない', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', `
      function a() { b(); }
      function b() { a(); }
    `);
    const fns = f.getFunctions();
    const all = new Map<string, any>(fns.map(fn => [fn.getName()!, fn]));
    const r = trackDependencies(['a'], all, 10);
    expect(r.functions.has('a')).toBe(true);
    expect(r.functions.has('b')).toBe(true);
  });

  it('動的呼び出し（elem access）→ dynamicCallSites に記録', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', `
      function parse() { handlers[type](); }
    `);
    const fns = f.getFunctions();
    const all = new Map<string, any>(fns.map(fn => [fn.getName()!, fn]));
    const r = trackDependencies(['parse'], all, 10);
    expect(r.dynamicCallSites.some(d => d.caller === 'parse')).toBe(true);
  });

  it('startFunctions が重複しても二重追跡しない', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', 'function parse() {}');
    const all = new Map([['parse', f.getFunctions()[0]]]);
    const r = trackDependencies(['parse', 'parse'], all, 10);
    expect(r.functions.size).toBe(1);
  });

  it('importedNames は startFunctions をそのまま返す', () => {
    const p = new Project({ useInMemoryFileSystem: true });
    const f = p.createSourceFile('/lib.js', 'function fn() {}');
    const all = new Map([['fn', f.getFunctions()[0]]]);
    const r = trackDependencies(['fn', 'missing'], all, 10);
    expect(r.importedNames).toEqual(['fn', 'missing']);
  });
});

// ---- analyze 統合テスト ----

describe('analyze (integration)', () => {
  it('基本フロー: client が library を import → reachable に関数が入る', () => {
    const d = tmpDir();
    write(d, 'lib/index.js', 'function parse() {} module.exports = { parse };');
    write(d, 'lib/package.json', JSON.stringify({ name: 'mylib', main: 'index.js' }));
    write(d, 'client/index.js', "const { parse } = require('mylib'); parse('src');");

    const r = analyze({
      clientPath: path.join(d, 'client'),
      libraryPath: path.join(d, 'lib', 'index.js'),
      libraryPackageName: 'mylib',
      maxDepth: 10,
    });

    expect(r.importedNames).toContain('parse');
    expect(r.functions.has('parse')).toBe(true);
  });

  it('import なし → reachable 空', () => {
    const d = tmpDir();
    write(d, 'lib/index.js', 'function parse() {} module.exports = { parse };');
    write(d, 'lib/package.json', JSON.stringify({ name: 'mylib', main: 'index.js' }));
    write(d, 'client/index.js', "const other = require('other'); other.fn();");

    const r = analyze({
      clientPath: path.join(d, 'client'),
      libraryPath: path.join(d, 'lib', 'index.js'),
      libraryPackageName: 'mylib',
      maxDepth: 10,
    });

    expect(r.importedNames).toHaveLength(0);
    expect(r.functions.size).toBe(0);
  });

  it('クライアントファイルなし → reachable 空', () => {
    const d = tmpDir();
    write(d, 'lib/index.js', 'function parse() {} module.exports = { parse };');
    write(d, 'lib/package.json', JSON.stringify({ name: 'mylib', main: 'index.js' }));
    fs.mkdirSync(path.join(d, 'client'), { recursive: true });

    const r = analyze({
      clientPath: path.join(d, 'client'),
      libraryPath: path.join(d, 'lib', 'index.js'),
      libraryPackageName: 'mylib',
      maxDepth: 10,
    });

    expect(r.functions.size).toBe(0);
  });
});
