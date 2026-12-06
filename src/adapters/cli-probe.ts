import type { CliCommandResult, CliProbe } from "../domain/types.ts";
import { createSpawnLiveRunner, type LiveCommandRunner } from "./live/runner.ts";

export type { CliCommandResult, CliProbe };

function firstNonEmptyLine(text: string | undefined): string | undefined {
  if (text === undefined) {
    return undefined;
  }
  return text
    .split(/\r?\n/)
    .map((part) => part.trim())
    .find((part) => part !== "");
}

export function createLocalCliProbe(
  runner: LiveCommandRunner = createSpawnLiveRunner(),
): CliProbe {
  return {
    probe(cliName: string): CliCommandResult {
      const whichRes = runner("which", [cliName]);
      const resolvedPath = whichRes.ok
        ? firstNonEmptyLine(whichRes.stdout)
        : undefined;
      if (resolvedPath === undefined) {
        return { found: false };
      }

      const versionRes = runner(resolvedPath, ["--version"]);
      const version = versionRes.ok
        ? firstNonEmptyLine(versionRes.stdout)
        : undefined;
      return version !== undefined
        ? { found: true, path: resolvedPath, version }
        : { found: true, path: resolvedPath };
    },
  };
}
