import {
  AGENT_SKILL_TARGET_IDS,
  type AgentSkillTargetId,
  defaultTargetsFromDetected,
  type DetectedAgentTarget,
  normalizeAgentTargetToken,
} from "./targets.ts";

export interface InteractiveInputStream {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
}

export interface AgentPickerState {
  readonly detected: readonly DetectedAgentTarget[];
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly cursor: number;
  readonly selected: ReadonlySet<AgentSkillTargetId>;
  readonly notice?: string;
}

export type PickerStepResult =
  | { readonly action: "continue"; readonly state: AgentPickerState }
  | {
      readonly action: "submit";
      readonly selected: readonly AgentSkillTargetId[];
    }
  | { readonly action: "cancel" };

export type LineSelectionResult =
  | { readonly ok: true; readonly selected: readonly AgentSkillTargetId[] }
  | { readonly ok: false; readonly cancelled: true }
  | { readonly ok: false; readonly cancelled: false; readonly error: string };

export interface InteractiveSelectOptions {
  readonly detected: readonly DetectedAgentTarget[];
  readonly scope: "global" | "project";
  readonly homeDir: string;
  readonly initialSelected?: readonly AgentSkillTargetId[];
  readonly stdin?: InteractiveInputStream;
  readonly stdout: (text: string) => void;
}

export type InteractiveSelectResult =
  | {
      readonly ok: true;
      readonly selected: readonly AgentSkillTargetId[];
      readonly interactive: boolean;
    }
  | { readonly ok: false; readonly cancelled: true };

type PickerKeyAction =
  | { readonly kind: "up" }
  | { readonly kind: "down" }
  | { readonly kind: "toggle_current" }
  | { readonly kind: "toggle_index"; readonly index: number }
  | { readonly kind: "toggle_all" }
  | { readonly kind: "submit" }
  | { readonly kind: "cancel" }
  | { readonly kind: "noop" };

function shortenHome(dirPath: string, homeDir: string): string {
  if (homeDir !== "" && dirPath.startsWith(homeDir)) {
    return `~${dirPath.slice(homeDir.length)}`;
  }
  return dirPath;
}

function formatDetectionBadge(target: DetectedAgentTarget): string {
  if (!target.detected) {
    return "not detected";
  }
  return `detected: ${target.detectedBy.join("+")}`;
}

function createAgentPickerState(
  detected: readonly DetectedAgentTarget[],
  scope: "global" | "project",
  homeDir: string,
  initialSelected?: readonly AgentSkillTargetId[],
): AgentPickerState {
  const defaults =
    initialSelected !== undefined && initialSelected.length > 0
      ? initialSelected
      : defaultTargetsFromDetected(detected);
  return {
    detected,
    scope,
    homeDir,
    cursor: 0,
    selected: new Set<AgentSkillTargetId>(defaults),
  };
}

function renderAgentPicker(state: AgentPickerState): string {
  const lines: string[] = [
    `Select target Agents for Linear Mode skills (scope: ${state.scope}):`,
    "  Use Up/Down (or j/k) to move, Space (or 1-8) to toggle, a for all/detected, Enter to confirm, q to cancel.",
    "",
  ];
  state.detected.forEach((target, index) => {
    const pointer = index === state.cursor ? ">" : " ";
    const mark = state.selected.has(target.id) ? "x" : " ";
    const rawDir =
      state.scope === "global"
        ? target.globalSkillsDir
        : target.projectSkillsDir;
    const displayDir = shortenHome(rawDir, state.homeDir);
    const label = `${index + 1}. ${target.displayName}`.padEnd(24);
    const dirCol = displayDir.padEnd(28);
    lines.push(
      ` ${pointer} [${mark}] ${label} ${dirCol} [${formatDetectionBadge(target)}]`,
    );
  });
  if (state.notice !== undefined) {
    lines.push("", `  ! ${state.notice}`);
  }
  return `${lines.join("\n")}\n`;
}

const DIRECT_KEY_ACTIONS: ReadonlyMap<string, PickerKeyAction> = new Map<
  string,
  PickerKeyAction
>([
  ["\u001b[A", { kind: "up" }],
  ["k", { kind: "up" }],
  ["K", { kind: "up" }],
  ["\u001b[B", { kind: "down" }],
  ["j", { kind: "down" }],
  ["J", { kind: "down" }],
  [" ", { kind: "toggle_current" }],
  ["a", { kind: "toggle_all" }],
  ["A", { kind: "toggle_all" }],
  ["\r", { kind: "submit" }],
  ["\n", { kind: "submit" }],
  ["\u0003", { kind: "cancel" }],
  ["\u001b", { kind: "cancel" }],
  ["q", { kind: "cancel" }],
  ["Q", { kind: "cancel" }],
]);

function classifyKeyChunk(raw: string): PickerKeyAction {
  const mapped = DIRECT_KEY_ACTIONS.get(raw);
  if (mapped !== undefined) {
    return mapped;
  }
  if (/^[1-9]$/.test(raw)) {
    return { kind: "toggle_index", index: Number(raw) - 1 };
  }
  return { kind: "noop" };
}

function toggleTargetAtIndex(
  state: AgentPickerState,
  index: number,
): AgentPickerState {
  const target = state.detected[index];
  if (target === undefined) {
    return state;
  }
  const next = new Set(state.selected);
  if (next.has(target.id)) {
    next.delete(target.id);
  } else {
    next.add(target.id);
  }
  return {
    detected: state.detected,
    scope: state.scope,
    homeDir: state.homeDir,
    cursor: index,
    selected: next,
  };
}

function toggleAllOrDetected(state: AgentPickerState): AgentPickerState {
  const allSelected = state.detected.every((entry) =>
    state.selected.has(entry.id),
  );
  const nextIds = allSelected
    ? defaultTargetsFromDetected(state.detected)
    : state.detected.map((entry) => entry.id);
  return {
    detected: state.detected,
    scope: state.scope,
    homeDir: state.homeDir,
    cursor: state.cursor,
    selected: new Set(nextIds),
  };
}

function submitPickerState(state: AgentPickerState): PickerStepResult {
  const ordered = AGENT_SKILL_TARGET_IDS.filter((id) => state.selected.has(id));
  if (ordered.length === 0) {
    return {
      action: "continue",
      state: {
        ...state,
        notice: "Select at least one Agent before confirming.",
      },
    };
  }
  return { action: "submit", selected: ordered };
}

function movePickerCursor(
  state: AgentPickerState,
  delta: number,
): AgentPickerState {
  const count = state.detected.length;
  const cursor = (state.cursor + delta + count) % count;
  return {
    detected: state.detected,
    scope: state.scope,
    homeDir: state.homeDir,
    cursor,
    selected: state.selected,
  };
}

function applyPickerKeyChunk(
  state: AgentPickerState,
  chunk: string,
): PickerStepResult {
  const action = classifyKeyChunk(chunk);
  if (action.kind === "cancel") {
    return { action: "cancel" };
  }
  if (action.kind === "submit") {
    return submitPickerState(state);
  }
  if (action.kind === "up") {
    return { action: "continue", state: movePickerCursor(state, -1) };
  }
  if (action.kind === "down") {
    return { action: "continue", state: movePickerCursor(state, 1) };
  }
  if (action.kind === "toggle_current") {
    return {
      action: "continue",
      state: toggleTargetAtIndex(state, state.cursor),
    };
  }
  if (action.kind === "toggle_index") {
    return {
      action: "continue",
      state: toggleTargetAtIndex(state, action.index),
    };
  }
  if (action.kind === "toggle_all") {
    return { action: "continue", state: toggleAllOrDetected(state) };
  }
  return { action: "continue", state };
}

function resolveLineToken(
  token: string,
  detected: readonly DetectedAgentTarget[],
): readonly AgentSkillTargetId[] | undefined {
  if (/^\d+$/.test(token)) {
    const match = detected[Number(token) - 1];
    return match !== undefined ? [match.id] : undefined;
  }
  const normalized = normalizeAgentTargetToken(token);
  if (normalized === "all") {
    return detected.map((entry) => entry.id);
  }
  if (normalized === "detected") {
    return defaultTargetsFromDetected(detected);
  }
  return normalized !== undefined ? [normalized] : undefined;
}

function parseAgentSelectionLine(
  rawInput: string,
  detected: readonly DetectedAgentTarget[],
  defaults: readonly AgentSkillTargetId[] = defaultTargetsFromDetected(
    detected,
  ),
): LineSelectionResult {
  const trimmed = rawInput.trim();
  if (trimmed === "") {
    return { ok: true, selected: defaults };
  }
  const lower = trimmed.toLowerCase();
  if (lower === "q" || lower === "quit" || lower === "cancel") {
    return { ok: false, cancelled: true };
  }
  const tokens = trimmed
    .split(/[\s,]+/)
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const chosen = new Set<AgentSkillTargetId>();
  for (const token of tokens) {
    const resolved = resolveLineToken(token, detected);
    if (resolved === undefined) {
      return {
        ok: false,
        cancelled: false,
        error: `Unknown selection "${token}". Enter numbers (1-${detected.length}), agent IDs, "all", "detected", or "q".`,
      };
    }
    for (const id of resolved) {
      chosen.add(id);
    }
  }
  return {
    ok: true,
    selected: AGENT_SKILL_TARGET_IDS.filter((id) => chosen.has(id)),
  };
}

function redrawPicker(
  stdout: (text: string) => void,
  state: AgentPickerState,
  prevLineCount: number,
): number {
  const rendered = renderAgentPicker(state);
  const clearPrefix =
    prevLineCount > 0 ? `\u001b[${prevLineCount}A\u001b[0J` : "";
  stdout(`${clearPrefix}${rendered}`);
  return rendered.split("\n").length - 1;
}

function tokenizeKeyChunk(raw: string): readonly string[] {
  const tokens: string[] = [];
  let idx = 0;
  while (idx < raw.length) {
    if (raw[idx] === "\u001b" && raw[idx + 1] === "[") {
      const rest = raw.slice(idx);
      const match = /^\u001b\[[0-9;]*[A-Za-z~]/.exec(rest);
      if (match !== null) {
        tokens.push(match[0]);
        idx += match[0].length;
        continue;
      }
    }
    const ch = raw[idx];
    if (ch !== undefined) {
      tokens.push(ch);
    }
    idx += 1;
  }
  return tokens;
}

function runRawModeSelector(
  initialState: AgentPickerState,
  stdin: InteractiveInputStream,
  stdout: (text: string) => void,
): Promise<InteractiveSelectResult> {
  return new Promise((resolvePromise) => {
    let state = initialState;
    let renderedLines = redrawPicker(stdout, state, 0);
    stdin.setRawMode?.(true);
    stdin.resume();

    const finish = (result: InteractiveSelectResult): void => {
      stdin.off("data", onData);
      stdin.setRawMode?.(false);
      stdin.pause();
      resolvePromise(result);
    };

    const onData = (chunk: Buffer | string): void => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const token of tokenizeKeyChunk(text)) {
        const step = applyPickerKeyChunk(state, token);
        if (step.action === "cancel") {
          finish({ ok: false, cancelled: true });
          return;
        }
        if (step.action === "submit") {
          finish({ ok: true, selected: step.selected, interactive: true });
          return;
        }
        state = step.state;
      }
      renderedLines = redrawPicker(stdout, state, renderedLines);
    };

    stdin.on("data", onData);
  });
}

function readSingleLine(stdin: InteractiveInputStream): Promise<string> {
  return new Promise((resolvePromise) => {
    let buffer = "";
    stdin.resume();
    const onData = (chunk: Buffer | string): void => {
      buffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      const newlineIndex = buffer.search(/\r?\n/);
      if (newlineIndex !== -1) {
        stdin.off("data", onData);
        stdin.pause();
        resolvePromise(buffer.slice(0, newlineIndex));
      }
    };
    stdin.on("data", onData);
  });
}

async function runLineModeSelector(
  initialState: AgentPickerState,
  stdin: InteractiveInputStream,
  stdout: (text: string) => void,
): Promise<InteractiveSelectResult> {
  const defaults = AGENT_SKILL_TARGET_IDS.filter((id) =>
    initialState.selected.has(id),
  );
  stdout(renderAgentPicker(initialState));
  while (true) {
    stdout(
      `Enter numbers/IDs [default: ${defaults.join(",")}] (or "all", "q" to cancel): `,
    );
    const line = await readSingleLine(stdin);
    const parsed = parseAgentSelectionLine(
      line,
      initialState.detected,
      defaults,
    );
    if (parsed.ok) {
      return { ok: true, selected: parsed.selected, interactive: true };
    }
    if (parsed.cancelled) {
      return { ok: false, cancelled: true };
    }
    stdout(`${parsed.error}\n`);
  }
}

export async function selectAgentsInteractively(
  options: InteractiveSelectOptions,
): Promise<InteractiveSelectResult> {
  const initialState = createAgentPickerState(
    options.detected,
    options.scope,
    options.homeDir,
    options.initialSelected,
  );
  const { stdin } = options;
  if (stdin === undefined || stdin.isTTY !== true) {
    const defaults = AGENT_SKILL_TARGET_IDS.filter((id) =>
      initialState.selected.has(id),
    );
    return { ok: true, selected: defaults, interactive: false };
  }
  if (typeof stdin.setRawMode === "function") {
    return runRawModeSelector(initialState, stdin, options.stdout);
  }
  return runLineModeSelector(initialState, stdin, options.stdout);
}
