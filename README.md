# setlog2discord

setlog の友達の新着（2秒クリップ・写真・音声・グループのテキストチャット）を、本人と Bot の 1 対 1 Discord DM に流す Bot。DM からグループチャットへ確認なしで即時送信（テキスト・画像・動画・返信）でき、友達の投稿に付けた標準絵文字リアクションも setlog に同期する。非公開リポジトリとして扱い、公開・再配布はしない。

> **本番移行に関する注意（設計書 §1）**：共通サーバーなしの個人インストール（User Install）のみで、通常の Bot DM 送信・再起動後の自発配信・過去投稿への返信やリアクションが成立するかの実機検証は**未確認**です。§1 の全必須項目の実機検証に合格し、別途移行承認を得るまで本番移行・旧 Bot のサーバー退出は保留してください。

## 起動手順（検証・移行承認後）

1. Discord Developer Portal で Bot アプリを設定する（サーバー権限・Webhook・`MessageContent` Intent は不要）
2. `.env.local`（または `.env`）に `DISCORD_TOKEN`・`SETLOG_TOKEN`・`SETLOG_USER_ID`・`SETLOG_X_API_KEY` を置く（`pnpm setlog-login start <email>` → `pnpm setlog-login verify <email> <code>` で setlog のトークンと鍵バックアップを取得）
3. 鍵バックアップ（`.secrets.keybackup.json`）とパスフレーズ（`.secrets.passphrase`）を置く
4. `bot.config.example.json` を `bot.config.json` にコピーし、`ownerUserId` と 1 件の `groups`（`name`・`conversationId`、必要なら `chatConversationId`）および `ignoredSenderIds` を書く
5. **Bot 停止中に** `pnpm register-commands` を実行し、グローバルの `/start`・`/reconnect`（`USER_INSTALL`・`BOT_DM` 限定）を差分登録する（旧サーバー登録や無関係なコマンドは変更しない）
6. 音声を Discord で再生できる mp3 にするため、ffmpeg を入れる（Mac は `brew install ffmpeg`）
7. `pnpm install` → `pnpm start`
8. 本人と Bot の 1 対 1 DM で `/start` を実行すると、通常の Bot 投稿による案内が届いたあとに送受信が有効化される

- 友達のテキストは左にアイコン、その横に「名前・グループ名・送信時刻」（日本時間）を表示する。動画・写真・音声はグループ名の横に setlog の時刻を Discord の現地時間で表示し、動画ではアイコンを一段大きくする
- 正常に送信できたときは Bot から通知しない。未送信・一部成功・結果不明のみ区別して知らせる
- `50007` / `50278` で DM 送信不可になった場合は直ちに休止（`paused`）し、再起動や `/reconnect` では解除しない。本人の `/start` で通常 DM の再検証が通るまで復帰しない
- 旧サーバー版からの移行時は、旧版停止直前の時刻を `BOT_MIGRATION_SINCE`、旧版の setlog アカウント ID を `BOT_MIGRATION_ACCOUNT_ID` に明示指定して引き継ぐ（帰属証明なしでは旧履歴を継承しない）

## コマンド

| コマンド | すること |
| --- | --- |
| `pnpm start` | Bot を起動する |
| `pnpm dev` | ファイルの変更を見て再起動しながら動かす |
| `pnpm test`・`pnpm typecheck` | テスト・型チェック |
| `pnpm setlog-login start <email>` → `pnpm setlog-login verify <email> <code>` | setlog にメール OTP でログインし、トークンと鍵バックアップを保存する |
| `pnpm register-commands` | Bot 停止中に `/start`・`/reconnect` をグローバル（`USER_INSTALL`・`BOT_DM` 限定）に安全に差分登録する |
| `pnpm list-members` | 設定したグループのメンバーの名前と setlog のユーザー ID を出す |
