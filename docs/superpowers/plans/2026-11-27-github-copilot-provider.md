# GitHub Copilot Provider Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a GitHub Copilot coding agent to this local T3 Code customization, with models from the official SDK and T3-controlled permissions.

**Architecture:** Add a dedicated server provider package backed by `@microsoft/copilot-sdk`; use the Copilot CLI sign-in on the T3 host. Register it through T3's existing provider driver/client catalogs so the existing model picker and session controls remain authoritative.

**Tech Stack:** TypeScript, Effect, `@microsoft/copilot-sdk`, T3 provider contracts, pnpm/vite-plus.

**Spec:** [2026-11-27-github-copilot-provider-design.md](../specs/2026-11-27-github-copilot-provider-design.md)

## Global Constraints

- Authenticate with the Copilot CLI sign-in available to the T3 server environment; do not copy VS Code credentials or read CLI credential files.
- Background health/catalog checks remain passive and never launch a login flow or agent session.
- T3 remains authoritative for permissions; never use approve-all or expose a permission mode the SDK cannot enforce.
- Use opaque SDK model IDs and fail closed for unsupported permission-bearing actions.
- Support T3's existing web, desktop, mobile, and remote-environment paths.
- Do not send changes to upstream `pingdotgg/t3code`.
- Include `Co-authored-by: Copilot <223556219+Copilot@users.noreply.github.com>` in local commits.

## Review Focus

- **Missing or expired Copilot sign-in:** status/setup is actionable and no background probe launches login; test in Task 1.
- **Unavailable or stale model ID:** selection never silently routes to a different model; test in Task 1.
- **Denied or unsupported SDK action:** no file, shell, MCP, URL, or other action executes; test in Task 1.
- **Unknown permission category:** reject rather than approve by default; test in Task 1.
- **Stop/error while an approval is pending:** request and turn settle without leaving work running; test in Task 1.

---

## File map

- Create `packages/provider-copilot/` with package exports, client-safe provider metadata, settings schema, SDK-backed server driver/adapter, and focused unit tests.
- Modify `apps/server/src/provider/builtInDrivers.ts` and `apps/server/package.json` to register and depend on the driver.
- Modify `packages/client-runtime/src/providerClients.ts` and its package manifest to expose the provider to shared clients and the existing model picker.
- Modify the existing provider setup/status copy and translation sources in `apps/web` and `apps/mobile`; rely on generic settings/picker components unless source inspection shows a required provider-specific UI.
- Create `docs/user/providers-copilot.md` and link it from `docs/user/install.md` for the host-side sign-in requirement.
- Add targeted provider integration tests and update generated i18n artifacts only through the repository's supported scripts.

## Task 1: SDK-backed provider and permission boundary

**Files:**

- Create: `packages/provider-copilot/package.json`
- Create: `packages/provider-copilot/src/settings.ts`
- Create: `packages/provider-copilot/src/client.ts`
- Create: `packages/provider-copilot/src/server.ts`
- Create: `packages/provider-copilot/src/server/driver.ts`
- Create: `packages/provider-copilot/src/server/adapter.ts`
- Test: `packages/provider-copilot/src/server/adapter.test.ts`

**Interfaces:**

- Consume: T3's `ProviderAdapterV2`/driver contracts and official SDK APIs `CopilotClient.listModels()`, `CopilotClient.createSession({ model })`, and `CopilotSession.setModel(model)`.
- Produce: a provider driver that exposes the SDK model catalog, starts/resumes a coding session with the selected model, and sends SDK permission requests through T3's runtime approval response path. Keep the SDK client injectable in tests.

- [ ] **Step 1: Write failing tests** for model mapping and selection, missing auth, approval/denial of each supported permission category, unknown-category denial, and stop/error while permission is pending.
- [ ] **Step 2: Run the focused provider tests** with `vp test run packages/provider-copilot/src/server/adapter.test.ts`; confirm the new cases fail.
- [ ] **Step 3: Implement the SDK boundary** in the provider package. Use only passive checks for background status; if the SDK cannot pause an action for T3's decision, deny/disable that action. Declare only SDK capabilities that the adapter can honor.
- [ ] **Step 4: Run the focused provider tests** and confirm all cases pass without real Copilot credentials or requests.
- [ ] **Step 5: Commit the provider package** as `feat(provider): add Copilot SDK adapter`.

## Task 2: Register provider and connect model selection

**Files:**

- Modify: `apps/server/src/provider/builtInDrivers.ts`
- Modify: `apps/server/src/provider/builtInProviderCatalog.ts`
- Modify: `apps/server/package.json`
- Modify: `packages/client-runtime/src/providerClients.ts`
- Modify: `packages/client-runtime/package.json`
- Test: `apps/server/src/provider/ProviderRegistry.test.ts`

**Interfaces:**

- Consume: Task 1's provider client and server driver exports.
- Produce: one provider instance discoverable by T3's generic provider catalog, with model IDs and selection flowing through the existing thread/session model-selection contract.

- [ ] **Step 1: Add a registry test** in `apps/server/src/provider/ProviderRegistry.test.ts` asserting the Copilot driver resolves by its stable kind and the shared client exposes the expected label/settings.
- [ ] **Step 2: Run that test** and confirm it fails before registration.
- [ ] **Step 3: Register the provider** in the server and client catalogs; do not add provider-specific branches to generic ACP code or the existing picker.
- [ ] **Step 4: Run** `vp test run packages/provider-copilot/src/server/adapter.test.ts apps/server/src/provider/ProviderRegistry.test.ts`; confirm the provider uses the SDK's opaque IDs end-to-end.
- [ ] **Step 5: Commit the registrations** as `feat(provider): register Copilot model catalog`.

## Task 3: Setup guidance and localized provider status

**Files:**

- Modify: the existing provider setup/status translation sources under `apps/web/src/i18n/translations/` and `apps/mobile/src/i18n/translations/`.
- Modify: `docs/user/install.md`
- Create: `docs/user/providers-copilot.md`
- Test: repository i18n checks.

- [x] **Step 1: Add translated copy** for the required host-side Copilot CLI sign-in and the missing/invalid-auth state; keep VS Code sign-in reuse explicitly out of the copy.
- [x] **Step 2: Run** `vp run i18n:generate` and `vp run i18n:check`; confirm generated resources are current and no translation keys are missing.
- [x] **Step 3: Document setup** in `docs/user/providers-copilot.md` and link it from `docs/user/install.md`; explain that authentication happens on the T3 hosting environment.
- [x] **Step 4: Commit the guidance** as `docs(provider): explain Copilot setup`.

## Task 4: End-to-end verification

**Files:**

- Test: targeted provider adapter, registry, model-picker, and settings tests from Tasks 1–3.
- Modify: only failures directly caused by this integration.

- [ ] **Step 1: Run** `vp test run packages/provider-copilot/src/server/adapter.test.ts apps/server/src/provider/ProviderRegistry.test.ts`.
- [ ] **Step 2: Run** `vp run typecheck` and `vp run check:changed`; resolve failures caused by this change.
- [ ] **Step 3: Exercise the web flow** with `test-t3-app`: provider status, live model list, selected-model use, and denied action.
- [ ] **Step 4: Exercise the mobile flow** with `test-t3-mobile` and verify it uses the host environment's provider status/model catalog.
- [x] **Step 5: Record the real-account gate**: do not send a Copilot prompt or consume premium requests without explicit user authorization; use offline SDK fakes for automated checks.

**Verification record:** Focused Copilot tests passed (24 passed, 111 skipped) and `vp run typecheck` passed. `vp run check:changed` remains blocked by unavailable pnpm and has 7 unrelated existing `ProviderRegistry` failures; web/mobile end-to-end tools are unavailable. No real-account prompt was sent. See the SDD progress ledger for details.
