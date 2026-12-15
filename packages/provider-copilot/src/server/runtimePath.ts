// oxlint-disable effecttsgo/node-builtin-import -- Resolves the SDK's native runtime from disk before the client exists.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

export interface CopilotRuntimeHost {
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  readonly resolvePackageJson?: (specifier: string) => string;
  readonly fileExists?: (file: string) => boolean;
}

const defaultResolvePackageJson = (specifier: string) =>
  NodeModule.createRequire(import.meta.url).resolve(specifier);

/**
 * In packaged desktop builds the Copilot SDK platform package resolves inside
 * `server.asar`, where its native `runtime.node` cannot be loaded. electron-builder
 * unpacks native files to `server.asar.unpacked`, so return the runtime path there.
 */
export function resolveUnpackedCopilotRuntime(host: CopilotRuntimeHost): string | undefined {
  const { platform, arch } = host;
  const resolvePackageJson = host.resolvePackageJson ?? defaultResolvePackageJson;
  const fileExists = host.fileExists ?? NodeFS.existsSync;
  let packageJson: string;
  try {
    packageJson = resolvePackageJson(`@microsoft/copilot-sdk-${platform}-${arch}/package.json`);
  } catch {
    return undefined;
  }
  const asarSegment = `.asar${NodePath.sep}`;
  if (!packageJson.includes(asarSegment)) return undefined;
  const packageDir = NodePath.dirname(
    packageJson.replace(asarSegment, `.asar.unpacked${NodePath.sep}`),
  );
  const prebuildDir = NodePath.join(packageDir, "prebuilds", `${platform}-${arch}`);
  if (!fileExists(NodePath.join(prebuildDir, "runtime.node"))) return undefined;
  return NodePath.join(
    prebuildDir,
    platform === "win32" ? "copilot-runtime.exe" : "copilot-runtime",
  );
}
