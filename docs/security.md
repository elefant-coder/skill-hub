# セキュリティ設計

## 前提として正直に

MCP経由で配信される内容（スキル本文・添付ファイル）は、利用者のClaude Codeの会話に**平文のテキストとして**渡ります。これは「暗号化されて読めない」仕組みではありません。守っているのは以下の3点です。

1. **配布経路の一元化**: ファイルをコピーして渡すのではなく、毎回サーバーを通す
2. **更新の即時性**: 中央で更新すれば、次回呼び出しから全員が最新版を使う
3. **失効の即時性**: トークンを失効させれば、その瞬間から使えなくなる

完全に秘匿したいロジック（例: 顧客固有の価格計算式そのものを見せたくない）は、この仕組みの対象外です。そうした用途はサーバー側で計算だけ行い結果だけ返す「サーバー実行型ツール」（v2で検討）が必要です。

## 認証

- トークン形式: `shk_` + 40hex（20バイトを `crypto.getRandomValues` で生成）
- 保存形式: SHA-256ハッシュのみ。**平文はDBに一切保存しません**（発行・招待claim時に1回だけ画面に表示し、以降は誰にも見えません）
- 照合: リクエストの `Authorization: Bearer <token>` をSHA-256でハッシュ化し、DBに保存されたハッシュと定数時間比較で照合します
- 失効判定: `revoked_at` が入っていれば即401。`expires_at` を過ぎていても401
- 有効期限の既定: memberは発行から90日（30/90/365/無期限を選択可）。無期限は基本adminのみを想定
- `last_used_at` は1時間単位でスロットル更新（毎リクエストではDB書き込みしない）。この更新に失敗しても本処理は継続します

## 権限（サーバー側で全て強制。UIの出し分けは補助）

権限マトリクスは [README.md](../README.md#権限マトリクスサーバー側で全て強制uiの出し分けは補助でしかありません) を参照してください。すべての判定はWorker側の各エンドポイントで行っており、UI側の表示/非表示は利便性のための補助にすぎません。UIを改造してもサーバー側の権限判定は回避できません。

- グループ可視判定は **OR判定**（`skill.groups` と `token.groups` の積が空でない、またはどちらかが `"*"`）
- editorの管理権限（作成・更新・削除・ロールバック・下書き閲覧）は **部分集合判定**（`skill.groups` ⊆ `token.groups` である必要がある）。editorは自分の権限外groupsへスキルを移動したり、権限外groupsで新規作成したりできません（403）
- 最後の有効なadminを失効させる操作は400で拒否されます。復旧経路はCloudflareアカウント保有者による `scripts/setup.mjs` の再実行（bootstrap）です

## 招待の一回性

- 招待リンクは `GET` では絶対にclaimしません。人間が「トークンを発行する」ボタンを押して初めて `POST /api/invites/:code/claim` が呼ばれます（メールスキャナやリンクプレビューの自動アクセス対策）
- claimは1つのSQL文（`UPDATE ... WHERE claimed_at IS NULL AND expires_at > ?`）で原子的に保証しています。後続のトークン発行・監査ログ記録も、このUPDATEが実際に行を更新した場合にのみ実行される条件付きSQLで、同一バッチ内で原子的に実行されます。2回目の呼び出しや期限切れは410を返します
- editor/adminロールは招待リンクでは発行できません。管理画面でadminが直接発行し、本人確認の上で手渡す運用です

## HTTP応答

- 全応答（静的アセット含む）に以下のヘッダを付与しています:
  - `Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'`
  - `X-Content-Type-Options: nosniff`
  - `Referrer-Policy: no-referrer`
  - `X-Frame-Options: DENY`
- 管理画面はインラインスクリプト・インラインstyle属性を一切使いません（`innerHTML` も未使用。DOM構築は `createElement`/`textContent` のみ）
- `/mcp` と `/api/*` は、`Origin` ヘッダが存在し自ホストと不一致なら403で拒否します（DNS rebinding対策）
- 認証失敗は401 + `WWW-Authenticate: Bearer realm="skill-hub"`、権限不足は403、他グループのスキルへのアクセスは（読み取り経路では）存在自体を秘匿するため404を返します
- トークンの平文・ハッシュはログ（console）に出力しません

## レート制限

Worker内のisolateごとin-memory固定窓で実装しています（ベストエフォート）。

- 認証失敗: IPあたり10回/分 → 超過で429
- 招待claim試行: IPあたり10回/分 → 超過で429
- 認証成功後のAPI/MCP呼び出し: トークンあたり120回/分 → 超過で429

**この実装はisolateの生死に依存する簡易防御です。** Cloudflareのisolateが再生成されればカウンタはリセットされます。恒久的な多層防御としては、Cloudflareダッシュボードで **WAF Rate Limiting Rules** を追加設定してください（無料枠でも1ルールまで設定できます）。設定例:

- ルール: `(http.request.uri.path eq "/mcp") or (http.request.uri.path starts_with "/api/")`
- しきい値: 例）1分あたり300リクエスト/IP を超えたらチャレンジ or ブロック

## 監査ログ

`audit_log` テーブルに、成功系（`tools/call`, `skill.create/update/delete/rollback/publish`, `token.issue/revoke`, `invite.create/claim/delete`）と拒否系（`auth.fail`, `authz.deny`）の両方を記録します。監査ログのINSERT失敗は本処理を止めません（可用性を優先し、監査は最善努力とする設計判断です）。監査ログはadminのみが `GET /api/audit` で閲覧できます（`id` 降順カーソルでページング、1回の取得上限は500件）。

## 既知の制約（v1スコープ外）

- OAuth/SSO・IdP連携はしていません。トークン方式の限界として、トークンの管理は運用者の責任になります
- Cloudflare Accessを前段に置く場合、Claude CodeのCLIからのMCP接続がブラウザ認証チャレンジで止まる可能性があります。併用する場合は事前に検証してください
- スキルの二者承認ワークフローはありません。editorは信頼前提です。事後対処として監査ログ・バージョン履歴・ロールバックを用意しています
- バイナリ添付ファイルは非対応です（テキストのみ）

## インシデント対応の基本

- トークン漏えいが疑われる場合: 管理画面のトークン一覧から即座に失効させてください（`POST /api/tokens/:id/revoke`）。失効は即時反映されます
- 大量の不審なアクセスがある場合: 監査ログで `auth.fail` / `authz.deny` の急増を確認し、該当IPをCloudflare側でブロックすることを検討してください
- 秘密情報を誤ってコミットした場合: 直ちにトークンを失効・再発行し、gitの履歴からも除去してください（本リポジトリのトークン・APIキーは平文でコミットされることを想定していません）
