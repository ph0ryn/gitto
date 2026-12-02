# 開発手順

## 開発環境

次のツールを用意する。Nix を使う場合は `nix develop` で揃う。

- Git CLI
- Go 1.25 以降
- Node.js（CI では 24）
- pnpm（バージョンは `web/package.json` の `packageManager` を参照）

## ビルドとテスト

リポジトリのルートから実行する。`web/embed.go` が `web/dist` を埋め込むため、Go のテストやビルドの前に Web UI をビルドする。

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir web check
pnpm --dir web test --run
pnpm --dir web build
go test -race ./...
```

フロントエンドの開発サーバーを単体で起動する場合は次を実行する。

```sh
pnpm --dir web dev
```

Nix 環境では flake のチェックも実行できる。

```sh
nix flake check
```

## ブラウザ E2E テスト

`e2e/` は Playwright Core を使い、システムにインストール済みの Chrome または Chromium で実バイナリを検証する。ブラウザのダウンロードは行わず、ローカルのループバック以外の通信は遮断される。合格基準は [検証基準](verification.md) を参照。

### セットアップ

```sh
pnpm --dir e2e install --frozen-lockfile
```

### オフラインのヘルパーテスト

ビルド済みバイナリやブラウザを使わずに、テスト用フィクスチャや CLI 契約のヘルパーを検証する。

```sh
pnpm --dir e2e test
```

### 実ブラウザでの実行

Web UI を埋め込んだバイナリをビルドし、`GITTO_BIN` に指定して実行する。

```sh
pnpm --dir web build
go build -o /tmp/gitto-e2e ./cmd/gitto
GITTO_BIN=/tmp/gitto-e2e pnpm --dir e2e test:e2e
```

標準パスで Chrome / Chromium が見つからない場合は `GITTO_CHROME` で実行ファイルを明示する。

```sh
GITTO_BIN=/tmp/gitto-e2e \
GITTO_CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
pnpm --dir e2e test:e2e
```

実行時は空きポート（`GITTO_TEST_PORT`）と一時データディレクトリ（`GITTO_DATA_DIR`）を分離して使うため、普段利用している `gitto` デーモンやデータには影響しない。失敗時はスクリーンショットと実行ディレクトリのパスが出力される。
