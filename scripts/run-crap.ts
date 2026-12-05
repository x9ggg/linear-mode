import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const COVERAGE_COMMAND =
  'mkdir -p coverage && node --test --experimental-test-coverage --test-reporter=lcov tests/*.test.ts > coverage/lcov.info';
const DEFAULT_THRESHOLD = "10";
const DEFAULT_TOP_ROWS = 15;

export interface RunCrapArgs {
  readonly mode: "full_coverage" | "fast_changed" | "existing_coverage";
  readonly fullOutput: boolean;
  readonly topRows: number;
}

export function parseRunCrapArgs(argv: readonly string[]): RunCrapArgs {
  const mode = argv.includes("--fast")
    ? "fast_changed"
    : argv.includes("--existing")
      ? "existing_coverage"
      : "full_coverage";
  return {
    mode,
    fullOutput: argv.includes("--full"),
    topRows: DEFAULT_TOP_ROWS,
  };
}

export function buildCrapperArgs(parsed: RunCrapArgs): readonly string[] {
  const base = ["--threshold", DEFAULT_THRESHOLD];
  if (parsed.mode === "fast_changed") {
    return [...base, "--changed", "--use-existing-coverage", "src", "scripts"];
  }
  if (parsed.mode === "existing_coverage") {
    return [...base, "--use-existing-coverage", "src", "scripts"];
  }
  return [...base, "--coverage-command", COVERAGE_COMMAND, "src", "scripts"];
}

function splitCrapTable(lines: readonly string[]): {
  readonly headerLines: readonly string[];
  readonly rowLines: readonly string[];
  readonly footerLines: readonly string[];
} {
  const separatorIdx = lines.findIndex((line) => /^-{20,}$/.test(line.trim()));
  if (separatorIdx === -1) {
    return { headerLines: lines, rowLines: [], footerLines: [] };
  }
  const headerLines = lines.slice(0, separatorIdx + 1);
  const rest = lines.slice(separatorIdx + 1);
  const firstFooterIdx = rest.findIndex(
    (line) => line.startsWith("Wrote ") || line.trim() === "",
  );
  if (firstFooterIdx === -1) {
    return { headerLines, rowLines: rest, footerLines: [] };
  }
  return {
    headerLines,
    rowLines: rest.slice(0, firstFooterIdx),
    footerLines: rest.slice(firstFooterIdx).filter((line) => line.trim() !== ""),
  };
}

function extractWorstScore(rowLines: readonly string[]): string {
  const match = /(\d+(?:\.\d+)?)\s*$/.exec(rowLines[0] ?? "");
  return match?.[1] ?? "n/a";
}

export function summarizeCrapOutput(
  stdout: string,
  topRows = DEFAULT_TOP_ROWS,
): string {
  const lines = stdout.split(/\r?\n/);
  const { headerLines, rowLines, footerLines } = splitCrapTable(lines);
  if (rowLines.length <= topRows) {
    return stdout.endsWith("\n") ? stdout : `${stdout}\n`;
  }
  const omitted = rowLines.length - topRows;
  const worst = extractWorstScore(rowLines);
  return [
    ...headerLines,
    ...rowLines.slice(0, topRows),
    `... (${omitted} lower-CRAP functions omitted; total=${rowLines.length}, worst=${worst}; pass --full for full table)`,
    ...footerLines,
    "",
  ].join("\n");
}

if (
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === SCRIPT_PATH
) {
  const parsed = parseRunCrapArgs(process.argv.slice(2));
  const res = spawnSync("crapper", [...buildCrapperArgs(parsed)], {
    encoding: "utf8",
  });
  if (res.error !== undefined) {
    process.stderr.write(`Failed to execute crapper: ${res.error.message}\n`);
    process.exitCode = 1;
  } else {
    const exitCode = res.status ?? 1;
    const out = res.stdout ?? "";
    const err = res.stderr ?? "";
    if (!parsed.fullOutput) {
      process.stdout.write(summarizeCrapOutput(out, parsed.topRows));
    } else {
      process.stdout.write(out);
    }
    if (err.length > 0) {
      process.stderr.write(err);
    }
    process.exitCode = exitCode;
  }
}
