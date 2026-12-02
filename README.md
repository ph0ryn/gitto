# gitto

[![仕様書](https://img.shields.io/badge/docs-仕様書-blue)](docs/spec.md)

gitto は、作業中の変更と過去のコミットをブラウザで読める、ローカル専用の読み取り専用 Git ビューア。エディタで作業を続けながら、次のコミットに入る差分や、以前のコミットで同じファイルがどう書かれていたかを確認できる。

## Requirements

- Git CLI

## Install

ソースからインストールする。Go 1.25 以降、Node.js、pnpm を用意する。Nix を使う場合は `nix develop` で開発環境に入れる。

```sh
pnpm --dir web install --frozen-lockfile
pnpm --dir web build
go install ./cmd/gitto
```

## Usage

閲覧したいリポジトリのルートか、そのサブディレクトリで実行する。

```sh
gitto .
```

ブラウザで作業ツリーが開き、すぐに同じターミナルで作業を続けられる。別の worktree で同じコマンドを実行すると、それぞれの作業内容を別の URL で開ける。

同じ worktree を表示する最後のタブを閉じると、その worktree のファイル監視が解除される。共有デーモンの稼働確認には `gitto --status`、全体の停止には `gitto --stop` を使う。停止しても登録済みの URL は次回の起動で使える。

## Features

- **未コミットの差分を読む** — ファイルをステージしてからさらに編集したときは、**Changes** の **Staged** で次のコミットに入る変更を、**Unstaged** でその後の編集を確認できる。ファイルを保存すると表示も更新される。
- **過去のコードをたどる** — **History** でコミットを選ぶと、その変更全体と当時のファイルツリーを読める。ブランチやタグもチェックアウトせずに開ける。
- **一致した行を開く** — **Viewer** の虫眼鏡から作業ツリーや選択したコミットを全文検索できる。前後の行を読んで、行番号から本文の該当箇所へ移動できる。
- **読んでいた場所に戻る** — コミット、ファイル、表示中の差分は URL に反映される。ブックマークした箇所を再び開いたり、同じファイルの作業中の版と過去の版を別々のタブに並べたりできる。

## Documentation

- [architecture.md](docs/architecture.md)
- [verification.md](docs/verification.md)

## Development

Web UI をビルドした状態で、リポジトリのルートから実行する。

```sh
pnpm --dir web check
pnpm --dir web test --run
go test -race ./...
```

実ブラウザでの検証手順は [Browser E2E](e2e/README.md) を参照。

## License

[MIT](LICENSE)
