import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { isFullyProcessed, cleanupLargeFiles } from '../src/pipeline';

let d: string;

beforeEach(() => { d = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-')); });
afterEach(() => { fs.rmSync(d, { recursive: true, force: true }); });

function write(file: string, content: unknown) {
  const full = path.join(d, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content));
}

// ================================================================
// isFullyProcessed
// ================================================================

describe('isFullyProcessed', () => {

  // ---- 何もない ----

  it('空ディレクトリ → false', () => {
    expect(isFullyProcessed(d)).toBe(false);
  });

  // ---- dynamic.json ----

  it('dynamic.json が存在 → true', () => {
    write('dynamic.json', { status: 'ok' });
    expect(isFullyProcessed(d)).toBe(true);
  });

  // ---- diff.json ----

  it('diff.json bodyChanged:false → true（本体変化なし確定）', () => {
    write('diff.json', { status: 'ok', bodyChanged: false });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('diff.json bodyChanged:true → false（動的解析が必要）', () => {
    write('diff.json', { status: 'ok', bodyChanged: true });
    expect(isFullyProcessed(d)).toBe(false);
  });

  it('diff.json status:error → true', () => {
    write('diff.json', { status: 'error', bodyChanged: false });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('diff.json が不正 JSON → false（パース失敗は未処理扱い）', () => {
    write('diff.json', 'NOT_JSON');
    expect(isFullyProcessed(d)).toBe(false);
  });

  // ---- signature.json ----

  it('signature.json tier:1 → true（シグネチャ変化確定）', () => {
    write('signature.json', { status: 'ok', tier: 1 });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('signature.json tier:2 → false（diff解析が必要）', () => {
    write('signature.json', { status: 'ok', tier: 2 });
    expect(isFullyProcessed(d)).toBe(false);
  });

  it('signature.json status:error → true', () => {
    write('signature.json', { status: 'error', tier: 2 });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('signature.json が不正 JSON → false', () => {
    write('signature.json', 'BAD');
    expect(isFullyProcessed(d)).toBe(false);
  });

  // ---- analysis.json ----

  it('analysis.json reachableFunctions が空 → true（到達可能関数なし）', () => {
    write('analysis.json', { status: 'ok', reachableFunctions: [] });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('analysis.json reachableFunctions あり → false（次ステップへ）', () => {
    write('analysis.json', { status: 'ok', reachableFunctions: [{ name: 'foo', depth: 0 }] });
    expect(isFullyProcessed(d)).toBe(false);
  });

  it('analysis.json status:error → true', () => {
    write('analysis.json', { status: 'error', reachableFunctions: [] });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('analysis.json が不正 JSON → false', () => {
    write('analysis.json', 'BAD');
    expect(isFullyProcessed(d)).toBe(false);
  });

  // ---- fetch 失敗 ----

  it('error.json あり meta.json なし → true（fetch失敗確定、再試行しない）', () => {
    write('error.json', { error: 'network error' });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('error.json あり meta.json あり → false（fetch済みなので他ステップで判定）', () => {
    write('error.json', { error: 'some error' });
    write('meta.json', { pkg: 'foo' });
    expect(isFullyProcessed(d)).toBe(false);
  });

  it('meta.json のみ（error.json なし）→ false（未処理）', () => {
    write('meta.json', { pkg: 'foo' });
    expect(isFullyProcessed(d)).toBe(false);
  });

  // ---- 優先順位 ----

  it('dynamic.json と diff.json(bodyChanged:true) が両方 → dynamic.json を優先して true', () => {
    write('dynamic.json', { status: 'ok' });
    write('diff.json', { status: 'ok', bodyChanged: true });
    expect(isFullyProcessed(d)).toBe(true);
  });

  it('diff.json(bodyChanged:false) と signature.json(tier:2) が両方 → diff.json を優先して true', () => {
    write('diff.json', { status: 'ok', bodyChanged: false });
    write('signature.json', { status: 'ok', tier: 2 });
    expect(isFullyProcessed(d)).toBe(true);
  });

});

// ================================================================
// cleanupLargeFiles
// ================================================================

describe('cleanupLargeFiles', () => {

  it('lib_new / lib_old / client を削除する', () => {
    for (const sub of ['lib_new', 'lib_old', 'client']) {
      fs.mkdirSync(path.join(d, sub));
      fs.writeFileSync(path.join(d, sub, 'index.js'), 'dummy');
    }
    cleanupLargeFiles(d);
    expect(fs.existsSync(path.join(d, 'lib_new'))).toBe(false);
    expect(fs.existsSync(path.join(d, 'lib_old'))).toBe(false);
    expect(fs.existsSync(path.join(d, 'client'))).toBe(false);
  });

  it('存在しないサブディレクトリはエラーにならない', () => {
    expect(() => cleanupLargeFiles(d)).not.toThrow();
  });

  it('一部のみ存在する場合も残りを削除する', () => {
    fs.mkdirSync(path.join(d, 'lib_new'));
    cleanupLargeFiles(d);
    expect(fs.existsSync(path.join(d, 'lib_new'))).toBe(false);
  });

  it('対象外のファイルは削除されない', () => {
    write('dynamic.json', { status: 'ok' });
    write('meta.json', { pkg: 'foo' });
    fs.mkdirSync(path.join(d, 'lib_new'));
    cleanupLargeFiles(d);
    expect(fs.existsSync(path.join(d, 'dynamic.json'))).toBe(true);
    expect(fs.existsSync(path.join(d, 'meta.json'))).toBe(true);
  });

  it('ネストしたディレクトリも再帰的に削除する', () => {
    fs.mkdirSync(path.join(d, 'lib_old', 'node_modules', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(d, 'lib_old', 'node_modules', 'pkg', 'index.js'), 'x');
    cleanupLargeFiles(d);
    expect(fs.existsSync(path.join(d, 'lib_old'))).toBe(false);
  });

});
