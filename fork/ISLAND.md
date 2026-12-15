# C3 Dynamic Island feeds

The desktop Dynamic Island combines the active Personal/Work profile status with feeds published
by local tools. By default, feeds live in `~/.c3-island/feeds/`; each JSON file is named
`<sourceId>.json`. `C3_ISLAND_DIR` can point the desktop app and publishers at another directory.
Feed entries expire after 60 seconds unless `ttlSeconds` is set. Refresh the file or POST again
while a status remains current.

## Feed format

```json
{
  "sourceId": "gitlab-ci",
  "label": "GitLab CI",
  "kind": "ci",
  "updatedAt": "2026-12-11T18:00:00.000Z",
  "ttlSeconds": 90,
  "runningCount": 1,
  "needsAttention": [],
  "quotas": [],
  "metrics": [{ "label": "Build", "value": "passing" }]
}
```

`sourceId` is a lowercase filename key using letters, digits and hyphens. `kind` is `profile`,
`agent`, `ci`, `service` or `custom`. Attention items use `id`, `title`, optional `detail`, a
`kind` of `approval`, `question`, `error`, `done` or `info`, and an optional `url`. Only HTTPS and
`c3code://` links are opened. Quota `remainingPercent` is from 0 to 100. Optional `accentColor`
uses a six-digit hex color. C3 profile feeds include their owning desktop process ID so the Island
can focus the matching profile window when selected.

## Write a file

PowerShell:

```powershell
$feedDir = Join-Path $HOME ".c3-island\feeds"
New-Item -ItemType Directory -Force $feedDir | Out-Null
$feed = @{
  sourceId = "cd-srv"
  label = "cd-srv"
  kind = "service"
  updatedAt = [DateTime]::UtcNow.ToString("o")
  ttlSeconds = 60
  runningCount = 1
  needsAttention = @()
  quotas = @()
  metrics = @(@{ label = "Tunnel"; value = "connected" })
} | ConvertTo-Json -Depth 8
$temporary = Join-Path $feedDir ".cd-srv.tmp"
[IO.File]::WriteAllText($temporary, $feed)
Move-Item -Force $temporary (Join-Path $feedDir "cd-srv.json")
```

bash:

```bash
mkdir -p "$HOME/.c3-island/feeds"
cat > "$HOME/.c3-island/feeds/orlando-glm.json.tmp" <<EOF
{"sourceId":"orlando-glm","label":"Orlando GLM","kind":"agent","updatedAt":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","runningCount":1,"needsAttention":[],"quotas":[]}
EOF
mv "$HOME/.c3-island/feeds/orlando-glm.json.tmp" "$HOME/.c3-island/feeds/orlando-glm.json"
```

To clear a source, delete its `<sourceId>.json` file. The island watches the feed directory and
updates without polling.

## HTTP ingest

The desktop app optionally listens on `127.0.0.1:47391`. Set `C3_ISLAND_PORT` to choose another
port. The service is loopback-only.

```powershell
$feed = @{
  sourceId = "gitlab-ci"
  label = "GitLab CI"
  kind = "ci"
  updatedAt = [DateTime]::UtcNow.ToString("o")
  runningCount = 1
  needsAttention = @()
  quotas = @()
  metrics = @(@{ label = "Pipeline"; value = "passing" })
} | ConvertTo-Json -Depth 8
Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:47391/feeds/gitlab-ci" `
  -ContentType "application/json" -Body $feed
```

```bash
curl -sS -X POST http://127.0.0.1:47391/feeds/gitlab-ci \
  -H 'content-type: application/json' \
  --data '{"sourceId":"gitlab-ci","label":"GitLab CI","kind":"ci","updatedAt":"'"$(date -u +%Y-%m-%dT%H:%M:%SZ)"'","runningCount":1,"needsAttention":[],"quotas":[]}'
curl -sS http://127.0.0.1:47391/feeds
curl -sS -X DELETE http://127.0.0.1:47391/feeds/gitlab-ci
```

`GET /health` reports whether the bridge is listening; `GET /feeds` returns unexpired entries.
`POST /feeds/<sourceId>` accepts one validated JSON feed of at most 32 KiB, and `DELETE` removes it.
If another desktop profile already owns the bridge port, the additional app leaves that listener
alone and continues publishing through the shared directory.

## Wire up dev tools

Have PowerShell build scripts, GitLab CI, `cd-srv`, Orlando Lab GLM or a custom watcher publish the
same feed shape. Use a short `ttlSeconds` and refresh only on meaningful state changes; delete the
file or send `DELETE` when the service stops. Avoid secrets and private logs in feed details: local
processes and the local desktop UI can read these files and the loopback endpoint.
