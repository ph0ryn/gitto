# Development

## 開発環境

Nix Flake で開発環境・ビルド・検証を管理する。リポジトリのルートで以下を実行して開発シェルに入る。

```sh
nix develop
```

- フロントエンドのパッケージ管理には pnpm、ツールチェーンには Vite+ の `vp` を使う。Prettier は使わない。
- `flake.lock`、`Cargo.lock`、`frontend/pnpm-lock.yaml` はコミットする。

## ビルドと検証コマンド

### Rust（リポジトリルートで実行）

```sh
cargo build
cargo test
cargo fmt --all -- --check
cargo clippy --all-targets -- -D warnings
```

### Frontend（`frontend/` で実行）

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run test
pnpm run check
pnpm run format:check
```

`package.json` の各スクリプトは `vp`（`vp test`, `vp check`, `vp fmt --check`, `vp build`）を呼び出す。

### 全体検証とパッケージビルド（リポジトリルートで実行）

```sh
nix flake check
nix build
```

## フロントエンド HMR を使った開発

1. バックエンドをフォアグラウンドで起動する（同じポートの共有サーバーが動いている場合は先に `cargo run -- --kill` で停止する）。

   ```sh
   cargo run -- --server
   ```

2. 別ターミナルでリポジトリを登録し、Vite 開発サーバーを起動する。

   ```sh
   cargo run -- . --no-open
   cd frontend && pnpm run dev
   ```

3. 表示された URL のポートを `47319` から `5173` に変えてブラウザーで開く（`http://127.0.0.1:5173/r/<ID>/`）。
