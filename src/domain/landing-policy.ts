import {
  AUTO_MERGE_REQUIRED_CAPABILITIES,
  type AutoMergePolicySnapshot,
  type AutoMergeRequiredCapability,
  type CapabilityMatrixDeclaration,
  type ExternalWriteOperation,
  type RequestedLandingMode,
} from "./types.ts";

export interface AutoMergeLockPolicyInput {
  readonly snapshot?: AutoMergePolicySnapshot;
  readonly requestedMode?: RequestedLandingMode;
  readonly authorizedWrites?: readonly ExternalWriteOperation[];
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
}

export interface AutoMergeLockPolicyDecision {
  readonly allowAutoMerge: boolean;
  readonly effectiveLandingMode: RequestedLandingMode;
  readonly routeToHumanQueue: boolean;
  readonly autoMergeLockedOut: boolean;
  readonly lockoutReasons: readonly string[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly missingMergeAuthorization: boolean;
  readonly reason: string;
}

function collectLockoutReasons(params: {
  readonly requestedMode: RequestedLandingMode;
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly missingMergeAuthorization: boolean;
}): readonly string[] {
  const reasons: string[] = [];
  if (params.requestedMode !== "full_auto") {
    reasons.push(
      'executionMode is "candidate_pr_only"; verified candidate PRs must be routed to the Human Queue',
    );
  }
  if (params.missingAutoMergePrerequisites.length > 0) {
    reasons.push(
      `Unattended auto-merge refused because required safeguard(s) are missing: ${params.missingAutoMergePrerequisites.join(", ")}. Landing mode is locked to candidate_pr_only and verified candidate PRs must be routed to the Human Queue.`,
    );
  }
  if (params.missingMergeAuthorization) {
    reasons.push(
      'Auto-merge is locked out because "merge_pr" is not authorized; verified candidate PRs must be routed to the Human Queue',
    );
  }
  return reasons;
}

function collectMissingAutoMergePrerequisites(
  input: AutoMergeLockPolicyInput,
): readonly AutoMergeRequiredCapability[] {
  const matrices: CapabilityMatrixDeclaration[] = [];
  if (input.snapshot?.capabilityMatrix !== undefined) {
    matrices.push(input.snapshot.capabilityMatrix);
  }
  if (input.capabilityMatrix !== undefined) {
    matrices.push(input.capabilityMatrix);
  }
  if (matrices.length === 0) {
    return [];
  }
  return AUTO_MERGE_REQUIRED_CAPABILITIES.filter((key) =>
    matrices.some((matrix) => !matrix.capabilities[key]),
  );
}

function isMergeAuthorizationMissing(
  input: AutoMergeLockPolicyInput,
): boolean {
  const hasWriteScope =
    input.snapshot !== undefined || input.authorizedWrites !== undefined;
  if (!hasWriteScope) {
    return false;
  }
  const authorizedWrites =
    input.authorizedWrites ?? input.snapshot?.authorizedWrites;
  return authorizedWrites === undefined || !authorizedWrites.includes("merge_pr");
}

function buildAutoMergeLockPolicyDecision(params: {
  readonly lockoutReasons: readonly string[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly missingMergeAuthorization: boolean;
}): AutoMergeLockPolicyDecision {
  if (params.lockoutReasons.length > 0) {
    return {
      allowAutoMerge: false,
      effectiveLandingMode: "candidate_pr_only",
      routeToHumanQueue: true,
      autoMergeLockedOut: true,
      lockoutReasons: params.lockoutReasons,
      missingAutoMergePrerequisites: params.missingAutoMergePrerequisites,
      missingMergeAuthorization: params.missingMergeAuthorization,
      reason: params.lockoutReasons.join("; "),
    };
  }
  return {
    allowAutoMerge: true,
    effectiveLandingMode: "full_auto",
    routeToHumanQueue: false,
    autoMergeLockedOut: false,
    lockoutReasons: [],
    missingAutoMergePrerequisites: [],
    missingMergeAuthorization: false,
    reason:
      "All unattended auto-merge prerequisites are verified; full_auto landing is permitted.",
  };
}

export function evaluateAutoMergeLockPolicy(
  input: AutoMergeLockPolicyInput,
): AutoMergeLockPolicyDecision {
  const requestedMode =
    input.requestedMode ?? input.snapshot?.executionMode ?? "candidate_pr_only";
  const missingAutoMergePrerequisites =
    collectMissingAutoMergePrerequisites(input);
  const missingMergeAuthorization = isMergeAuthorizationMissing(input);
  const lockoutReasons = collectLockoutReasons({
    requestedMode,
    missingAutoMergePrerequisites,
    missingMergeAuthorization,
  });
  return buildAutoMergeLockPolicyDecision({
    lockoutReasons,
    missingAutoMergePrerequisites,
    missingMergeAuthorization,
  });
}
