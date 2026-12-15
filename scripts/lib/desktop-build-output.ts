// oxlint-disable effecttsgo/node-builtin-import -- Pure synchronous path helper used by build scripts outside Effect.
import * as NodePath from "node:path";

export function resolveDesktopBuildOutput(
  repoRoot: string,
  relativePath: string,
  outputRoot?: string,
): string {
  return NodePath.resolve(outputRoot?.trim() || repoRoot, relativePath);
}
