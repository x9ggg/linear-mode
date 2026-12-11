const MIN_ANCHOR_WINDOW_SIZE = 2;

interface IndexedLines {
  readonly texts: readonly string[];
  readonly lineIndices: readonly number[];
}

interface AlignedBaselinePrefix {
  readonly alignedEndLine: number;
  readonly droppedTail: string | undefined;
}

interface BestBaselineAlignment {
  readonly alignedEndLine: number;
  readonly drop: number;
}

export interface FreshPaneDelta {
  readonly delta: string;
  readonly unstrippedBaseline: string | undefined;
}

function collectNonEmptyLines(lines: readonly string[]): IndexedLines {
  const texts: string[] = [];
  const lineIndices: number[] = [];
  for (const [lineIdx, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed !== "") {
      texts.push(trimmed);
      lineIndices.push(lineIdx);
    }
  }
  return { texts, lineIndices };
}

function countMatchingPrefixLines(
  currentTexts: readonly string[],
  baselineTexts: readonly string[],
  baselineStartIdx: number,
): number {
  const limit = Math.min(
    currentTexts.length,
    baselineTexts.length - baselineStartIdx,
  );
  let len = 0;
  while (
    len < limit &&
    currentTexts[len] === baselineTexts[baselineStartIdx + len]
  ) {
    len += 1;
  }
  return len;
}

function alignSingleLineBaseline(
  current: IndexedLines,
  baselineTexts: readonly string[],
): BestBaselineAlignment | undefined {
  const firstLine =
    current.texts.length > 1 && current.texts[0] === baselineTexts[0]
      ? current.lineIndices[0]
      : undefined;
  return firstLine !== undefined
    ? { alignedEndLine: firstLine, drop: 0 }
    : undefined;
}

function findBestBaselineAlignment(
  current: IndexedLines,
  baselineTexts: readonly string[],
): BestBaselineAlignment | undefined {
  if (baselineTexts.length === 1) {
    return alignSingleLineBaseline(current, baselineTexts);
  }
  let bestLen = MIN_ANCHOR_WINDOW_SIZE - 1;
  let best: BestBaselineAlignment | undefined;
  for (
    let startIdx = 0;
    baselineTexts.length - startIdx > bestLen;
    startIdx += 1
  ) {
    const len = countMatchingPrefixLines(
      current.texts,
      baselineTexts,
      startIdx,
    );
    const alignedEndLine =
      len > bestLen ? current.lineIndices[len - 1] : undefined;
    if (alignedEndLine !== undefined) {
      bestLen = len;
      best = {
        alignedEndLine,
        drop: baselineTexts.length - (startIdx + len),
      };
    }
  }
  return best;
}

function findAlignedBaselinePrefix(
  currentLines: readonly string[],
  baselineOutput: string,
): AlignedBaselinePrefix | undefined {
  const current = collectNonEmptyLines(currentLines);
  const baselineLines = baselineOutput.split(/\r?\n/);
  const baseline = collectNonEmptyLines(baselineLines);
  if (current.texts.length === 0 || baseline.texts.length === 0) {
    return undefined;
  }
  const best = findBestBaselineAlignment(current, baseline.texts);
  if (best === undefined) {
    return undefined;
  }
  const firstDroppedLineIdx =
    best.drop > 0
      ? baseline.lineIndices[baseline.texts.length - best.drop]
      : undefined;
  const droppedTail =
    firstDroppedLineIdx !== undefined
      ? baselineLines.slice(firstDroppedLineIdx).join("\n")
      : undefined;
  return { alignedEndLine: best.alignedEndLine, droppedTail };
}

function isLineBoundaryChar(ch: string): boolean {
  return ch === "\n" || ch === "\r";
}

function hasLineBoundaryPrefix(
  currentOutput: string,
  baselineOutput: string,
): boolean {
  if (!currentOutput.startsWith(baselineOutput)) {
    return false;
  }
  return (
    isLineBoundaryChar(baselineOutput.charAt(baselineOutput.length - 1)) ||
    isLineBoundaryChar(currentOutput.charAt(baselineOutput.length))
  );
}

export function computeFreshPaneDelta(
  currentOutput: string,
  baselineOutput: string,
): FreshPaneDelta {
  if (currentOutput === "" || currentOutput === baselineOutput) {
    return { delta: "", unstrippedBaseline: undefined };
  }
  if (baselineOutput === "") {
    return { delta: currentOutput, unstrippedBaseline: undefined };
  }
  if (hasLineBoundaryPrefix(currentOutput, baselineOutput)) {
    return {
      delta: currentOutput.slice(baselineOutput.length).trim(),
      unstrippedBaseline: undefined,
    };
  }
  const currentLines = currentOutput.split(/\r?\n/);
  const aligned = findAlignedBaselinePrefix(currentLines, baselineOutput);
  if (aligned !== undefined) {
    return {
      delta: currentLines.slice(aligned.alignedEndLine + 1).join("\n").trim(),
      unstrippedBaseline: aligned.droppedTail,
    };
  }
  return { delta: currentOutput, unstrippedBaseline: baselineOutput };
}
