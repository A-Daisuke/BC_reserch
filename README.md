# BC Research — ライブラリ更新影響解析ツール

npm ライブラリのバージョンアップがクライアントリポジトリに与える影響を、静的解析と動的解析の組み合わせで自動判定するツールです。

---

## 概要

入力 CSV に記載された「ライブラリ新バージョン × クライアントリポジトリ」のペアを1件ずつ処理します。

```
fetch → step1(静的解析) → step2(シグネチャ差分) → step3(本体差分) → step4(動的解析)
```

各ステップの結果は `data/{pairId}/` に JSON ファイルとして保存され、途中でも再開できます。

---

## 前提

### ローカル実行

| 必要なもの | 確認コマンド |
|---|---|
| Node.js 22+ | `node -v` |
| npm | `npm -v` |
| git | `git --version` |

```bash
npm install
```

### Docker 実行

```bash
docker compose build
```

---

## ディレクトリ構成

```
.
├── src/
│   ├── pipeline.ts      # メイン：全ステップを1ペアずつ順番に実行
│   ├── fetch.ts         # ライブラリ(npm pack)とクライアント(git clone)の取得
│   ├── analyzer.ts      # step1: クライアントがどのライブラリ関数を使うか解析(ts-morph)
│   ├── signature.ts     # step2: 関数シグネチャの変化を検出
│   ├── diff.ts          # step3: 関数本体(AST)の変化を検出
│   ├── dynamic.ts       # step4: テスト実行で実際の挙動変化を検出
│   ├── export.ts        # 全ステップ結果を1ペア1行の CSV に結合
│   └── utils/
│       └── pool.ts      # worker_threads ベースの並列実行プール
├── test/                # Vitest によるユニットテスト
├── Dockerfile
├── docker-compose.yml
├── data/                # 処理済みペアのデータ（gitignore）
├── result/              # 集計結果 JSON（gitignore）
├── test_result.csv      # メインの入力 CSV（gitignore）
└── test_result_failure_only.csv  # 失敗ペアのみの入力 CSV（gitignore）
```

### data/ の構造

```
data/
├── _npm_cache/              # npm registry レスポンスのキャッシュ（再利用）
├── _lib_cache/              # npm pack 結果のキャッシュ（再利用）
└── {pkg}__{version}__{owner}_{repo}/   # ペアID
    ├── meta.json            # フェッチ完了フラグ・バージョン情報
    ├── analysis.json        # step1 結果（到達可能関数一覧）
    ├── signature.json       # step2 結果（シグネチャ変化の tier 判定）
    ├── diff.json            # step3 結果（本体 AST 差分）
    ├── dynamic.json         # step4 結果（テスト実行比較）
    └── error.json           # fetch 失敗時のエラー記録
```

---

## 実行手順

### 1. パイプライン実行（全ステップ）

**ローカル:**
```bash
npx tsx src/pipeline.ts --concurrency 3
```

**Docker:**
```bash
docker compose up pipeline
```

`data/` にペアごとの結果 JSON が蓄積されます。処理済みペアはスキップされるので、途中で止めても再実行で続きから再開できます。

**主なオプション：**

| オプション | 説明 | デフォルト |
|---|---|---|
| `--concurrency N` | 並列処理数（npm rate limit 対策で 3 推奨） | CPU コア数 − 1 |
| `--limit N` | 先頭 N 件のみ処理（動作確認用） | 全件 |
| `--pkg pkg1,pkg2` | パッケージ名でフィルタ | 全パッケージ |
| `--runs N` | 動的解析の実行回数 | 3 |
| `--force` | 処理済みペアを含めて最初からやり直す | - |
| `--csv path` | 入力 CSV を指定 | `test_result.csv` |
| `--data-dir path` | データ保存先 | `data/` |
| `--result-dir path` | 集計結果保存先 | `result/` |

### 2. fetch 失敗分の再試行

ネットワークエラー（npm registry rate limit など）で失敗したペアは `error.json` に記録されます。エラー内容を確認して削除すると再試行できます。

```bash
# "fetch failed" のエラーのみ削除して再試行
grep -rl "fetch failed" data/*/error.json | xargs rm -f
npx tsx src/pipeline.ts --concurrency 3
```

エラーが 0 件になるまで繰り返します。

### 3. 集計ファイル生成

全ペアの処理が完了したら、`result/` に集計 JSON を生成します。

```bash
npx tsx src/analyzer.ts --data
npx tsx src/signature.ts
npx tsx src/diff.ts
npx tsx src/dynamic.ts
```

Docker の場合:
```bash
docker compose run --rm pipeline npx tsx src/analyzer.ts --data
docker compose run --rm pipeline npx tsx src/signature.ts
docker compose run --rm pipeline npx tsx src/diff.ts
docker compose run --rm pipeline npx tsx src/dynamic.ts
```

### 4. CSV エクスポート（任意）

全ステップの結果を1ペア1行の CSV に結合します。

```bash
npx tsx src/export.ts
```

---

## 各ステップの詳細

### step1: 静的解析（analyzer.ts）

ts-morph を使い、クライアントコードからライブラリの import を追跡して **到達可能な関数の集合** を求めます。到達可能関数が 0 件のペアは後続ステップをスキップします。

出力: `analysis.json`
```json
{ "reachableFunctions": [{ "name": "foo", "depth": 0 }], "status": "ok" }
```

### step2: シグネチャ解析（signature.ts）

step1 で検出した関数の **引数型・返値型の変化** を新旧バージョン間で比較します。

- `tier: 1` → シグネチャ変化あり（後続スキップ）
- `tier: 2` → 変化なし（step3 へ進む）

出力: `signature.json`

### step3: AST 差分（diff.ts）

関数本体の AST を SHA-256 でハッシュ化して **本体の変化** を検出します。

- `bodyChanged: true` → step4 へ進む
- `bodyChanged: false` → 後続スキップ

出力: `diff.json`

### step4: 動的解析（dynamic.ts）

クライアントのテストスイートを新旧ライブラリそれぞれで実行し、テスト結果と実行時間を比較します。

ライブラリ関数を実際に呼び出すテストのみを対象に絞り込んで実行します（discovery warmup）。

出力: `dynamic.json`

**breakageLayer の分類：**

| 値 | 意味 |
|---|---|
| `none` | 退行なし |
| `layer2` | 戻り値が変化（意味的な破壊的変更） |
| `layer3-time` | タイムアウト |
| `layer3-precision` | 浮動小数点精度の変化 |
| `layer3-memory` | OOM |
| `pre-existing` | 旧バージョンでも失敗していた |
| `fixed` | 新バージョンで修正された |
| `tool-error` | ツール起因エラー（計測対象外） |
| `runtime-error` | ランタイムエラー（TypeError 等） |
| `unknown` | 未分類 |

---

## テスト

```bash
npx vitest run
```

---

## 別データセットで実行する場合

```bash
npx tsx src/pipeline.ts \
  --csv test_result_failure_only.csv \
  --data-dir data_failure \
  --result-dir result_failure
```

各集計コマンドにも `--data-dir` / `--result-dir` を渡せます。

---

## 注意事項

- `data/` は数十万件処理すると数百 GB になる可能性があります（各ペア処理後に `lib_new/`・`lib_old/`・`client/` は自動削除されます）
- npm registry へのリクエストは `data/_npm_cache/` にキャッシュされます。同じパッケージへの重複リクエストを防ぎます
- npm pack の結果は `data/_lib_cache/` にキャッシュされます。同一バージョンが複数ペアにまたがってもダウンロードは1回で済みます
- `--concurrency` を上げすぎると npm registry のレートリミットに引っかかるため、3 を推奨します
- `--force` は fetch からやり直すため git clone が再実行されます（`_lib_cache/` があれば npm ダウンロードは省略されます）
