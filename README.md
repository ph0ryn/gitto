<h1 align="center">
  <img src="docs/logo.png" alt="gitto" width="480">
</h1>

<p align="center">
  ローカルの Git リポジトリをブラウザーで閲覧する読み取り専用の CLI。
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="gitto screenshot" width="800">
</p>

コミット履歴、ブランチ・タグ、ファイル、作業ツリーの差分（Staged / Unstaged / Untracked / Conflicts）、全文検索を一つの画面で確認できる。Git や作業ツリーへの書き込みは行わない。インストールせずに試す場合は [Interactive preview](https://ph0ryn.github.io/gitto/) を開く。

## Install

### Prebuilt binary

[GitHub Releases](https://github.com/ph0ryn/gitto/releases) から環境に対応する `gitto-<version>-<target>.tar.gz` をダウンロードする。

| OS / CPU | Target |
| --- | --- |
| macOS / Apple Silicon | `aarch64-apple-darwin` |
| Linux / x86_64 | `x86_64-unknown-linux-musl` |
| Linux / ARM64 | `aarch64-unknown-linux-musl` |

アーカイブを展開し、`gitto` を `PATH` の通ったディレクトリへ配置する。

```sh
tar -xzf 'gitto-<version>-<target>.tar.gz'
```

### Nix

インストールせずに一度だけ実行する場合:

```sh
nix run github:ph0ryn/gitto -- .
```

NixOS や nix-darwin に導入する場合は、`flake.nix` に input を追加する（対応 system: `x86_64-linux`、`aarch64-linux`、`aarch64-darwin`）。

```nix
inputs.gitto = {
  url = "github:ph0ryn/gitto";
  inputs.nixpkgs.follows = "nixpkgs";
};
```

設定モジュールで overlay とパッケージを有効にする。

```nix
{ inputs, pkgs, ... }:
{
  nixpkgs.overlays = [ inputs.gitto.overlays.default ];
  environment.systemPackages = [ pkgs.gitto ];
}
```

## Usage

対象の Git リポジトリ（またはそのサブディレクトリ）で `gitto .` を実行する。

```sh
gitto .
```

リポジトリの URL を標準出力へ表示し、既定のブラウザーで開いたあと、CLI 自体は終了する。

```text
gitto: http://127.0.0.1:47319/r/<ID>/
```

ブラウザーでは、ブランチ・タグの切り替え、コミット履歴の確認、構文ハイライト付きのファイル閲覧、作業ツリーの差分確認、リポジトリ内の全文検索を行える。リポジトリへの変更は自動で画面に反映される。

## How it works

- **共有デーモンと複数リポジトリ** — 初回実行時にユーザーごとの共有デーモンを `127.0.0.1:47319` で 1 つ起動し、複数リポジトリを `/r/<ID>/` で同時に扱う。同じ作業ツリーには同じ URL を再利用し、別の worktree には別の URL を割り当てる。登録一覧とリポジトリ ID はデーモンの再起動後も保持する。`--port` はデーモン起動時のリスナーポートを上書きし、起動済みデーモンと異なるポートを明示するとエラーになる。
- **セッションと自動終了** — ブラウザーが開いている間は `active`、すべてのタブを閉じて 30 秒経つと `inactive` になる。利用中のリポジトリがなくなってから 1 時間経つと共有デーモンは自動で終了する。画面の **Close repository**（`×`）で登録を削除し、他に利用中のリポジトリがなければ待機せずに終了する。
- **ローカル限定・読み取り専用** — loopback（`127.0.0.1`）のみで待ち受けるため、起動したマシン上のブラウザーから利用する。CLI の登録・一覧・停止は HTTP ではなく、ユーザーごとのランタイム名前空間（macOS はユーザー別一時ディレクトリ、Linux は `$XDG_RUNTIME_DIR`・`/run/user/<uid>`・`/tmp` の順で選ぶ `gitto-<uid>/`）に置く private な Unix socket で制御する。この場所は `TMPDIR` に依存しないため、異なる一時ディレクトリから `gitto` を実行しても同じデーモンに接続する。ファイルの編集や stage・commit・checkout などの書き込み操作は提供しない。
- **表示対象** — UTF-8 のテキストファイルを対象とする。バイナリ、サブモジュール、2 MiB を超えるファイルは本文を省略する。bare リポジトリではコミット履歴とコミット済みファイルのみ閲覧できる。

## Commands

| Command | Purpose |
| --- | --- |
| `gitto [path]` | 指定したリポジトリ（省略時は `.`）をブラウザーで開く |
| `gitto [path] --no-open` | ブラウザーを開かずに URL だけ表示する |
| `gitto [path] --port <port>` | デーモン起動時の loopback ポート（1–65535）を上書きして開く |
| `gitto --list` / `gitto --ls` | 起動中のデーモンが扱うリポジトリの URL・状態・パスを一覧表示する |
| `gitto --kill` | 実行中の共有デーモンを停止する |
| `gitto --licenses` | ライセンスとサードパーティの著作権表示を出力する |
| `gitto --help` | すべてのオプションと使い方を表示する |

`gitto ls` は一覧表示ではなく `ls` というディレクトリを開く。`--list` と `--kill` はデーモンを新たに起動しない。`--list` は起動中のデーモンがない場合にその旨を表示して終了し、`--kill` は起動中のデーモンがない場合にエラーを報告する。

## Troubleshooting

- **`Port <port> is already in use. Use --port <port> to choose another port.`** — ポートが他のプロセスに使用されている。`gitto . --port 47320` のように別のポートを指定する。
- **`A gitto daemon is already running on port <port>`** — 起動済みデーモンと異なるポートを明示した。`gitto --kill` で停止してから、`--port` を付けて再実行する。
- **`Incompatible gitto daemon`** — 異なるバージョンの共有デーモンが起動している。`gitto --kill` で停止してから再実行する。
- **`Timed out waiting for the gitto daemon`** — デーモンの起動または応答に失敗している。エラーメッセージに示されたログファイル（`server.log`）を確認する。
- **`The gitto daemon is running but did not acknowledge the shutdown request`** — 停止要求に応答しないデーモンは、推測した PID をシグナルで止めず、そのまま報告する。起動完了後に再実行するか、起動したターミナルや OS のプロセス管理から手動で停止する。
- **`No gitto daemon is running.`** — デーモンが起動していない。`gitto .` で起動する（`--kill` ではエラーになる）。
- **旧バージョンからの更新** — 変更前のポート別ストア（`$TMPDIR/gitto-<uid>/<port>/registry.json`）は自動移行しないため、リポジトリ ID は一度だけ変わる。旧バージョンのデーモンは自動停止しない。既定ポートを使っていた場合は、旧デーモンが終了してから `gitto .` を実行する。

## Documentation

- [spec.md](docs/spec.md)
- [architecture.md](docs/architecture.md)
- [verification.md](docs/verification.md)
- [development.md](docs/development.md)

## Development

リポジトリのルートで Nix の開発環境に入り、フロントエンドと Rust バイナリをビルドする。

```sh
nix develop
(cd frontend && pnpm install --frozen-lockfile && pnpm run build)
cargo build
```

フロントエンドの HMR を使う開発手順（Vite は `/r/<ID>/api` を既定ポート `47319` へプロキシする）:

1. 起動中の共有デーモンがあれば停止する。

   ```sh
   cargo run -- --kill
   ```

2. バックエンドをフォアグラウンドで起動する。

   ```sh
   cargo run -- --server
   ```

3. 別ターミナルでリポジトリを登録し、Vite 開発サーバーを起動する。

   ```sh
   cargo run -- . --no-open
   cd frontend && pnpm run dev
   ```

4. 表示された URL のポートを `47319` から `5173` に変えてブラウザーで開く（`http://127.0.0.1:5173/r/<ID>/`）。

全体の検証とパッケージビルド:

```sh
nix flake check
nix build
```

## License

[MIT License](LICENSE)
