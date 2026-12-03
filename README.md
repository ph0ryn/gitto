<div align="center">

<img src="docs/logo.png" alt="gitto" width="480">

A read-only viewer for local Git repositories.

---

[![CI](https://img.shields.io/github/actions/workflow/status/ph0ryn/gitto/ci.yml?branch=main&label=CI)](https://github.com/ph0ryn/gitto/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ph0ryn/gitto)](https://github.com/ph0ryn/gitto/releases)
[![Go](https://img.shields.io/github/go-mod/go-version/ph0ryn/gitto)](go.mod)
[![TypeScript](https://img.shields.io/github/package-json/dependency-version/ph0ryn/gitto/dev/typescript?filename=web%2Fpackage.json&label=TypeScript)](web/package.json)
[![License](https://img.shields.io/github/license/ph0ryn/gitto)](LICENSE)

</div>

## Requirements

- Git CLI

## Install

### GitHub Releases

[Releases](https://github.com/ph0ryn/gitto/releases) から macOS・Linux・Windows 向けのアーカイブをダウンロードし、`gitto` バイナリを `PATH` の通った場所へ配置する。

### Nix

```sh
nix profile install github:ph0ryn/gitto
```

インストールせずにそのまま試す場合:

```sh
nix run github:ph0ryn/gitto -- .
```

### Build from source

Git CLI、Go 1.25 以降、Bun を用意する。Bun のバージョンは `web/package.json` を参照。Nix を使う場合は `nix develop` で揃う。

```sh
bun install --cwd web --linker=isolated --frozen-lockfile
bun run --cwd web --bun build
go install ./cmd/gitto
```

## Usage

閲覧したいリポジトリのルート、またはそのサブディレクトリで実行する。

```sh
gitto .
```

`gitto` と書いて `.` を省略することもできる。

その worktree の URL が標準出力に表示されてブラウザで開き、すぐに端末へ制御が戻る。複数のリポジトリや linked worktree を同時に別々の URL で開ける。

バックグラウンドで動く共有デーモンの状態確認と停止は次のコマンドで行う。

```sh
gitto --status
gitto --stop
```

## Features

- **未コミットの変更を確認する** — **Changes** の **Staged**・**Unstaged**・**Untracked**・**Conflicts** から、ステージ済み差分や作業中の差分を読める。ファイルを保存すると表示も更新される。
- **ファイルツリーと本文を読む** — **Files** で変更状態を確認しながら、**Viewer** で全文表示と差分表示を切り替えられる。
- **過去のコミット・ブランチ・タグをたどる** — **History** や左上のリビジョン選択から、チェックアウトせずに過去のコミットや他ブランチ・タグのツリーと差分を読める。
- **リポジトリ内を全文検索する** — **Viewer** の検索から作業ツリーや選択中コミットを全文検索し、一致した行へ直接移動できる。
- **URL で閲覧位置を保つ** — 表示中の worktree・リビジョン・ファイル・検索語・対象行が URL に反映されるため、リロードや複数タブでの比較ができる。

## Documentation

- [spec.md](docs/spec.md)
- [architecture.md](docs/architecture.md)
- [verification.md](docs/verification.md)
- [development.md](docs/development.md)

## Development

リポジトリのルートから Web UI の検証・ビルドと Go のテストを実行する。

```sh
bun run --cwd web --bun check
bun run --cwd web --bun test --run
bun run --cwd web --bun build
go test -race ./...
```

## License

[MIT](LICENSE)
