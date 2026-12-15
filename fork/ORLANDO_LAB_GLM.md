# Orlando Lab GLM in the Work profile

## OpenCode

The Work profile keeps OpenCode's config under `~/.t3-work/userdata/providers/opencode`. Create
`~/.t3-work/userdata/providers/opencode/opencode.json` with the lab's HTTPS OpenAI-compatible
endpoint and exact model ID:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "orlando-lab": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Orlando Lab",
      "options": {
        "baseURL": "https://<orlando-lab-host>/v1",
        "apiKey": "{env:ORLANDO_LAB_API_KEY}"
      },
      "models": {
        "glm-4.7": {
          "name": "GLM 4.7",
          "limit": { "context": 131072, "output": 8192 }
        }
      }
    }
  },
  "model": "orlando-lab/glm-4.7"
}
```

Replace the example model key with the exact ID advertised by the lab. Set `ORLANDO_LAB_API_KEY`
in the Work server's environment; do not put the key in this file. To use the lab for local thread
titles and summaries too, add a **Custom (OpenAI-compatible)** text generator under
**Settings → Providers → Text generators** and set its `TextGeneratorBaseUrl` to the same `/v1`
endpoint, with the lab key and a GLM model ID. Then select that model under
**Settings → Threads → Text generation model**.

## Durable on-demand agent

Keep the Work T3 server running on the lab-connected laptop and join it and `cd-srv (Work)` to
Tailscale with HTTPS enabled. Enable **Settings → Labs → Linked environments** on both, then link
from `cd-srv (Work)` to the laptop's HTTPS address. Do not link the Work profile through T3 Connect.
Set the link's access ceiling to **read-only** or **approval-required**, and keep the thread's own
permission mode at or below that ceiling.

From `cd-srv (Work)`, delegate to the linked laptop when GLM work is needed. For unattended
triggers, create a scheduled task on the laptop's GLM thread in **Settings → Scheduled tasks**:
choose a cron schedule or **On webhook**, and keep the same conservative permission ceiling.
Alternatively, install an ACP-compatible GLM agent as a local `acpRegistry` provider on the laptop
and delegate to that provider there.

When the laptop loses its corporate/lab network connection, Auto-Hotswap can hand the enrolled
thread's execution to the ready `acpRegistry_github_copilot` provider on `cd-srv (Work)`. Keep that
Work-profile Copilot ACP signed in on `cd-srv`; it is the fallback, not a way to expose the lab
endpoint outside the laptop's network.
