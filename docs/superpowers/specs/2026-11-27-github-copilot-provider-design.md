# GitHub Copilot provider for T3 Code

**Status:** Approved by owner, 2026-11-27

## Intent

Add a GitHub Copilot coding agent to this local T3 Code customization. Users can
choose among the Copilot models available to the authenticated account from
T3's existing model picker and use the selected model for project coding work.

## How it should work

- Implement a dedicated server-side provider using GitHub's supported Copilot
  SDK. The generic ACP integration is not suitable because the official SDK
  exposes its own runtime rather than ACP.
- Authenticate with the Copilot CLI sign-in available to the T3 server
  environment. Do not copy VS Code credentials, inspect VS Code state, add a
  private OAuth/token flow, or read the CLI's credential files directly.
- Keep background health and catalog checks passive. They must not launch a
  login flow or open an agent session; if the SDK cannot report auth state
  passively, show it as unknown until an explicit check or session start.
- Discover the model catalog through the SDK and use its opaque model IDs and
  display names. Show those models through T3's existing provider/model
  selection surfaces; send the selected model to the SDK for the relevant
  session and subsequent turns.
- Run coding tasks through the SDK while keeping T3 authoritative for
  permissions. Map each SDK permission-bearing action—including file reads
  and writes, shell, MCP/custom tools, URLs, memory, hooks, and any additional
  categories—to T3's controls. Never use approve-all or claim a T3 permission
  mode the SDK cannot enforce; expose only enforceable modes. If a request
  cannot be held for the applicable T3 decision, deny or disable that action.
- Keep provider state and authentication on the T3 server/environment that
  owns the provider instance. Make the feature available through T3's shared
  provider contracts and existing web, desktop, and mobile surfaces. Explain
  that Copilot CLI sign-in is required on the hosting environment; this does
  not mirror the model selected in VS Code.

## Scope

Add the provider package and server registration, client/provider metadata,
model selection plumbing, user-facing setup/status guidance, and focused tests.
Use existing T3 settings, picker, translations, and session controls rather
than creating parallel UI or account storage. Expose only capabilities that
the SDK and adapter can honor truthfully.

## Non-goals

- Reusing or scraping VS Code's private session, model picker, or credentials.
- Replacing T3's model picker or changing other provider behavior.
- Building a separate GitHub OAuth flow, token store, or BYOK support.
- Automatically approving SDK actions or weakening T3's permission controls.
- Sending changes to the upstream `pingdotgg/t3code` repository.

## Acceptance

1. With Copilot CLI signed in on the hosting environment, T3 shows the models
   returned by the official SDK and uses the selected model for a coding
   session.
2. Without a usable Copilot sign-in, T3 reports an actionable setup/auth
   failure instead of presenting a working-looking provider.
3. SDK actions requiring permission remain subject to T3's normal controls;
   unsupported actions fail closed, and unsupported permission modes are not
   advertised.
4. The provider and model selection work over T3's supported web, desktop, and
   mobile connections, including remote environments.
5. Offline tests cover model discovery/selection, missing authentication, and
   permission approval/denial without consuming Copilot requests.

## Implementation calls and remaining validation

The owner chose the official SDK/CLI sign-in, a full coding agent, and a
T3-side picker. This is a fork-local dedicated provider, an explicit choice to
own the non-ACP integration. During implementation, verify that the SDK can
pause every relevant action for T3's approval and that its session lifecycle
maps cleanly to T3's provider adapter. If either boundary cannot be honored,
stop and return with the specific blocker rather than weakening permissions.
