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

HMR では Vite 開発サーバーが `/r/<ID>/api` を `http://127.0.0.1:47319` へプロキシするため、デーモンは既定ポート `47319` で動かす。

1. 起動中の共有デーモンがあれば停止する（ユーザーごとにデーモンは 1 つ）。

   ```sh
   cargo run -- --kill
   ```

2. バックエンドをフォアグラウンドで起動する（`--server` は内部オプションで、制御用の private Unix socket も同じプロセスが開く）。

   ```sh
   cargo run -- --server
   ```

3. 別ターミナルでリポジトリを登録し、Vite 開発サーバーを起動する。登録は起動中のデーモンへ private socket 経由で行われる。

   ```sh
   cargo run -- . --no-open
   cd frontend && pnpm run dev
   ```

4. 表示された URL のポートを `47319` から `5173` に変えてブラウザーで開く（`http://127.0.0.1:5173/r/<ID>/`）。

- デーモンの登録一覧・ログ・Unix socket は、OS がユーザーごとに用意するランタイム名前空間（`gitto-<uid>/`）に置かれる。ルートは macOS では confstr(3) のユーザー別一時ディレクトリ、Linux では `$XDG_RUNTIME_DIR`・`/run/user/<uid>`・`/tmp` の順で選ばれ、`TMPDIR` には依存しない。`--kill` はこの private socket を介して単一のデーモンを停止する。
