# アーキテクチャ

## プロセスと登録

Go の単一バイナリに React／TypeScript のビルド成果物を埋め込む。同じバイナリを、端末から呼ぶ CLI とユーザー単位で動くローカルサーバーの二つの形で起動する。

```text
gitto . ── 登録要求 ──▶ gitto serve ──▶ システム Git / 作業ファイル
  │                         │
  └─ URL を開いて終了         ├─ 登録台帳、fsnotify
                            └─ HTTP で閲覧データ、SSE で更新通知 → ブラウザ
```

CLI は Git に対象ルートを問い合わせ、サーバーがなければ端末の標準入出力から切り離して起動し、準備完了後に登録を依頼する。同時起動をユーザー単位で直列化し、サーバー側でも登録先の重複を判定する。固定ポートが別プロセスによって使用中なら、CLI に競合を返す。

登録キーには正規化した worktree ルートを使い、bare では Git ディレクトリを使う。サーバーがランダムな永続 ID を割り当て、ID・ルート・bare の区分をユーザーのアプリデータ領域の JSON 台帳に保存する。書き手をサーバーに限定し、一時ファイルから原子的に置換する。

登録は CLI 専用のローカル制御経路で受け付ける。ブラウザ向けの HTTP は許可した Host と同一オリジンに限定し、登録済み ID を起点にデータを返す。

CLI は起動と停止を同じファイルロックで直列化し、起動に失敗した子プロセスは、その終了を待ってからロックを解放する。デーモンは稼働中だけ別のファイルロックを保持する。認証済みの停止要求と Unix の SIGTERM は同じ終了処理に入り、新規受付を止め、閲覧要求をキャンセルして監視を解放する。停止を要求した CLI は稼働ロックの解放と待ち受けの終了を確認する。

## リポジトリ構成

Go モジュールはルートに一つ置く。CLI とサーバーは同じ実行ファイルの起動モードなので、エントリーポイントも `cmd/gitto` にまとめる。実装とテストは次の配置に従い、各ディレクトリは中身を追加するときに作成する。

```text
/
├── go.mod
├── cmd/gitto/           # main、CLI と serve の起動・依存の組み立て
├── internal/
│   ├── workspace/       # 登録台帳、監視、購読、更新世代
│   ├── gitread/         # システム Git と作業ファイルの読み取り
│   ├── browse/          # 閲覧対象・比較の解決と結果の組み立て
│   └── server/          # 制御経路、HTTP、SSE、静的ファイルの配信
├── web/
│   ├── package.json     # UI の依存とビルド
│   ├── src/
│   │   ├── app/         # 四ペインの構成、URL とタブ内の選択・更新
│   │   ├── api/         # HTTP の要求・応答と SSE の受信
│   │   └── panes/       # Files、Changes、Viewer、History の表示と操作
│   ├── dist/            # UI ビルドの出力（Git 管理外）
│   └── embed.go         # dist を埋め込む Go パッケージ
├── e2e/                 # 実バイナリとブラウザを通すシナリオ
└── docs/                # 仕様・設計・検証基準・開発手順
```

UI のビルド設定とロックファイルは `web/` に置く。ビルドは UI、Go の順に行う。`web/embed.go` は同じディレクトリにある `dist/` を `go:embed` で取り込み、配信ルートを `fs.FS` として公開する。`cmd/gitto` がこれを `server` に渡すため、HTTP 配信のテストには小さなテスト用ファイルシステムを渡せる。

Go の単体テストと実 Git・fsnotify を使う結合テストは、検証対象のパッケージに `*_test.go` として置く。UI の単体テストも対象モジュールに併置する。たとえば URL の選択復元は `web/src/app/`、同じ OID を選んだときの比較規則は `internal/browse/`、二つのタブで実際の更新を観測するシナリオは `e2e/` が担当する。判定条件は[検証基準](verification.md)に従う。

## モジュールと状態の所有者

| 境界 | 所有する処理 |
| --- | --- |
| `cmd/gitto` | 引数、対象の特定、サーバーの発見・起動、登録、ブラウザ起動 |
| `internal/workspace` | 登録台帳、worktree 固有の git dir と共有 git dir、監視・購読・更新世代 |
| `internal/gitread` | Git プロセスの寿命、機械可読出力の解析、blob・index・作業ファイルの読み取り |
| `internal/browse` | 閲覧対象の解決、比較する二つの版の選択、変更一覧・本文・差分・検索結果の組み立て |
| `internal/server` | CLI の制御経路、HTTP と SSE、入力検証、UI 配信 |
| `web` | ナビゲーション、ペイン描画、展開・スクロール・再接続表示 |

閲覧要求の依存方向は `server → browse → gitread` とする。サーバーで共有するのはリポジトリの観測結果である。各タブがリビジョン、履歴の起点、選択ファイルを URL に持ち、展開状態とスクロール位置はタブ内に保持する。

`browse` では、ユーザーの指定（HEAD・ブランチ・タグ・コミット・式）、解決結果（worktree と任意の HEAD、または固定コミット）、比較元と比較先を別々に表現する。比較規則の正本は [閲覧仕様](spec.md) とする。変更行には旧パス・新パス・比較の種類を持たせる。ツリーは同一パスの状態を集約する。本文のガターと差分の行番号には同じ比較から得た hunk の範囲を使う。

## 読み取り経路

各経路は `/api/w/{id}` 配下に置く。ブラウザの表示 URL は、たとえば `/w/7q4k?rev=HEAD&view=diff&path=src/main.ts&compare=staged` となる。

| 経路 | 処理 |
| --- | --- |
| `GET /view` | セレクタを一度解決し、閲覧対象、HEAD、変更一覧、更新世代を返す。一度の status の結果を Files と Changes で共有する |
| `GET /tree` | 指定ディレクトリの子を返す。作業表示では未追跡・削除済みの項目を統合する |
| `GET /history` | 起点を完全な OID に解決してページングする |
| `GET /file`、`GET /diff` | 指定した版の本文または比較結果を返す。コミット全体差分は一回の diff 出力をファイル単位に分けて配信する |
| `GET /search` | 作業表示または固定コミットに対して Git で検索し、パス・行番号・前後の文脈・一致範囲を返す |
| `GET /events` | SSE で worktree の更新世代を通知する |

後続の読み取りは概要と同じ OID または作業世代を指定する。バイナリ、本文サイズ超過、検索の打ち切りは結果に明示し、空ファイルや一致ゼロと区別する。

## Git とファイルの読み取り

`gitread` がシステムの Git CLI を引数配列で実行する。status は porcelain v2 を使い、パスを列挙する出力は NUL 区切りで解析する。検索には `git grep` を使い、作業表示では未追跡を含めて標準の ignore を適用し、コミット表示では解決済み OID を渡す。独自の検索インデックスは作らない。[git status](https://git-scm.com/docs/git-status)・[git grep](https://git-scm.com/docs/git-grep)

プロセスの寿命は読み取り処理に合わせる。複数 blob の一括取得には処理中だけ `git cat-file --batch` を使い、リクエストのキャンセルを Git 子プロセスまで伝える。[git cat-file](https://git-scm.com/docs/git-cat-file)

optional lock、partial clone の遅延 fetch、外部 diff、textconv を無効にする。不足オブジェクトは取得エラーとして扱う。作業ファイルの読み取りでは登録ルート外への移動と途中の symlink の追跡を防ぎ、選択された symlink はリンク値を返す。[Git の実行オプション](https://git-scm.com/docs/git)・[git diff](https://git-scm.com/docs/git-diff)

## 監視と応答の整合性

macOS・Linux・Windows の変更検知は fsnotify に統一する。監視対象は閲覧中の worktree、固有の HEAD・index の親ディレクトリ、共有 refs の格納先とする。共有 refs への変更は関係する worktree に通知する。重複する監視登録は購読間で共有し、最後の購読が終了したら解放する。[fsnotify](https://github.com/fsnotify/fsnotify)・[git worktree](https://git-scm.com/docs/git-worktree)

atomic save や index の置換を拾うため、親ディレクトリを監視する。対象ディレクトリを列挙して登録し、作成・移入されたディレクトリは配下も走査する。`.git/objects` と、追跡対象を含まない ignore 済みディレクトリは再帰走査から除外する。登録上限に達した場合は、該当する worktree に監視エラーを返す。[fsnotify FAQ](https://github.com/fsnotify/fsnotify#faq)

連続した通知をまとめて worktree の更新世代を進める。作業状態のメモリキャッシュには worktree ID・サーバー起動 ID・世代を使い、コミット由来の本文は blob OID で再利用する。再起動で世代番号が再利用されても、以前の結果を最新と取り違えない。本文・差分・検索結果をディスクにキャッシュしない。

作業状態の読み取り中に世代が変わった結果は失効として扱う。タブも選択変更前の遅い応答を破棄し、概要とツリーを先に反映したうえで同じ選択の Viewer 内容を差し替える。通知欠落時は監視範囲を再走査し、再接続やフォーカス復帰時には現状を再取得する。外部で編集中の全ファイルに同時点性は仮定せず、変更が落ち着いた後に表示が Git の状態に収束する設計とする。
