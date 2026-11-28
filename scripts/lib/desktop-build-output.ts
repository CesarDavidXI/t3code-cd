// @effect-diagnostics nodeBuiltinImport:off
import * as NodePath from "node:path";

export function resolveDesktopBuildOutput(
  repoRoot: string,
  relativePath: string,
  outputRoot?: string,
): string {
  return NodePath.resolve(outputRoot?.trim() || repoRoot, relativePath);
}
