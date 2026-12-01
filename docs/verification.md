# Verification

## テスト方針

- テストはすべて unit test とし、自前のロジックと UI の振る舞いを対象にする。
- Rust のテストは各ソースファイル内の `#[cfg(test)]` に置く。
- TypeScript のテストは対象ファイルに隣接する `*.test.ts` / `*.test.tsx` に置く。
- Git fixture、`tests/` ディレクトリ、E2E テストは作らない。
- 外部ライブラリの処理は信用し、再検証しない。

## 自動検証の合格基準

`nix flake check`（定義: `nix/checks.nix`）に含まれる以下の項目がすべて成功することを合格とする。

- `backend-tests`: Rust の unit test（`cargo test`）が通る。
- `backend-clippy`: `cargo clippy --all-targets --all-features -- -D warnings` で警告がない。
- `backend-fmt`: `cargo fmt --all -- --check` でフォーマット差分がない。
- `frontend-tests`: `vp test`（`pnpm run test`）が通る。
- `frontend-format`: `vp fmt --check`（`pnpm run format:check`）でフォーマット差分がない。
- `frontend-check`: `vp check`（`pnpm run check`）で lint・型チェックに問題がない。
- `frontend-build`: `pnpm run build` が成功し、Nix のフロントエンドビルド成果物と一致する。
- `gitto`: 完成パッケージのビルドが成功する。

## 手動確認

自動テストの対象外である CLI・HTTP サーバー・ブラウザーの連携は手動で確認する。

- `gitto .` で共有デーモンが起動し、ブラウザーでリポジトリが開くこと。
- 複数リポジトリ・worktree の同時閲覧、`--list` / `--kill` / `--port` / `--no-open` が仕様通りに動作すること。
- デーモンが 1 つだけ起動し、`--kill` で停止すること。`--list` はデーモンを起動せず、未起動時にその旨を表示すること。
- 登録済みリポジトリの URL がデーモンの再起動後も維持されること。
- `TMPDIR=/tmp/a gitto . --no-open` のあと `TMPDIR=/tmp/b gitto --list` で同じデーモンと同じリポジトリ ID が見えること（呼び出し元の `TMPDIR` で名前空間が分かれないこと）。
- 応答しないデーモンに対して `gitto --kill` が推測 PID へのシグナルを送らず、有界時間で失敗を報告すること。
- HTTP では制御 API（`/_gitto/*`）が公開されておらず、Host / Origin と SSE の既存の制約が維持されていること。
- リポジトリへの変更が画面へ自動反映されること。
- 4 ペインのレイアウト、表示崩れ、エラー・空状態の表示が [DESIGN.md](../DESIGN.md) と [spec.md](spec.md) に沿っていること。
