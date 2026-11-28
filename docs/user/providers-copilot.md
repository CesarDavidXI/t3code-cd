# GitHub Copilot

T3 Code can use the models available to your GitHub Copilot account through the Copilot CLI.

## Set up Copilot

1. Install [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli) on the machine and environment where T3 Code runs. With Node.js 22 or later, you can install it with `npm install -g @github/copilot`.
2. In a terminal on that machine, run `copilot` and enter `/login` to sign in.
3. In T3 Code, open **Settings → Providers** and refresh the provider status. The available Copilot models will appear in the model picker after sign-in succeeds.

Sign in as the same operating-system user that runs T3 Code. For a remote server or WSL environment, install and sign in to Copilot CLI inside that environment. VS Code sign-in is separate and is not reused by T3 Code.

If Copilot is reported as unauthenticated, sign in with Copilot CLI on the T3 hosting environment and refresh provider status. T3 Code does not copy credentials from VS Code.
