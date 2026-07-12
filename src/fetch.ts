import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import { isMainThread, parentPort, workerData } from 'worker_threads';
import { WorkerPool, DEFAULT_CONCURRENCY } from './utils/pool';

// ---- 型 ----

export interface CsvRow {
  L__nameWithOwner: string;
  L__npm_pkg: string;
  L__commit_version: string;
  S__nameWithOwner: string;
  S__npm_pkg: string;
  S__commit_id: string;
  L__version: string;
  L__hash: string;
  state: string;
}

export interface PairResult {
  pairId: string;
  status: 'done' | 'skipped' | 'error';
  oldVersion?: string;
  error?: string;
}

// ---- CSV パーサ(RFC 4180) ----

function parseCsvLine(line: string): string[] {
  const values: string[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === '"') {
      i++;
      let value = '';
      while (i < line.length) {
        if (line[i] === '"' && line[i + 1] === '"') {
          value += '"';
          i += 2;
        } else if (line[i] === '"') {
          i++;
          break;
        } else {
          value += line[i++];
        }
      }
      values.push(value);
      if (line[i] === ',') i++;
    } else {
      let j = i;
      while (j < line.length && line[j] !== ',') j++;
      values.push(line.slice(i, j));
      i = j + 1;
    }
  }
  return values;
}

export function parseCsv(content: string): CsvRow[] {
  const lines = content.split('\n').filter(l => l.trim());
  if (lines.length < 2) return [];
  const headers = parseCsvLine(lines[0]);
  return lines.slice(1).map(line => {
    const vals = parseCsvLine(line);
    const row: Record<string, string> = {};
    headers.forEach((h, i) => { row[h] = vals[i] ?? ''; });
    return row as unknown as CsvRow;
  });
}

// ---- ペアID ----

export function makePairId(row: CsvRow): string {
  const pkg = row.L__npm_pkg.replace(/[@/]/g, '_');
  const [owner, repo] = row.S__nameWithOwner.split('/');
  return `${pkg}__${row.L__version}__${owner}_${repo}`;
}

// ---- npm バージョン履歴から旧バージョンを特定（ディスクキャッシュ付き）----

async function fetchNpmTime(pkg: string, cacheDir: string): Promise<Record<string, string>> {
  const cacheFile = path.join(cacheDir, `${encodeURIComponent(pkg)}.json`);
  if (fs.existsSync(cacheFile)) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')); } catch {}
  }

  const url = `https://registry.npmjs.org/${encodeURIComponent(pkg)}`;
  const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
  if (!res.ok) throw new Error(`npm registry returned ${res.status} for ${pkg}`);

  const data = await res.json() as { time?: Record<string, string> };
  const time = data.time ?? {};

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(cacheFile, JSON.stringify(time));
  return time;
}

export async function findPreviousVersion(pkg: string, newVersion: string, cacheDir: string): Promise<string> {
  const time = await fetchNpmTime(pkg, cacheDir);

  if (!time[newVersion]) throw new Error(`${pkg}@${newVersion} not found in registry`);
  const newTime = new Date(time[newVersion]).getTime();

  const candidates = Object.entries(time)
    .filter(([ver, ts]) => {
      if (ver === 'created' || ver === 'modified') return false;
      if (ver.includes('-')) return false; // プレリリース除外
      return new Date(ts).getTime() < newTime;
    })
    .sort((a, b) => new Date(b[1]).getTime() - new Date(a[1]).getTime());

  if (candidates.length === 0) throw new Error(`No previous stable version found before ${pkg}@${newVersion}`);
  return candidates[0][0];
}

// ---- npm pack + 展開（共有キャッシュ付き）----
// data/_lib_cache/{pkg}/{version}/ に一度だけ展開し、各ペアへはコピーする。
// 同一バージョンが何十ペアあってもダウンロードは1回で済む。

function fetchNpmPackage(pkg: string, version: string, outDir: string, libCacheDir: string): void {
  if (fs.existsSync(path.join(outDir, 'package.json'))) {
    console.log(`    [skip] ${pkg}@${version} already extracted`);
    return;
  }

  const pkgCacheDir = path.join(libCacheDir, encodeURIComponent(pkg), version);

  if (!fs.existsSync(path.join(pkgCacheDir, 'package.json'))) {
    // キャッシュ未作成 → ダウンロードして一時ディレクトリに展開後、アトミックにリネーム
    const tmpExtract = `${pkgCacheDir}.tmp.${process.pid}`;
    fs.mkdirSync(tmpExtract, { recursive: true });
    const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-pack-'));
    try {
      const output = execSync(
        `npm pack "${pkg}@${version}" --pack-destination "${tmpPack}" --json`,
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120_000 },
      );
      const packed = JSON.parse(output) as Array<{ filename: string }>;
      const tarball = path.join(tmpPack, packed[0].filename);
      execSync(`tar -xzf "${tarball}" -C "${tmpExtract}" --strip-components=1`, { timeout: 30_000 });
    } finally {
      fs.rmSync(tmpPack, { recursive: true, force: true });
    }
    try {
      fs.renameSync(tmpExtract, pkgCacheDir);
    } catch {
      // 別ワーカーが先にキャッシュを作った場合は一時ディレクトリを捨てて既存を使う
      fs.rmSync(tmpExtract, { recursive: true, force: true });
    }
  }

  // キャッシュ → outDir へコピー
  fs.mkdirSync(outDir, { recursive: true });
  fs.cpSync(pkgCacheDir, outDir, { recursive: true });
}

// ---- git clone + checkout ----
// git clone --depth 1 は最新コミットしか取得しないため特定コミットの checkout に失敗する。
// init + fetch <commitId> で対象コミットのみを取得する方式を使う。

function fetchGitClient(nameWithOwner: string, commitId: string, outDir: string): void {
  const url = `https://github.com/${nameWithOwner}.git`;

  if (fs.existsSync(path.join(outDir, '.git'))) {
    console.log(`    [skip] ${nameWithOwner} already cloned`);
    // 既に正しいコミットなら何もしない
    try {
      const current = execSync(
        `git -C "${outDir}" rev-parse HEAD`,
        { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 10_000 },
      ).trim();
      if (current === commitId || current.startsWith(commitId.slice(0, 8))) return;
    } catch { /* HEAD がまだない場合はフォールスルー */ }
  } else {
    fs.mkdirSync(outDir, { recursive: true });
    execSync(`git -C "${outDir}" init`, { stdio: 'pipe', timeout: 10_000 });
    execSync(`git -C "${outDir}" remote add origin "${url}"`, { stdio: 'pipe', timeout: 10_000 });
  }

  // 指定コミットのみを fetch して checkout（full clone 不要・GitHub でサポート済み）
  execSync(`git -C "${outDir}" fetch --depth 1 origin "${commitId}"`, { stdio: 'pipe', timeout: 180_000 });
  execSync(`git -C "${outDir}" checkout FETCH_HEAD`, { stdio: 'pipe', timeout: 30_000 });
}

// ---- 1ペア処理 ----

export async function fetchPair(row: CsvRow, dataDir: string): Promise<PairResult> {
  const pairId = makePairId(row);
  const pairDir = path.join(dataDir, pairId);
  const metaPath = path.join(pairDir, 'meta.json');

  if (fs.existsSync(metaPath)) {
    console.log(`[skip] ${pairId}`);
    return { pairId, status: 'skipped' };
  }

  console.log(`\n[fetch] ${pairId}`);

  try {
    // 旧バージョン特定
    console.log(`  Finding previous version for ${row.L__npm_pkg}@${row.L__version} ...`);
    const npmCacheDir = path.join(dataDir, '_npm_cache');
    const oldVersion = await findPreviousVersion(row.L__npm_pkg, row.L__version, npmCacheDir);
    console.log(`  Previous version: ${oldVersion}`);

    // ライブラリ新バージョン
    const libCacheDir = path.join(dataDir, '_lib_cache');
    console.log(`  npm pack lib_new: ${row.L__npm_pkg}@${row.L__version}`);
    fetchNpmPackage(row.L__npm_pkg, row.L__version, path.join(pairDir, 'lib_new'), libCacheDir);

    // ライブラリ旧バージョン
    console.log(`  npm pack lib_old: ${row.L__npm_pkg}@${oldVersion}`);
    fetchNpmPackage(row.L__npm_pkg, oldVersion, path.join(pairDir, 'lib_old'), libCacheDir);

    // クライアント
    console.log(`  git clone client: ${row.S__nameWithOwner}@${row.S__commit_id.slice(0, 8)}`);
    fetchGitClient(row.S__nameWithOwner, row.S__commit_id, path.join(pairDir, 'client'));

    // メタ情報
    const meta = {
      pairId,
      csvRow: row,
      newVersion: row.L__version,
      oldVersion,
      fetchedAt: new Date().toISOString(),
    };
    fs.mkdirSync(pairDir, { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));

    console.log(`  [done] ${pairId} (old: ${oldVersion})`);
    return { pairId, status: 'done', oldVersion };

  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`  [error] ${pairId}: ${error}`);

    // error.json は保存するが meta.json は保存しない → 再実行で再試行
    fs.mkdirSync(pairDir, { recursive: true });
    fs.writeFileSync(
      path.join(pairDir, 'error.json'),
      JSON.stringify({ pairId, error, timestamp: new Date().toISOString() }, null, 2)
    );

    return { pairId, status: 'error', error };
  }
}

// ---- メイン ----

async function main(options: { limit?: number; concurrency?: number } = {}): Promise<void> {
  const projectRoot = path.resolve(__dirname, '..');
  const csvPath = path.join(projectRoot, 'test_result.csv');
  const dataDir = path.join(projectRoot, 'data');
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  fs.mkdirSync(dataDir, { recursive: true });

  const csvContent = fs.readFileSync(csvPath, 'utf8');
  let rows = parseCsv(csvContent);

  if (options.limit !== undefined) {
    rows = rows.slice(0, options.limit);
    console.log(`処理対象: ${rows.length}件 (limit=${options.limit} / 全${parseCsv(csvContent).length}件 / 並列数: ${concurrency})`);
  } else {
    console.log(`処理対象: ${rows.length}件 (並列数: ${concurrency})`);
  }

  const results: PairResult[] = [];
  const pool = new WorkerPool<{ row: CsvRow; dataDir: string }, PairResult>(__filename, concurrency);
  let done = 0;

  await Promise.all(rows.map(row =>
    pool.submit({ row, dataDir }).then(r => {
      results.push(r);
      done++;
      if (done % 100 === 0 || done === rows.length) {
        const d = results.filter(x => x.status === 'done').length;
        const s = results.filter(x => x.status === 'skipped').length;
        const e = results.filter(x => x.status === 'error').length;
        console.log(`進捗: ${done}/${rows.length} (完了: ${d} / スキップ: ${s} / エラー: ${e})`);
      }
    }).catch(err => {
      const r: PairResult = { pairId: makePairId(row), status: 'error', error: String(err) };
      results.push(r);
      done++;
    })
  ));

  await pool.close();

  // サマリ
  const doneCount    = results.filter(r => r.status === 'done').length;
  const skippedCount = results.filter(r => r.status === 'skipped').length;
  const errors       = results.filter(r => r.status === 'error');

  console.log('\n=== サマリ ===');
  console.log(`完了       : ${doneCount}件`);
  console.log(`スキップ   : ${skippedCount}件`);
  console.log(`エラー     : ${errors.length}件`);
  if (errors.length > 0) {
    console.log('\nエラー詳細:');
    for (const e of errors) console.log(`  ${e.pairId}: ${e.error}`);
  }
}

// ---- ワーカーモード ----
if (!isMainThread && workerData?._workerFile === __filename) {
  parentPort!.on('message', async (task: { row: CsvRow; dataDir: string } | null) => {
    if (task === null) { process.exit(0); }
    try {
      const result = await fetchPair(task.row, task.dataDir);
      parentPort!.postMessage(result);
    } catch (err) {
      const result: PairResult = {
        pairId: makePairId(task.row),
        status: 'error',
        error: err instanceof Error ? err.message : String(err),
      };
      parentPort!.postMessage(result);
    }
  });
}

// CLI: npx tsx src/fetch.ts [--limit N] [--concurrency N]
if (require.main === module) {
  const args = process.argv.slice(2);
  const get = (f: string) => { const i = args.indexOf(f); return i !== -1 ? args[i + 1] : undefined; };
  const limit       = get('--limit')       ? parseInt(get('--limit')!)       : undefined;
  const concurrency = get('--concurrency') ? parseInt(get('--concurrency')!) : undefined;
  main({ limit, concurrency }).catch(err => { console.error(err); process.exit(1); });
}
