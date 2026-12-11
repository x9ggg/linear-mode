import { isNonEmptyString } from "../../domain/guards.ts";
import type {
  CapabilityMatrixDeclaration,
  NativeHostKind,
  RoleName,
} from "../../domain/types.ts";
import { DispatchValidationError } from "./capability.ts";
import { normalizeCompletionReplyText } from "./completion-reply.ts";
import {
  buildRoleEnv,
  type DispatchTaskTag,
  formatDispatchTaskTag,
} from "./herdr-exec.ts";
import {
  formatDispatchError,
  type TargetArtifactGate,
  tryCaptureTargetArtifactGate,
  tryEvaluateTargetArtifactGate,
} from "./target-artifact.ts";

export interface NativeSubagentRequest {
  readonly host: NativeHostKind;
  readonly role: RoleName;
  readonly model: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly taskTag: {
    readonly runId: string;
    readonly ticketId: string;
    readonly attempt: number;
    readonly seat: string;
  };
  readonly formattedTag: string;
  readonly readOnlyRequested: boolean;
  readonly readOnlyEnforced: boolean;
  readonly gitHubWriteTokensStripped: boolean;
  readonly env: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
}

export interface NativeSubagentRunOutput {
  readonly ok: boolean;
  readonly output?: string;
  readonly error?: string;
  readonly timedOut?: boolean;
}

export interface NativeSubagentRunner {
  invoke(
    request: NativeSubagentRequest,
  ): Promise<NativeSubagentRunOutput> | NativeSubagentRunOutput;
}

export interface DispatchNativeSubagentInput {
  readonly matrix: CapabilityMatrixDeclaration;
  readonly role: RoleName;
  readonly model: string;
  readonly cwd: string;
  readonly prompt: string;
  readonly taskTag: DispatchTaskTag;
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  readonly timeoutMs: number;
  readonly runner: NativeSubagentRunner;
  readonly targetArtifactPath?: string;
}

export type DispatchNativeSubagentResult =
  | {
      readonly ok: true;
      readonly output: string;
    }
  | {
      readonly ok: false;
      readonly status:
        | "invalid_timeout"
        | "invocation_failed"
        | "timeout"
        | "execution_failed";
      readonly reason: string;
    };

function assertNativeDispatchInput(
  input: DispatchNativeSubagentInput,
): NativeHostKind {
  if (input.matrix.transportMode !== "host-native-subagent") {
    throw new DispatchValidationError(
      "Host-native dispatch requires a host-native-subagent CapabilityMatrixDeclaration.",
    );
  }
  const requiredFields = [input.model, input.cwd, input.prompt];
  if (requiredFields.some((field) => !isNonEmptyString(field))) {
    throw new DispatchValidationError(
      "Native subagent dispatch requires non-empty model, cwd, and prompt.",
    );
  }
  return input.matrix.host;
}

function resolveNativeArtifactOutput(
  gate: TargetArtifactGate | undefined,
  nativeOutput: string,
  formattedTag: string,
): DispatchNativeSubagentResult {
  const evaluated = tryEvaluateTargetArtifactGate(
    gate,
    "Host-native subagent",
  );
  if (!evaluated.ok) {
    return {
      ok: false,
      status: "execution_failed",
      reason: evaluated.reason,
    };
  }
  return {
    ok: true,
    output: evaluated.outcome.ready
      ? evaluated.outcome.replyBody
      : normalizeCompletionReplyText(nativeOutput, formattedTag),
  };
}

function buildNativeSubagentRequest(
  host: NativeHostKind,
  formattedTag: string,
  input: DispatchNativeSubagentInput,
): NativeSubagentRequest {
  const readOnlyRequested = input.role === "Reviewer";
  return {
    host,
    role: input.role,
    model: input.model,
    cwd: input.cwd,
    prompt: `${formattedTag}\n${input.prompt}`,
    taskTag: { ...input.taskTag },
    formattedTag,
    readOnlyRequested,
    readOnlyEnforced:
      readOnlyRequested && input.matrix.capabilities.readOnlySandbox,
    gitHubWriteTokensStripped: input.role !== "Coordinator",
    env: buildRoleEnv(input.role, input.baseEnv),
    timeoutMs: input.timeoutMs,
  };
}

async function invokeNativeRunnerWithDeadline(
  runner: NativeSubagentRunner,
  request: NativeSubagentRequest,
): Promise<
  | { readonly kind: "output"; readonly value: NativeSubagentRunOutput }
  | { readonly kind: "error"; readonly message: string }
> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{
    readonly kind: "output";
    readonly value: NativeSubagentRunOutput;
  }>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: "output", value: { ok: false, timedOut: true } });
    }, request.timeoutMs);
  });

  const execution = Promise.resolve()
    .then(() => runner.invoke(request))
    .then(
      (value) => ({ kind: "output" as const, value }),
      (error: unknown) => ({
        kind: "error" as const,
        message: formatDispatchError(error),
      }),
    );

  try {
    return await Promise.race([execution, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function classifyNativeRunOutput(
  input: DispatchNativeSubagentInput,
  output: NativeSubagentRunOutput,
): DispatchNativeSubagentResult {
  if (output.ok) {
    return {
      ok: true,
      output: output.output !== undefined ? output.output : "",
    };
  }
  if (output.timedOut) {
    return {
      ok: false,
      status: "timeout",
      reason: `Host-native subagent exceeded bounded timeout (${input.timeoutMs}ms; independentProcessCancel=${input.matrix.capabilities.independentProcessCancel}).`,
    };
  }
  const reason = isNonEmptyString(output.error)
    ? output.error
    : "Host-native subagent returned unsuccessful status.";
  return {
    ok: false,
    status: "execution_failed",
    reason,
  };
}

export async function dispatchNativeSubagentInternal(
  input: DispatchNativeSubagentInput,
): Promise<DispatchNativeSubagentResult> {
  const host = assertNativeDispatchInput(input);
  const formattedTag = formatDispatchTaskTag(input.taskTag);

  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs <= 0) {
    return {
      ok: false,
      status: "invalid_timeout",
      reason: "timeoutMs must be a strictly positive finite number.",
    };
  }

  const gateCapture = tryCaptureTargetArtifactGate(
    input.targetArtifactPath,
    "Host-native subagent",
  );
  if (!gateCapture.ok) {
    return {
      ok: false,
      status: "execution_failed",
      reason: gateCapture.reason,
    };
  }

  const request = buildNativeSubagentRequest(host, formattedTag, input);

  const outcome = await invokeNativeRunnerWithDeadline(input.runner, request);
  if (outcome.kind === "error") {
    return {
      ok: false,
      status: "invocation_failed",
      reason: `Host-native subagent invocation failed: ${outcome.message}`,
    };
  }
  const classified = classifyNativeRunOutput(input, outcome.value);
  if (!classified.ok) {
    return classified;
  }
  return resolveNativeArtifactOutput(
    gateCapture.gate,
    classified.output,
    formattedTag,
  );
}
