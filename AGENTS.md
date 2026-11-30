# AGENTS.md

## 目的と設計思想

- gittoはローカルのGitリポジトリをブラウザーで閲覧する読み取り専用ツールである。Gitや作業ツリーを書き換える機能は追加しない。
- CLI名と基本コマンドは`gitto .`である。
- バックグラウンドの共有デーモン方式を維持する。複数リポジトリ・worktreeを同時に扱い、`gitto .`がターミナルを占有せず即終了してブラウザーのタブとして常駐できる体験を設計思想とし、単発フォアグラウンド専用サーバーへ廃止しない。
- Gitの読み取りは`libgit2`等の組み込みライブラリではなく`git` CLIに依存する。読み取り専用の原則を守るため、実行時は`.git/index`等への暗黙的な書き込み・ロックを行わない設定（`GIT_OPTIONAL_LOCKS=0`等）を徹底する。

## 参照基準

- 製品の目的・対象範囲・機能要件・UI言語の正本は`PRODUCT.md`を確認する。
- 配色・タイポグラフィ・4ペインレイアウト・コンポーネントの視覚と操作の正本は`DESIGN.md`を確認する。
- 利用者向けのコマンド仕様・共有サーバーの振る舞い・開発手順の正本は`README.md`を確認する。

## 構成と責務境界

- ルートは単一のRustパッケージで、CLI・共有デーモン・HTTPサーバー（同梱フロントエンド配信を含む）をまとめる。
- `frontend/`はVite+・React・TypeScriptで構築する。パッケージ管理とフロントエンドツールはpnpmとVite+の`vp`を使い、Prettierは使わない。
- `flake.nix`と`nix/`で開発環境・frontendビルド・Rustビルド・検証を管理する。
- `flake.lock`・`Cargo.lock`・`frontend/pnpm-lock.yaml`をコミットする。

## テストと検証

- テストはすべてunit testとし、自前のロジックとUIの振る舞いを対象にする。
- Rustは各ソース内の`#[cfg(test)]`、TypeScriptは隣接する`*.test.ts`・`*.test.tsx`に置く。
- Git fixture、`tests/`、E2Eテストは作らない。ライブラリの処理は信用し、再検証しない。
- Rustの検証は`cargo test`・`cargo fmt --all -- --check`・`cargo clippy --all-targets -- -D warnings`を使う。
- frontendの検証は`vp test`・`vp check`と`package.json`のscriptsを使う。
- 全体の検証は`nix flake check`、完成CLIのビルドは`nix build`を使う。
- CLI・HTTP・ブラウザーの連携は手動で確認する。
