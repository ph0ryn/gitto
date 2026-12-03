# 開発手順

## 開発環境

`nix develop` で Git CLI、Go、Bun が揃う。CI とリリースで使う Bun のバージョンは `web/package.json` に記載している。

## ビルドとテスト

`nix develop` に入ってから、リポジトリのルートで実行する。`web/embed.go` が `web/dist` を埋め込むため、Go のテストやビルドの前に Web UI をビルドする。

```sh
bun install --cwd web --linker=isolated --frozen-lockfile
bun run --cwd web --bun check
bun run --cwd web --bun test --run
bun run --cwd web --bun build
go test -race ./...
```

フロントエンドの開発サーバーを単体で起動する場合は次を実行する。

```sh
bun run --cwd web --bun dev
```

Nix 環境では flake のチェックも実行できる。

```sh
nix flake check
```

## Web UI の依存関係の更新

`bun add` などで `web/bun.lock` を更新したら、Nix ビルドで使う `web/bun.nix` を再生成する。

```sh
nix run --inputs-from . bun2nix -- -l web/bun.lock -o web/bun.nix
```

## ブラウザ E2E テスト

`e2e/` は Playwright Core を使い、システムにインストール済みの Chrome または Chromium で実バイナリを検証する。ブラウザのダウンロードは行わず、ローカルのループバック以外の通信は遮断される。合格基準は [検証基準](verification.md) を参照。

### セットアップ

```sh
bun install --cwd e2e --frozen-lockfile
```

### オフラインのヘルパーテスト

ビルド済みバイナリやブラウザを使わずに、テスト用フィクスチャや CLI 契約のヘルパーを検証する。

```sh
bun run --cwd e2e test
```

### 実ブラウザでの実行

Web UI を埋め込んだバイナリをビルドし、`GITTO_BIN` に指定して実行する。

```sh
bun run --cwd web --bun build
go build -o /tmp/gitto-e2e ./cmd/gitto
GITTO_BIN=/tmp/gitto-e2e bun run --cwd e2e test:e2e
```

標準パスで Chrome / Chromium が見つからない場合は `GITTO_CHROME` で実行ファイルを明示する。

```sh
GITTO_BIN=/tmp/gitto-e2e \
GITTO_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
bun run --cwd e2e test:e2e
```

実行時は空きポート（`GITTO_TEST_PORT`）と一時データディレクトリ（`GITTO_DATA_DIR`）を分離して使うため、普段利用している `gitto` デーモンやデータには影響しない。失敗時はスクリーンショットと実行ディレクトリのパスが出力される。
