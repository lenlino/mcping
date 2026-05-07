# mcping

Minecraft サーバー (Java/Bedrock) のステータスを取得し、URL のリダイレクトもチェックできる軽量 HTTP サーバー。

## セットアップ

```sh
cp .env.example .env
# .env の PING_SECRET を任意の値に設定
node mcping.js
```

## 環境変数

| 変数 | 説明 | デフォルト |
|---|---|---|
| `PING_SECRET` | `Authorization: Bearer <値>` で必須 | (空) |
| `PORT` | リッスンするポート | `3939` |

## エンドポイント

すべてのリクエストに `Authorization: Bearer <PING_SECRET>` ヘッダーが必要。

### Minecraft サーバーの ping

```
GET /?edition=java&host=mc.example.com&port=25565
GET /?edition=bedrock&host=bedrock.example.com&port=19132
```

`port` 省略時は edition に応じてデフォルト (Java: 25565 / Bedrock: 19132)。

レスポンス例:
```json
{
  "online": true,
  "players": 3,
  "max": 20,
  "motd": "A Minecraft Server",
  "version": "1.20.1",
  "icon": "data:image/png;base64,..."
}
```

オフライン時は全フィールドが `null`、`online: false`。

### URL リダイレクトチェック

```
GET /redirect?url=https://example.com
```

HEAD リクエストでリダイレクトを最大 10 回まで追跡。タイムアウトは 5 秒。

レスポンス例:
```json
{
  "ok": true,
  "finalUrl": "https://www.example.com/",
  "status": 200,
  "redirects": 1,
  "chain": [
    { "url": "https://example.com", "status": 301, "location": "https://www.example.com/" },
    { "url": "https://www.example.com/", "status": 200, "location": null }
  ]
}
```

エラー時は `ok: false` と `error` フィールド (`invalid_url` / `unsupported_protocol` / `private_host` / `too_many_redirects` / `invalid_redirect` / `timeout` / `request_failed`)。

## セキュリティ

- プライベート IP / `localhost` 宛のリクエストは SSRF 対策でブロック
- リダイレクトチェックは `http:` / `https:` のみ許可
