# GitHub Copilot

T3 Code can use the models available to your GitHub Copilot account through the Copilot CLI.

## Set up Copilot

1. Install [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) on the machine and environment where T3 Code runs. With Node.js 22 or later, you can install it with `npm install -g @github/copilot`.
2. In a terminal on that machine, run `copilot` and enter `/login` to sign in.
3. In T3 Code, open **Settings → Providers** and refresh the provider status. The available Copilot models will appear in the model picker after sign-in succeeds.

Sign in as the same operating-system user that runs T3 Code. For a remote server or WSL environment, install and sign in to Copilot CLI inside that environment. VS Code sign-in is separate and is not reused by T3 Code.

If Copilot is reported as unauthenticated, sign in with Copilot CLI on the T3 hosting environment and refresh provider status. T3 Code does not copy credentials from VS Code.

## Check usage and credits

- Open **Usage → Limits** or run `/usage-limits` in a Copilot thread to refresh the request allowances GitHub reports. T3 shows the percentage used and the reset date when available.
- Follow **GitHub Copilot usage** from the limits panel for your current AI credit balance, plan, and billing details. GitHub provides the billed totals. [GitHub Copilot settings](https://github.com/settings/copilot) · [GitHub's usage and billing guide](https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage)
- The thread's context meter shows the latest context tokens reported by Copilot after a turn. For a session open in Copilot CLI, run `/usage` to see its per-model token counts and reported credit usage. [Copilot CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)
