# AGENTS.md

## 目的と設計思想

- gitto はローカルの Git リポジトリをブラウザーで閲覧する読み取り専用ツールである。Git や作業ツリーを書き換える機能は追加しない。
- CLI 名と基本コマンドは `gitto .` である。
- バックグラウンドの共有デーモン方式を維持する。ユーザーごとに共有デーモンは 1 つとし、複数リポジトリ・worktree を同時に扱い、CLI の登録・一覧・停止・バージョン確認は private な Unix socket で制御する。`gitto .` がターミナルを占有せず即終了してブラウザーのタブとして常駐できる体験を設計思想とし、単発フォアグラウンド専用サーバーへ廃止しない。
- Git の読み取りは `libgit2` 等の組み込みライブラリではなく `git` CLI に依存する。読み取り専用の原則を守るため、実行時は `.git/index` 等への暗黙的な書き込み・ロックを行わない設定（`GIT_OPTIONAL_LOCKS=0` 等）を徹底する。

## 参照基準

- 製品の目的・対象範囲・機能仕様・CLI／セッション契約は `docs/spec.md` を確認する。
- 配色・タイポグラフィ・4 ペインレイアウト・コンポーネントの視覚と操作は `DESIGN.md` を確認する。
- 構成・モジュール責務・技術的制約は `docs/architecture.md` を確認する。
- テスト方針・合格基準・手動確認の対象は `docs/verification.md` を確認する。
- 開発環境・ビルド・検証コマンド・HMR 手順は `docs/development.md` を確認する。
- 利用者向けの導入・コマンド案内は `README.md` を確認する。

## 責務境界と制約

- ルートは単一の Rust パッケージ（CLI・共有デーモン・HTTP サーバー・同梱フロントエンド配信）、`frontend/` は Vite+・React・TypeScript、`flake.nix` と `nix/` は開発環境・ビルド・検証をそれぞれ担う。
- フロントエンドのパッケージ管理とツールチェーンには pnpm と Vite+ の `vp` を使い、Prettier は使わない。
- `flake.lock`・`Cargo.lock`・`frontend/pnpm-lock.yaml` をコミットする。
- テストはすべて unit test（Rust は各ソース内の `#[cfg(test)]`、TypeScript は隣接する `*.test.ts` / `*.test.tsx`）とし、自前のロジックと UI の振る舞いを対象にする。Git fixture、`tests/`、E2E テストは作らず、ライブラリの処理は再検証しない。
