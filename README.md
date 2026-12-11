# TORO-LogReader

TORO サーバーのコンテナのログを読み、警告とエラーを分類して返す、読み取り専用の内部コンポーネントです。TORO-MCP の管理用ツール `server_container_log_issues` が内部ネットワーク経由で呼びます。

## 役割

- 対象コンテナのログについて、直近の期間の警告とエラーを、コンテナ別・水準別・発生元別に集計します
- ログ全文は返しません。件数と分類、代表例だけを返します
- コンテナの操作は一切しません。Docker の API は使いません

## ログの読み方

コンテナのログドライバによって、2 つの経路で読みます。

a. json-file ドライバ: `/var/lib/docker/containers` を読み取り専用でマウントし、各コンテナの `config.v2.json` の `Name` から対象を特定して、ログファイルを読みます
b. journald ドライバ: `/var/log/journal` と `/run/log/journal` と `/etc/machine-id` を読み取り専用でマウントし、`journalctl` で対象コンテナの記録を読みます

## 水準の判別方法

行へのキーワード一致ではなく、形式ごとの水準トークンを解析します。件数は行数ではなく記録の件数で数え、例外のスタックトレース等の継続行は直前の記録へ付属させて独立に数えません。

a. Paper / Minecraft 系: 行頭の時刻に続く `[INFO]`、`[WARN]`、`[ERROR]` の水準トークンで判別します。`SEVERE` は java.util.logging 由来の水準としてエラーに含めます。発生元は水準トークンの後に続く括弧の名前です
b. JSON 形式のログ: `level` フィールドの値で判別します。発生元は `logger` 等のフィールドです
c. TiDB / TiKV / PD: 行内の `[INFO]`、`[WARN]`、`[ERROR]` 形式の水準トークンで判別します。発生元は続く呼び出し元のファイル名です
d. Java のロガー形式、Rust の tracing 形式、logfmt の `level=` も、それぞれの水準トークンで判別します
e. journald 経由の記録で水準トークンが無い場合は、journal の `PRIORITY` を構造化された水準として使います
f. 水準トークンを持たない形式: 標準エラー出力の流れであることと語句の一致を補助に使うことがあります。その場合は確度が低いことを出力に明示します
g. 判別できなかった記録は、水準不明としてコンテナ別に数えて出力へ含めます。各コンテナについて、判別できた記録の割合も出力します

## API

`GET /v1/container-log-issues`

- 必須ヘッダー: `X-Log-Reader-Secret` に、環境変数 `LOG_READER_SECRET` と同じ値を指定します
- クエリ: `hours` は対象期間で、既定は 24、最大は 168 です。`container` は対象を 1 件に絞る場合の名前です。`examples` は代表例の上限で、既定は 3、最大は 5 です
- `GET /healthz` は認証なしで状態だけを返します

## 設定

環境変数で受けます。秘密や環境固有の値はリポジトリへ含めません。

- `LOG_READER_SECRET`: 呼び出し元の TORO-MCP と共有する秘密。未設定の場合は全ての要求を拒否します
- `CONTAINER_ALLOWLIST`: 対象コンテナの名前の列。カンマ区切りです
- `DOCKER_CONTAINERS_DIR`: json-file ドライバのログの置き場所。既定は `/var/lib/docker/containers` です
- `PORT`: 待ち受けポート。既定は 8095 です

## 開発

```
npm install
npm test
npm run build
npm start
```
