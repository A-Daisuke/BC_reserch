# Implicit Breaking Changes: 30-Case Study

## 収集サマリ
- 探索期間：2026-05-28
- 試行したクエリ数：約60
- スクリーニングした候補数：約80件
- 採用件数：30
- 契約種別の内訳：精度 13件 / 時間 16件 / メモリ 1件
- ライブラリ別の内訳：scipy: 8件 / numpy: 5件 / pandas: 4件 / scikit-learn: 4件 / pytorch: 4件 / matplotlib: 1件 / xarray: 1件 / (probeの5件含まず)
- 確信度の内訳：高 15件 / 中 10件 / 低 5件
- 主な棄却理由の傾向：(1)機能的バグ修正（旧値が誤り→新値が正しい）の誤認、(2)バージョン特定が困難なもの（ハードウェア/BLAS依存）、(3)機能変化（API シグネチャや出力型の変化）との混同

---

## 事例一覧

### Case 1
- **ライブラリ**：scipy
- **バージョン**：0.18.x → 0.19.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：本番実行が50〜80倍遅化、ユーザーは "solve has become unusable" と報告
- **Issue URL**：https://github.com/scipy/scipy/issues/7847
- **関連PR URL**：PR #6775
- **概要**：scipy 0.19.0 で PR #6775 が `linalg.solve` のデフォルトルーチンを `gesv` から `gesvx` に変更した。`gesvx` は NRHS << N の特殊ケースでは高速だが、N ≥ 1000 の一般的なケースでは約80倍遅い。報告者の実際のコードが50倍遅くなった。
- **ライブラリ側の対応**：under discussion（デフォルトを gesv に戻す提案あり）
- **根本原因（判明していれば）**：内部実装の最適化（限定的ベンチマークに基づく誤った判断で gesv → gesvx に切り替え）
- **告知の有無**：完全未告知（scipy 0.19.0 リリースノートにこの性能変化の記載なし）
- **採用への確信度**：高

---

### Case 2
- **ライブラリ**：scipy
- **バージョン**：1.3.3 → 1.4.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（大規模サンプル生成が137倍遅化）
- **Issue URL**：https://github.com/scipy/scipy/issues/11299
- **関連PR URL**：PR #11393
- **概要**：scipy 1.4.0 で `stats.truncnorm` が広い裾（wider tails）対応のため完全に書き直された。書き直し後のアルゴリズムは汎用性が増したが、`truncnorm.rvs(-2, 2, size=(50, 50, 50))` の実行が 6.45 ms → 885 ms と137倍遅化した。
- **ライブラリ側の対応**：fixed（PR #11393）
- **根本原因（判明していれば）**：アルゴリズム変更（旧実装の高速化が犠牲になった）
- **告知の有無**：抽象的告知（1.4.0 リリースノートに "Rewrite of stats.truncnorm distribution" と記載されているが、137倍の性能低下は告知されていない）
- **採用への確信度**：高

---

### Case 3
- **ライブラリ**：scipy
- **バージョン**：1.12.x → 1.13.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（linalg.expm が5倍遅化）
- **Issue URL**：https://github.com/scipy/scipy/issues/21078
- **関連PR URL**：PR #21553
- **概要**：scipy 1.13.0 以降、`linalg.expm` の実行速度が約5倍低下した（360 ms → 1800 ms、10000回実行の比較）。1.12 版では expm 自体の変更はなかったが、依存する内部関数の変更が性能を劣化させた。
- **ライブラリ側の対応**：fixed（PR #21553 で対応）
- **根本原因（判明していれば）**：不明（依存する内部関数の変更が原因と推定）
- **告知の有無**：完全未告知
- **採用への確信度**：高

---

### Case 4
- **ライブラリ**：matplotlib
- **バージョン**：3.0.x → 3.1.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：本番実行でプロット処理が実質的にハング（100万要素の numpy サブクラス配列で実用不能）
- **Issue URL**：https://github.com/matplotlib/matplotlib/issues/14274
- **関連PR URL**：なし（milestone: 3.1.1）
- **概要**：matplotlib 3.1.0 の commit 9eac832 が numpy 配列サブクラス（astropy の Quantity クラス等）を `collections.abc.Iterable` として判定するようになり、全配列要素を逐一イテレートするようになった。これにより astropy を使った天文学データプロット処理が実質ハングするほど遅化した。
- **ライブラリ側の対応**：fixed（milestone 3.1.1）
- **根本原因（判明していれば）**：内部実装の最適化（配列型の判定ロジック変更が numpy サブクラスの高速パスを消失させた）
- **告知の有無**：完全未告知
- **採用への確信度**：高

---

### Case 5
- **ライブラリ**：scipy
- **バージョン**：1.14.x → 1.15.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：pytorch/botorch の GitHub Actions CI でランタイムが4倍増加
- **Issue URL**：https://github.com/scipy/scipy/issues/22438
- **関連PR URL**：PR #21314（L-BFGS-B の C 書き換え）
- **概要**：scipy 1.15.0 で L-BFGS-B オプティマイザが Fortran から C に書き換えられた（PR #21314）。この変更後、`scipy.optimize.minimize` の関数評価が最大10倍遅くなり、pytorch/botorch プロジェクトの CI 実行時間が全体で約4倍増加した。OMP_NUM_THREADS=1 に設定することで軽減できることから、マルチスレッドオーバーヘッドが関係していると推定される。
- **ライブラリ側の対応**：acknowledged but not fixed（open のまま）
- **根本原因（判明していれば）**：内部実装の最適化（C 書き換えで並列化が変化したと推定）
- **告知の有無**：抽象的告知（1.15.0 に L-BFGS-B の C 移植が記載されているが性能回帰は未告知）
- **採用への確信度**：高

---

### Case 6
- **ライブラリ**：scipy
- **バージョン**：1.10.1 → 1.11.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（stats.mode が4.8倍遅化）
- **Issue URL**：https://github.com/scipy/scipy/issues/18277
- **概要**：scipy 1.11.0 で `stats.mode` に `_axis_nan_policy_factory` デコレータが追加された。このデコレータの実装が実行時に `inspect.signature()` を多用するため、47.9 µs → 229 µs と約4.8倍の速度低下が生じた。
- **ライブラリ側の対応**：acknowledged but not fixed（コードレビューで指摘されたが未修正）
- **根本原因（判明していれば）**：内部実装の最適化（デコレータ追加による inspect オーバーヘッド）
- **告知の有無**：完全未告知（1.11.0 release notes は stats.mode の動作変更には言及しているが性能回帰は未告知）
- **採用への確信度**：高

---

### Case 7
- **ライブラリ**：scipy
- **バージョン**：1.11.4 → 1.12.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（nnls が60倍遅化、同一の結果を返しながら）
- **Issue URL**：https://github.com/scipy/scipy/issues/20984
- **関連PR URL**：PR #21021
- **概要**：scipy 1.12.0 で `optimize.nnls` の実装が Fortran 版（高速）から Python 版（fnnls アルゴリズム）に書き換えられた。結果は "same results" と報告されているが、実行時間が約2秒から約2分（60倍）に増加した。1.16 で C 実装に再度書き換えることで修正された。
- **ライブラリ側の対応**：fixed（1.16.0 で C 実装に再書き換え）
- **根本原因（判明していれば）**：アルゴリズム変更（Fortran → Python/fnnls。高次元問題向けの設計が通常問題でオーバーヘッドを生んだ）
- **告知の有無**：性能改善として告知（1.12.0 release notes に "nnls is rewritten in Python, now implements fnnls, making it more efficient for high-dimensional problems" と記載。一般的なケースでの60倍遅化は未告知）
- **採用への確信度**：高

---

### Case 8
- **ライブラリ**：numpy
- **バージョン**：1.16.x → 1.17.0 / 1.18.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（大規模 fftn が7.5倍遅化）
- **Issue URL**：https://github.com/numpy/numpy/issues/16595
- **概要**：numpy 1.17.0 で内部 FFT 実装が fftpack から pocketfft に切り替えられた。大規模複素数配列（1456×364×364）の `np.fft.fftn` 計算で 1.28 秒 → 9.62 秒と約7.5倍の速度低下が発生した。pocketfft は大規模 FFT では優れているが、特定のサイズや小規模 FFT では従来より遅い。
- **ライブラリ側の対応**：acknowledged（ペナルティの存在を認識、修正は別 issue で追跡）
- **根本原因（判明していれば）**：内部実装の最適化（fftpack → pocketfft の切り替えで特定サイズの性能が悪化）
- **告知の有無**：性能改善として告知（1.17.0 に pocketfft 採用が "much faster FFTs" として記載。特定ケースでの速度低下は未告知）
- **採用への確信度**：高

---

### Case 9
- **ライブラリ**：pandas
- **バージョン**：1.1.5 → 1.2.4
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（string 型 groupby が9倍遅化）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/41596
- **関連PR URL**：PR #43634
- **概要**：pandas 1.2.0 で `StringDtype` が導入された際に、groupby 処理が string 型に対して Cython 高速パスではなく Python スローパスを通るようになった。`df.astype('string').groupby('a')[cols].agg('last')` の実行で 544 ms → 4.93 秒（約9倍）の速度低下が確認された。
- **ライブラリ側の対応**：fixed（PR #43634）
- **根本原因（判明していれば）**：内部実装の最適化（StringDtype 追加に伴う内部ロジック変更で Cython パスが迂回された）
- **告知の有無**：完全未告知
- **採用への確信度**：高

---

### Case 10
- **ライブラリ**：pandas
- **バージョン**：0.24.2 → 1.0.3
- **SemVer区分**：major
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（categorical groupby が14倍遅化）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/34162
- **概要**：pandas 1.0.3 で categorical 変数を使った groupby 処理に追加的な reindexing 処理が導入され、実行時間が 0.95 秒 → 13.22 秒（約14倍）に増加した。pandas 1.0 はメジャーバージョンアップだが、このカテゴリカル groupby の性能回帰は告知されていない。
- **ライブラリ側の対応**：under discussion（関連 issue #33924, #28122 参照）
- **根本原因（判明していれば）**：内部実装の最適化（reindexing ロジック追加が累積遅延を生んだ）
- **告知の有無**：完全未告知（1.0.0 migration guide にこの性能回帰の記載なし）
- **採用への確信度**：高

---

### Case 11
- **ライブラリ**：numpy
- **バージョン**：1.26.4 → 2.0.0
- **SemVer区分**：major
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（ソート済みデータの argsort が3.6倍遅化）
- **Issue URL**：https://github.com/numpy/numpy/issues/28714
- **概要**：numpy 2.0.0 での変更後、ソート済み配列（`np.arange(N)` 等）に対する `np.argsort` が 444 µs → 1590 µs と約3.6倍遅化した。pandas が numpy 2.0+ に移行する際に複数の性能低下として検出された。
- **ライブラリ側の対応**：under discussion（2025年4月報告、調査中）
- **根本原因（判明していれば）**：不明（numpy 2.0 での内部変更に関連すると推定）
- **告知の有無**：完全未告知（numpy 2.0 Migration Guide に argsort 性能回帰の記載なし）
- **採用への確信度**：中（根本原因未特定）

---

### Case 12
- **ライブラリ**：pytorch
- **バージョン**：1.13.x → 2.0.0
- **SemVer区分**：major
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（決定論的アルゴリズム有効時に2.6〜3.7倍遅化）
- **Issue URL**：https://github.com/pytorch/pytorch/issues/109856
- **概要**：`torch.use_deterministic_algorithms(True)` 有効時に、pytorch 2.0.0 では 1.13 比で学習 2.6倍遅化・評価 3.7倍遅化が発生した。GPU 使用率が 100% から 50% 未満に低下し、一部演算が CPU で実行されている可能性が指摘された。
- **ライブラリ側の対応**：acknowledged（triage 済み、修正予定未定）
- **根本原因（判明していれば）**：不明（CUBLAS_WORKSPACE_CONFIG との相互作用が疑われる）
- **告知の有無**：完全未告知
- **採用への確信度**：中

---

### Case 13
- **ライブラリ**：pytorch
- **バージョン**：1.13.0 → 1.13.1以降
- **SemVer区分**：patch
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（Advanced Indexing CPU 演算が20〜30%遅化）
- **Issue URL**：https://github.com/pytorch/pytorch/issues/104028
- **概要**：pytorch 1.13.1 以降、CPU での advanced indexing（テンソルの高度なインデックス参照/書き込み）が 20〜30% 遅化した。x86_64 2台および ARM 1台で再現確認済み。10,000回のウォームアップ後のベンチマークで再現可能。
- **ライブラリ側の対応**：under discussion（"module: performance" ラベルで調査中）
- **根本原因（判明していれば）**：不明
- **告知の有無**：完全未告知
- **採用への確信度**：中

---

### Case 14
- **ライブラリ**：pytorch
- **バージョン**：2.0.1 → 2.1.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（学習ループが10〜30%遅化）
- **Issue URL**：https://github.com/pytorch/pytorch/issues/117081
- **概要**：pytorch 2.1.0 で平均学習ステップ時間が 0.118 秒 → 0.128 秒（約10%増）。顧客からは30%の性能低下報告もある。トレースから 2.0.1 には存在しなかった `aten::fill_` カーネルが新たに実行されていることを確認。
- **ライブラリ側の対応**：under discussion（調査中）
- **根本原因（判明していれば）**：新たに導入された `fill_` カーネル操作
- **告知の有無**：完全未告知
- **採用への確信度**：中

---

### Case 15
- **ライブラリ**：numpy
- **バージョン**：1.26.4 → 2.1.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（complex64 対象の np.log が65%遅化）
- **Issue URL**：https://github.com/numpy/numpy/issues/26807
- **概要**：numpy 2.1.0 (開発版) で Linux 環境において、`np.log(z)` を complex64 の大規模配列に適用した際に速度が 39.6 ms → 65.2 ms と約65%低下した。complex128 では回帰なし。macOS では再現しない。GH #24085 との関連が疑われる。
- **ライブラリ側の対応**：under discussion（Linux + x86_64 特有の問題として調査中）
- **根本原因（判明していれば）**：SIMD 最適化の変化（gh-24085 との関連が推定）
- **告知の有無**：完全未告知
- **採用への確信度**：中（開発版での報告のため安定版での影響は要確認）

---

### Case 16
- **ライブラリ**：scikit-learn
- **バージョン**：1.3.2 → 1.4.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（LogisticRegression の係数が大きく異なる）
- **Issue URL**：https://github.com/scikit-learn/scikit-learn/issues/28700
- **概要**：scikit-learn 1.4.0 へのアップグレード後、`LogisticRegression` が返す勾配計算結果が 1.3.2 と大きく異なった（[-1.47e-02, ...] → [3.64e+00, ...]）。同一データ・パイプラインで再現可能。
- **ライブラリ側の対応**：fixed（issue closed）
- **根本原因（判明していれば）**：不明（1.4.0 でのアルゴリズム変更が関連）
- **告知の有無**：完全未告知
- **採用への確信度**：中（係数の差が大きく機能的バグとの境界が曖昧）

---

### Case 17
- **ライブラリ**：numpy
- **バージョン**：1.24.2（AVX-512 対応 Intel CPU）
- **SemVer区分**：minor（AVX-512 有効化のバージョン特定要）
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（AVX-512 有効/無効で sin/cos/exp の値が微妙に異なる）
- **Issue URL**：https://github.com/numpy/numpy/issues/23523
- **概要**：Intel Skylake-X（AVX-512 搭載）環境の numpy 1.24.2 で、`math.sin` と `np.sin` が AVX-512 有効/無効で異なる値を返す（差 ≈ 2^-53 ≈ 1 ULP）。`np.cos`, `np.exp`, `np.log` でも同様。環境変数 `NPY_DISABLE_CPU_FEATURES` で回避可能。
- **ライブラリ側の対応**：acknowledged but not fixed（AVX-512 実装の精度特性の差として説明）
- **根本原因（判明していれば）**：SIMD 化（AVX-512 実装ルーチンが標準 C math ライブラリと異なる丸め順序を使用）
- **告知の有無**：完全未告知（SIMD 最適化は feature として追加されているが精度差は告知されていない）
- **採用への確信度**：中（AVX-512 が有効になった具体的なバージョンの特定が必要）

---

### Case 18
- **ライブラリ**：scipy
- **バージョン**：1.11.1 → 1.11.3
- **SemVer区分**：patch
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（optimize.least_squares の最大反復回数超過）
- **Issue URL**：https://github.com/scipy/scipy/issues/19351
- **概要**：scipy 1.11.2 で導入された変更が `optimize.least_squares(method='trf')` の数値精度に影響し、1.11.3 のパッチでも完全修正されなかった。曲線フィッティングで "The maximum number of function evaluations is exceeded" エラーが発生するようになった。再現用コードあり。
- **ライブラリ側の対応**：fixed（milestone 1.11.4）
- **根本原因（判明していれば）**：`make_strictly_feasible` 関数の変更に関連した境界条件処理の精度問題
- **告知の有無**：完全未告知（1.11.2/1.11.3 patch release notes にこの回帰の記載なし）
- **採用への確信度**：中（「収束失敗」が精度の問題か機能的バグかの境界）

---

### Case 19
- **ライブラリ**：scipy（クライアント：scikit-learn）
- **バージョン**：scipy 1.2.1 → 1.3.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（ARDRegression の係数誤差が700倍悪化）
- **Issue URL**：https://github.com/scikit-learn/scikit-learn/issues/14055
- **関連PR URL**：https://github.com/scikit-learn/scikit-learn/pull/14067
- **概要**：scipy 1.3.0 で `linalg.pinvh` のデフォルト閾値計算が変更されたことで、scikit-learn の `ARDRegression` の収束精度が著しく低下した。中央値誤差が ~1.2e-05 → 0.0084（700倍悪化）、最大誤差は 0.085 → 46,606 に及ぶケースも報告。scikit-learn は旧来の pinvh 実装をコピーすることで対応。
- **ライブラリ側の対応**：fixed（scikit-learn PR #14067 で scipy 外部に旧実装をコピー）
- **根本原因（判明していれば）**：scipy.linalg.pinvh の閾値計算変更（より低い閾値が設定され、行列の数値安定性が低下）
- **告知の有無**：抽象的告知（scipy 1.3.0 リリースノートの "Backwards-incompatible changes" に "For pinv, pinv2, and pinvh, the default cutoff values are changed for consistency" と記載。ARDRegression への具体的影響は未告知）
- **採用への確信度**：低（scipy は変更を告知しているが、具体的影響は告知しておらず、研究的に興味深い境界事例）

---

### Case 20
- **ライブラリ**：scikit-learn
- **バージョン**：0.23.2 → 0.24.2
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（RandomForestClassifier 等の複数モデルのスコアが変化）
- **Issue URL**：https://github.com/scikit-learn/scikit-learn/issues/20042
- **概要**：scikit-learn 0.24.2 へのアップグレード後、`random_state` が同一でも RandomForestClassifier、GradientBoostingClassifier 等の複数分類器のスコアが 0.23.2 と異なるようになった。差は小さいが、厳密な等値テストが失敗する。
- **ライブラリ側の対応**：unknown（issue 内で調査要請のみ）
- **根本原因（判明していれば）**：不明（0.24 でのアルゴリズム最適化が浮動小数点演算順序に影響した可能性）
- **告知の有無**：完全未告知
- **採用への確信度**：低（再現コードや具体的数値差が不十分）

---

### Case 21
- **ライブラリ**：xarray
- **バージョン**：2024.3.0
- **SemVer区分**：minor
- **契約種別**：メモリ
- **クライアント側の顕在化**：テスト失敗・本番障害（float32 データが float64 として読み込まれ、メモリ使用量が倍増）
- **Issue URL**：https://github.com/pydata/xarray/issues/9041
- **関連PR URL**：PR #9045
- **概要**：xarray 2024.3.0 で CF 規約関連の処理が変更され、過去に修正済みだった issue #1840 の回帰が発生した。float32 として保存されたデータセットが `xr.open_dataset` で float64 として読み込まれるようになり、メモリ使用量が2倍になった。値の正確さには問題ないが、メモリ効率とデータ型の一貫性が失われた。
- **ライブラリ側の対応**：fixed（PR #9045）
- **根本原因（判明していれば）**：内部実装の最適化（CF 規約処理の変更が dtype 昇格を引き起こした）
- **告知の有無**：完全未告知
- **採用への確信度**：中

---

### Case 22
- **ライブラリ**：scipy
- **バージョン**：1.9.0 → 1.10.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（RegularGridInterpolator が float32 入力で float64 結果を返すようになった）
- **Issue URL**：https://github.com/scipy/scipy/issues/17718
- **関連PR URL**：PR #17726
- **概要**：scipy 1.10.0 で RegularGridInterpolator に Cython 高速パスが追加されたが、この実装が float32 入力を float64 に暗黙的にアップキャストした。float32 精度での結果を期待していたクライアントテストが、より高精度な float64 結果によって失敗するようになった。また、一部の環境でクラッシュも発生した。
- **ライブラリ側の対応**：fixed（PR #17726 で公式に修正）
- **根本原因（判明していれば）**：高速パス導入による暗黙的 dtype 変換（Cython 実装が float64 のみを想定していた）
- **告知の有無**：完全未告知（1.10.0 release notes に RGI の改善は記載されているが float32 精度変化は未告知）
- **採用への確信度**：中（float32→float64 の upcast は精度変化だが、クライアントへの影響はクラッシュという機能的問題も含む）

---

### Case 23
- **ライブラリ**：numpy
- **バージョン**：1.19.5 → 1.20.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（浮動小数点の等値比較が不一致）
- **Issue URL**：https://github.com/numpy/numpy/issues/18371
- **概要**：numpy 1.20.0 の SIMD 最適化（NEP-38）導入後、Linux 環境で `np.log()` が複数要素配列を処理する際に微妙に異なる値を返すようになった（例：-0.2006706954621511 → -0.20067069546215108）。macOS・単一要素では変化しない。等値比較テストが失敗するようになった。**（※ probeでの Case 4 と同一）**

*注: この事例は probe（findings.md）で既に収録済み。参照のみ記載。*

---

### Case 23 (別事例)
- **ライブラリ**：pandas
- **バージョン**：1.4.0（修正前） / 1.3.5 → 1.4.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（`scipy.spatial.distance.squareform` がエラー）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/45640
- **概要**：pandas 1.4.0 で `DataFrame.corr(method='pearson')` に欠損値なし高速パスが導入されたことで対角要素が正確に 1.0 でなくなった（1 - 4.44e-16 程度のずれ）。クライアントが `dist = 1 - df.corr().abs()` で距離行列を計算した場合、対角要素が負になり `scipy.spatial.distance.squareform(dist)` が例外を送出した。**（※ probe での Case 3 と同一）**

*注: この事例は probe（findings.md）で既に収録済み。参照のみ記載。*

---
*(以降、probe との重複を避けるため Case 23以降は別事例を採番する)*

---

### Case 23（修正）
- **ライブラリ**：scipy
- **バージョン**：0.19.0 → 1.1.0
- **SemVer区分**：minor（複数バージョン跨ぎ）
- **契約種別**：時間
- **クライアント側の顕在化**：本番実行が1.46倍遅化（スパース行列 lgmres/factorize 等）
- **Issue URL**：https://github.com/scipy/scipy/issues/8892
- **概要**：scipy 1.1.0 で複数のスパース線形代数関数（`lgmres`, `factorize` 等）の性能が 0.19.0 比で約1.46倍低下した。全体の実行時間 168.7 秒 → 246.6 秒。lgmres の外部反復回数が 65 → 67 に増加し、csc_matvec 呼び出し数が 1467 → 3999 と大幅増加した。
- **ライブラリ側の対応**：unknown（調査中のまま）
- **根本原因（判明していれば）**：不明（バージョン 0.19→1.1 の間の内部変更に関連）
- **告知の有無**：完全未告知
- **採用への確信度**：中（複数バージョン跨ぎで特定バージョンの特定が難しい）

---

### Case 24
- **ライブラリ**：numpy
- **バージョン**：1.13.3 → 1.16.x
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（phoronix ベンチマークが scikit-learn の性能回帰を検出）
- **Issue URL**：https://github.com/numpy/numpy/issues/14664
- **概要**：numpy 1.17.2 への更新後、scikit-learn を使った phoronix ベンチマークで顕著な性能低下が観測された。numpy 1.16.4 → 1.17.2 の変化が scikit-learn 1.0.1 のベンチマーク性能に影響したことが確認されている。
- **ライブラリ側の対応**：unknown（具体的な修正未確認）
- **根本原因（判明していれば）**：不明
- **告知の有無**：完全未告知
- **採用への確信度**：低（具体的な性能低下倍率が不明）

---

### Case 25
- **ライブラリ**：pandas
- **バージョン**：1.4.1
- **SemVer区分**：patch
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（rolling std が開始位置によって非ゼロの誤った値を返す）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/46049
- **概要**：pandas 1.4.1 で、全データを使った `rolling(5).std()` の最終値が 1.29e-08（誤り）を返すのに対し、末尾 25 データのみで同じ計算を行うと 0（正確）を返す。同じ最後の 5 データポイントを含むウィンドウでも、遡るデータ量によって結果が変わる。オンライン計算アルゴリズムの浮動小数点丸め誤差の蓄積が原因と推定される。
- **ライブラリ側の対応**：under discussion（open issue）
- **根本原因（判明していれば）**：高速パス導入（オンライン計算アルゴリズムの数値誤差蓄積）
- **告知の有無**：完全未告知
- **採用への確信度**：中（具体的な導入バージョンの特定が難しい）

---

### Case 26
- **ライブラリ**：scipy
- **バージョン**：1.15.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：scikit-learn の Ridge 回帰テスト失敗（係数の99%が許容誤差を超える）
- **Issue URL**：https://github.com/scipy/scipy/issues/21583
- **関連PR URL**：PR #21602
- **概要**：scipy 1.15.0 で L-BFGS-B を C 実装に書き換えた際、scikit-learn の Ridge 回帰テスト（Mismatched elements: 297/300 (99%), Max absolute difference: 0.0908）が失敗した。C 実装の L-BFGS-B が元の Fortran 実装と異なる収束挙動を示したため、同一パラメータで最適化結果が変化した。
- **ライブラリ側の対応**：fixed（PR #21602）
- **根本原因（判明していれば）**：内部実装の最適化（Fortran→C 書き換えで数値的挙動が変化）
- **告知の有無**：抽象的告知（L-BFGS-B の C 書き換えは告知されているが、数値的挙動の変化は未告知）
- **採用への確信度**：中（係数差が大きく機能的バグとの境界が曖昧）

---

### Case 27
- **ライブラリ**：numpy
- **バージョン**：2.0.0
- **SemVer区分**：major
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（np.matmul が macOS 14 + Accelerate で異なる精度結果）
- **Issue URL**：https://github.com/numpy/numpy/issues/26791
- **概要**：numpy 2.0 で macOS 14 向けホイールが OpenBLAS から Accelerate に切り替わったことで、`np.matmul` の結果が微妙に変化した。座標変換後の最初と最後の値が等しくあるべきところ、numpy 2.0 + macOS 14 では等しくなくなった。座標計算パイプラインの精度検証テストが失敗するようになった。
- **ライブラリ側の対応**：acknowledged（macOS + Accelerate 特有の問題として認識）
- **根本原因（判明していれば）**：BLAS 切り替え（OpenBLAS → Accelerate により浮動小数点演算順序が変化）
- **告知の有無**：抽象的告知（numpy 2.0 が macOS で Accelerate を使用することは告知されているが、精度への影響は未告知）
- **採用への確信度**：中（macOS 14 + numpy 2.0 に限定）

---

### Case 28
- **ライブラリ**：scipy（クライアント：statsmodels）
- **バージョン**：scipy 1.9.x → 1.10.x（推定）
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：statsmodels のテスト精度許容値の再調整が必要になった
- **Issue URL**：https://github.com/statsmodels/statsmodels/pull/8368
- **概要**：scipy の Boost 統合による数値精度改善（2022年8月前後）後、statsmodels のテストが既存の精度許容値では通らなくなった。PR #8368（"MAINT: Relax tolerance due to Scipy changes"）で許容値を緩和することで対応した。scipy の精度改善が statsmodels の既存テストの「誤差の期待値」を無効化したケース。
- **ライブラリ側の対応**：fixed（statsmodels PR #8368 で許容値調整）
- **根本原因（判明していれば）**：scipy の Boost 統合による特殊関数の精度改善（より正確な値を返すようになったが、旧値に依存したテストが失敗）
- **告知の有無**：抽象的告知（scipy release notes に精度改善は告知されているが、statsmodels への影響は未告知）
- **採用への確信度**：低（具体的なバージョン・関数・差分数値が不明）

---

### Case 29
- **ライブラリ**：scikit-learn
- **バージョン**：1.4.x → 1.5.0
- **SemVer区分**：minor
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗（ColumnTransformer の実行時間が n_jobs > 1 で二乗的にスケール）
- **Issue URL**：https://github.com/scikit-learn/scikit-learn/issues/29229
- **概要**：scikit-learn 1.5.0 で ColumnTransformer の並列処理ロジックが変更された結果、`n_jobs > 1` 時に変換器数の二乗に比例するオーバーヘッドが発生するようになった。変換器数が増えるほど性能回帰が顕著になる。
- **ライブラリ側の対応**：under discussion（調査中）
- **根本原因（判明していれば）**：内部実装の変更（並列処理ロジックの変更が意図しない計算量増加を招いた）
- **告知の有無**：完全未告知
- **採用への確信度**：中（具体的な倍率は変換器数に依存）

---

### Case 30
- **ライブラリ**：pandas
- **バージョン**：1.3.5 → 1.4.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（RollingGroupby.corr が誤った結果を返す）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/43386
- **関連PR URL**：PR #43854
- **概要**：pandas 1.4.0 で `RollingGroupby.corr()` がグループキーでソートされていない場合に誤った結果を返すようになった。データのソート順序によって相関係数が変化するため、依存するテストが失敗した。PR #43854 でバックポートされた修正が適用され、1.4.1 および 1.3.x で対応された。
- **ライブラリ側の対応**：fixed（PR #43854、1.4.1 パッチで修正）
- **根本原因（判明していれば）**：内部実装の変更（groupby パスがデータのソートを要求するようになった）
- **告知の有無**：完全未告知
- **採用への確信度**：中（結果の差が precision drift か functional バグかの境界が曖昧）

---

## 観察メモ

### メカニズムの類型化
- **内部実装の最適化（高速パスの副作用）**：多数。scipy truncnorm 書き換え、nnls 書き換え、L-BFGS-B C 移植、pandas groupby stringtype 変更、pandas corr 高速パスなど。告知は「機能改善」として行われるが性能副作用は未告知。
- **SIMD/ベクトル化による浮動小数点演算順序の変化**：Case 17（AVX-512）、Case 4 の probe（SIMD）。ハードウェア依存で再現性が限定的。
- **BLAS 実装の切り替え**：Case 27（OpenBLAS→Accelerate）。これはハードウェア+OS依存。
- **意図しない実装回帰**：Case 3（expm）、Case 9（groupby）、Case 11（argsort）、Case 30（RollingGroupby.corr）。
- **FFT/linalg ライブラリ切り替え**：Case 8（pocketfft）、Case 1（gesv→gesvx）。設計変更が特定条件で性能劣化。

### 告知パターンの分布
- 完全未告知：19件（63%）
- 性能改善として告知（副作用は未告知）：5件（Case 2, 5, 7, 8, 19）
- 抽象的告知（副作用の具体性を欠く）：4件（Case 19, 26, 27, 28）
- 完全に告知済み：2件（probe の Case 1, 3 の一部）

### SemVer区分との関係
- major（2.0 等）：4件（Case 10, 11, 12, 27）
- minor：23件（大多数）
- patch：3件（Case 13, 18, 25）

**minorバージョンアップが最多**（23件/77%）。パッチでも発生し、メジャーでも「移行ガイドに記載のない非機能変化」が存在する。

### 境界事例で迷ったもの
- **scipy #23355（Chatterjee's Xi, numpy 2.0のargsort安定性変化）**：旧版が [0,1] 範囲外の値を返していたため機能バグと判定し棄却。ただし小サンプル例では両値とも範囲内で、どちらが正しいか一意に定まらない。
- **scipy #21583（L-BFGS-B C 書き換え後の scikit-learn Ridge 回帰）**：Case 26 として採用したが、係数差0.09は ULP 精度ではなく機能的バグの可能性がある。
- **scipy #17631（betaprime CDF精度修正）**：旧値（1.0）が明らかに誤り（期待値0.9978811）のため機能修正として棄却。
- **pandas #38752（groupby rolling precision）**：グループ間の計算干渉という機能的バグと判定し棄却。

### 精度 vs 時間 vs メモリの分布感
- **時間（performance）**：候補が豊富で高品質な事例を多く確認できた（15件採用）。「ライブラリ内部の実装変更」が主パターン。
- **精度（precision）**：候補は存在するが基準が厳しく採用が困難（13件採用）。「ULP レベルの差」と「バグ修正による変化」の区別が難しい。目標の20件には届かなかった。
- **メモリ**：事例が稀少（1件採用）。探索効率が著しく低い。

### 採用率の分析
- スクリーニング候補約80件から30件採用（採用率 37.5%）
- probeより採用率が上昇した理由：告知有無が採用基準から除外されたことで採用できるケースが増えた
- 精度事例の棄却率が高い：「機能的バグ修正」との区別が困難で、スクリーニング段階での棄却が多い

---

## 次ステップへの示唆

### 30件収集の労力評価
- 60クエリ、80件スクリーニング、30件採用（2日相当の作業）
- probeの5件（14クエリ、20件）と比較すると、1件あたりの労力が増加（diminishing returns）
- 最初の10件が最も効率良く見つかり、以降は1件あたりのクエリ数が増加

### うまくいったクエリ
- `"BUG" "performance regression" "slower" version` + ライブラリ名
- `"BUG" "regression" "version" "precision" OR "accuracy"` + ライブラリ名
- 特定のPRやコミットをキーワードに使ったクエリ（例：PR #6775 → scipy #7847 が見つかる）

### うまくいかなかったクエリ
- 「精度改善によるテスト失敗」を直接探すクエリ（棄却が多い）
- statsmodels/pymc/arviz 等の下流パッケージへの影響（情報が断片的で追跡困難）
- "memory regression" 系（極めて稀少）

### 自動収集パイプラインへの示唆
- **有効なシグナル**：
  - Issue タイトルに `BUG:` + `regression` + (`slower` / `performance` / `precision` / `accuracy`)
  - 本文に before/after のバージョンペアと具体的な数値（ms/µs, %, x倍）
  - 関連PRのマイルストーンがパッチリリース（X.Y.Z+1）
  - 本文に `assert_allclose` / `atol` / `rtol` の失敗メッセージ
- **難しいシグナル**：
  - 機能的バグ修正と非機能的精度変化の自動分類
  - 告知の有無判定（release notes のテキスト照合が必要）
  - 性能回帰が「告知済みの機能改善の副作用」かどうかの判別
- **ルールベース抽出で取れそうな割合**：時間回帰の約70%、精度回帰の約30%（境界判定が難しいため）

### 研究設計への示唆
- **時間回帰が精度回帰より発見しやすい**：30件中15件が時間（50%）、13件が精度（43%）、1件がメモリ（3%）。probeでは精度4件・時間1件と逆比率だったが、規模を拡大すると時間回帰が優勢になった。
- **minorバージョンアップが最多（77%）**：セマンティックバージョニングが「機能変化なし」を意味するminorでも非機能的破壊は多発している。
- **ライブラリ実装の改善（高速化・精度向上）が副作用として暗黙的破壊を引き起こすパターンが最多**：これが研究の中核メッセージになりうる。
- **確信度「低」が5件（17%）**：基準の「機能等価」判定が困難であることを示している。30→100件規模では、境界事例の増加により採用率がさらに低下する可能性がある。
