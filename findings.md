# Implicit Non-Functional Breaking Changes: Feasibility Probe

## 収集サマリ
- 探索期間：2026-05-28
- 試行したクエリ数：14
- スクリーニングした候補数：約20件
- 採用件数：5
- 主な棄却理由の傾向：ライブラリ側が "Backwards-incompatible changes" セクションで明示告知していたもの（scikit-learn #14055 / scipy 1.3.0 pinvh変更）、バージョン特定困難なもの、ハードウェア/BLAS環境依存で再現性のないもの

---

## 事例一覧

### Case 1
- **ライブラリ**：scipy
- **バージョン**：1.15.3 → 1.16.0
- **SemVer区分**：minor
- **契約種別**：精度 + 時間
- **クライアント側の顕在化**：iminuit パッケージの数値テスト失敗（Python 3.9以来通過していたテストが突然失敗）
- **Issue URL**：https://github.com/scipy/scipy/issues/23469
- **概要**：scipy 1.16.0 へのアップグレード後、`scipy.stats.multivariate_normal.cdf()` の実行速度が約 180 倍悪化した（1.63 ms → 286 ms/ループ）。同時に数値精度も低下し、iminuit の単体テストが失敗するようになった。macOS および Linux の双方で再現。PR #23815 が修正のために作成された。
- **ライブラリ側の対応**：fixed（PR #23815）
- **根本原因（判明していれば）**：不明（意図しない回帰として扱われた）
- **「暗黙的」判定の根拠**：scipy 1.16.0 のリリースノートにこの速度・精度変化は記載されていない。Issue自体が defect（バグ）として分類されており、"Backwards incompatible changes" セクションへの記載はない。
- **採用への確信度**：高

---

### Case 2
- **ライブラリ**：scipy
- **バージョン**：1.11.1 → 1.12.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（BFGS 最適化の収束失敗、success=False）
- **Issue URL**：https://github.com/scipy/scipy/issues/19024
- **概要**：scipy 1.12.0 へのアップグレード後、`scipy.optimize.minimize(method='BFGS')` の最適化精度が大幅に低下した。同一の目的関数に対して、1.11.1 では関数値 2.3e-15・success=True・関数評価 39 回だったものが、1.12.0 では 9.6e-06・success=False・291 回に悪化。根本原因は PR #18481 で `approx_derivative` 関数の dtype 処理が変更されたこと。
- **ライブラリ側の対応**：acknowledged but not fixed（バグ報告として受理、修正状況は不明）
- **根本原因（判明していれば）**：PR #18481 における `approx_derivative` の dtype 変更が浮動小数点演算の精度に影響し、勾配近似精度が低下して BFGS の収束性が悪化した
- **「暗黙的」判定の根拠**：scipy 1.12.0 のリリースノートには `approx_derivative` の dtype 変更が精度に影響することは記載されていない。Issue はバグとして扱われており、意図した変更ではない。
- **採用への確信度**：高

---

### Case 3
- **ライブラリ**：pandas
- **バージョン**：1.3.5 → 1.4.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（`scipy.spatial.distance.squareform()` がエラーで失敗）
- **Issue URL**：https://github.com/pandas-dev/pandas/issues/45640
- **概要**：pandas 1.4.0 へのアップグレード後、`DataFrame.corr()` の返す相関行列の対角要素が正確に 1.0 でなく `1 - 4.44e-16` 程度にずれるようになった。これにより、`dist = 1 - df.corr().abs()` として距離行列を計算すると対角要素が負になり、`scipy.spatial.distance.squareform(dist)` の検証ステップが例外を送出して失敗するようになった。pandas 1.4.1 のパッチリリースで修正された。
- **ライブラリ側の対応**：fixed（milestone 1.4.1 で修正）
- **根本原因（判明していれば）**：pandas 1.4.0 で `DataFrame.corr(method='pearson')` に導入された「欠損値なし高速パス（GH #40956）」が、浮動小数点演算の計算順序を変えたことで対角要素の厳密な 1.0 保証が失われた
- **「暗黙的」判定の根拠**：pandas 1.4.0 リリースノートには "Performance improvement in DataFrame.corr() for method=pearson on data without missing values" と記載されているが、この最適化によって数値精度特性が変化することは一切告知されていない。"Backwards incompatible API changes" セクションへの記載もない。
- **採用への確信度**：高

---

### Case 4
- **ライブラリ**：numpy
- **バージョン**：1.19.5 → 1.20.0
- **SemVer区分**：minor
- **契約種別**：精度
- **クライアント側の顕在化**：数値テスト失敗（浮動小数点の等値比較が不一致）
- **Issue URL**：https://github.com/numpy/numpy/issues/18371
- **概要**：numpy 1.20.0 へのアップグレード後、Linux 環境で `np.log()` が複数要素の配列を受け取ったときに微妙に異なる値を返すようになった。例えば `np.log(np.array([0.8181818181818182, 1]))` の第一要素が `-0.2006706954621511` から `-0.20067069546215108` に変化し（最後の1-2桁相当）、等値比較を行うテストが失敗するようになった。macOS と単一要素での計算では変化しない。
- **ライブラリ側の対応**：acknowledged but not fixed（SIMD ベクトル化パスの精度特性の差として説明、ユーザー側でテストを `pytest.approx()` に変更することで対応）
- **根本原因（判明していれば）**：numpy 1.20 で導入された SIMD 最適化（NEP-38）により、複数要素配列の `np.log` 計算が SIMD ベクトル化パス（SVML）を経由するようになった。スカラーパスと SIMD パスでは浮動小数点演算の丸め順序が異なるため、ULP レベルの差異が生じる。
- **「暗黙的」判定の根拠**：numpy 1.20.0 リリースノートには SIMD 最適化が「パフォーマンス向上」として紹介されているが、数学ufunc（`np.log` 等）の返す値が微妙に変わる可能性については一切記述されていない。"Backwards incompatible changes" への記載もない。
- **採用への確信度**：中（Linux 環境に限定。macOS では再現せず。ULP レベルの差異であり影響はごく限定的だが、厳密な等値比較を持つテストには確実に破壊的）

---

### Case 5
- **ライブラリ**：numpy
- **バージョン**：1.26.4 → 2.0.0
- **SemVer区分**：major
- **契約種別**：時間
- **クライアント側の顕在化**：ベンチマーク失敗・本番実行時間の増大
- **Issue URL**：https://github.com/numpy/numpy/issues/26843
- **概要**：numpy 2.0.0 へのアップグレード後、`numpy.polynomial` 系の多項式評価が約 53% 遅くなった（2次多項式: 2.67 ms → 4.09 ms）。ある報告者のプロジェクト全体では 25% の実行時間増加が計測された。numpy 2.0 はメジャーリリースだが、この性能後退は Migration Guide にも Release Notes にも記載されていない。
- **ライブラリ側の対応**：under discussion（バグ報告として受理、根本原因調査中）
- **根本原因（判明していれば）**：不明（numpy 2.0 における内部実装の変更が関連すると推定されるが、具体的な変更点は特定されていない）
- **「暗黙的」判定の根拠**：numpy 2.0 Migration Guide（https://numpy.org/doc/stable/numpy_2_0_migration_guide.html）は型プロモーション変更・API 変更などを網羅的に告知しているが、`numpy.polynomial` の評価速度が大幅に低下することは記載されていない。メジャーバージョンアップでも当該非機能変化は告知されていない。
- **採用への確信度**：中（根本原因未特定。ただし報告者が `1.26.4` と `2.0.0` 双方で再現確認済みであり、バージョン起因であることは確実）

---

## 観察メモ

### 有効だった語彙・パターン
- `"regression"` + `"precision"` / `"accuracy"` + ライブラリ名 が高ヒット
- `"BUG:"` プレフィックスの Issue タイトル（scipy のタグ付け慣習）に沿って検索すると精度回帰事例が多く見つかった
- `"after upgrading"` + `"differs"` / `"different"` より `"regression"` + `"numerical"` の方がノイズが少なかった
- iminuit のような科学計算クライアントライブラリが「被害者」として Issue を起票することが多い

### 棄却した境界事例
- **scikit-learn/scikit-learn #14055（ARD Regressor, scipy 1.2.1→1.3.0）**：scipy 1.3.0 の Release Notes が pinvh 閾値変更を明示的に "Backwards-incompatible changes" に列挙していたため条件4で棄却。告知文は抽象的（"default cutoff values are changed for consistency"）だったが、告知が存在した事実は覆せない。
- **scipy/scipy #21630（NNLS, scipy 1.11→1.12）**：Fortran 実装→Python 実装に伴う変更で結果が「298個の非ゼロ」→「0個」と大幅に変化。数値精度が引き金だが、最終的に完全に異なる解を返しており「機能的な誤り」との区別が困難。条件3（非機能的）の判定が難しく採用見送り。ただし scipy 1.12.0 Release Notes には `nnls` の実装変更が "Backwards incompatible changes" ではなく Enhancement として記載されており、条件4はクリアしていた。
- **scipy/scipy #7535 / #12805** 他：OpenBLAS コンパイルフラグや BLAS 実装差（MKL vs OpenBLAS）由来のもの → ライブラリバージョン更新が直接原因でないため棄却

### 種別分布の感触
- **精度系**が多い（Case 1〜4）。数値最適化・統計計算・線形代数が主なドメイン。
- **性能系**（Case 5）は見つけやすいが「テスト失敗」まで至る例が少なく、ベンチマーク増大にとどまる事例が多い。タイムアウトで失敗するCIの事例はあるが証拠として弱いものが多かった。
- **メモリ系**は今回の探索ではほぼヒットしなかった（numa #18141 "memory overhead" の報告はあったが確証不十分）。

### ドメイン分布
全5件が **数値計算 / 科学計算** ドメイン（numpy/scipy/pandas）に集中。機械学習（PyTorch, TensorFlow）での精度変化も探索したが、浮動小数点演算の非決定性が大きく「バージョン更新が原因」と確定しにくい事例が多かった。

---

## 次ステップへの示唆

### 探索労力の外挿
- 5件の採用に至るまで約20件をスクリーニングし、約14クエリを試行（採用率 25%）。
- 棄却の主因は条件4（ライブラリ側告知）と条件3（機能的 vs 非機能的の境界）の厳格な適用。
- 30〜50件への外挿では 100〜160 クエリ程度が必要と推定。GitHub の検索結果は英語でのキーワードの組み合わせに大きく依存するため、クエリ設計が律速になる。

### 有効だったクエリ
- `"regression" "precision" numpy/scipy site:github.com`
- `"BUG:" "after" "upgrading" precision site:github.com`
- ライブラリ側 Issue で `BUG:` タグが付いたもの（ライブラリ自身が内部回帰として扱っているもの）

### 有効でなかったクエリ
- `"after upgrading" "results differ"` → "differs" / "different" の語彙揺れが多く、フィルタリングに手間がかかった
- `"tolerance" "failing" "after upgrade"` → テスト寛容度の調整 PR が多くヒットし、根本原因がバージョン更新か環境差異か区別が難しかった

### 自動収集パイプラインへの示唆
- **有効なシグナル**：
  - Issue タイトルに `BUG:` + `regression` を含むもの
  - 本文に具体的なバージョン番号ペア（例：`1.15.3` と `1.16.0`）が両方登場するもの
  - 関連 PR のマイルストーンが "next patch" や "1.x.1" になっているもの（パッチ修正が必要な回帰）
  - 本文に `ms` / `µs` / `slower` / `atol` / `rtol` / `assert_allclose` などが登場するもの
- **難しいシグナル**：
  - "暗黙的"の判定（Release Notes を機械的に照合する必要がある）
  - 機能的 vs 非機能的の自動分類（"success=False" が出るかどうかだけでは判定できない）
