export type SingleRoleName = "Coordinator" | "Researcher" | "Implementer";
export type PanelRoleName = "Reviewer" | "Verifier";
export type RoleName = SingleRoleName | PanelRoleName;

export type KnownAgentCli =
  | "claude"
  | "codex"
  | "gemini"
  | "cursor"
  | "agy"
  | "grok"
  | "kimi"
  | "opencode"
  | "pi";

export type ReasoningBudget =
  | "none"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "auto"
  | "inherit-parent";

export type AfkArgs = "auto" | "inherit-parent" | readonly string[];

export interface ModelTierConfig {
  readonly cli: string;
  readonly model: string;
  readonly reasoningBudget: ReasoningBudget;
  readonly afkArgs: AfkArgs;
  readonly vendor?: string;
  readonly quotaPool?: string;
}

export interface RoleTierPair {
  readonly primary: ModelTierConfig;
  readonly secondary: ModelTierConfig;
}

export interface PanelSeatConfig extends RoleTierPair {
  readonly seatId: string;
}

export interface RolesConfig {
  readonly Coordinator: RoleTierPair;
  readonly Researcher: RoleTierPair;
  readonly Implementer: RoleTierPair;
  readonly Reviewer: readonly PanelSeatConfig[];
  readonly Verifier: readonly PanelSeatConfig[];
}

export type RedLineCategory =
  | "auth_permissions_secrets"
  | "destructive_db_migration"
  | "production_deploy_pipeline"
  | "breaking_external_api"
  | "new_paid_dependency";

export type RedLineEnforcement = "allow" | "require_spec" | "always_human";

export interface RedLinePolicy {
  readonly categoryRules: Readonly<Record<RedLineCategory, RedLineEnforcement>>;
  readonly absoluteProtectedPaths: readonly string[];
  readonly customRules: Readonly<Record<string, RedLineEnforcement>>;
  readonly blockWorkflowChanges: boolean;
}

export interface RedLinePolicyOverride {
  readonly categoryRules?: Readonly<
    Partial<Record<RedLineCategory, RedLineEnforcement>>
  >;
  readonly absoluteProtectedPaths?: readonly string[];
  readonly additionalProtectedPaths?: readonly string[];
  readonly customRules?: Readonly<Record<string, RedLineEnforcement>>;
  readonly blockWorkflowChanges?: boolean;
}

export interface ExecutionConfig {
  readonly maxParallelTickets?: number;
  readonly serializeVerification?: boolean;
}

export interface ResolvedExecutionConfig {
  readonly maxParallelTickets: number;
  readonly serializeVerification: boolean;
}

export interface LinearModeConfig {
  readonly schemaVersion: 1;
  readonly roles: RolesConfig;
  readonly redLine: RedLinePolicy;
  readonly modelAliases: Readonly<Record<string, string>>;
  readonly cliDefaultModels: Readonly<Record<string, string>>;
  readonly execution?: ExecutionConfig;
}

export interface RepoConfigOverride {
  readonly roles?: Readonly<Partial<RolesConfig>>;
  readonly redLine?: RedLinePolicyOverride;
  readonly modelAliases?: Readonly<Record<string, string>>;
  readonly cliDefaultModels?: Readonly<Record<string, string>>;
  readonly execution?: ExecutionConfig;
}

export interface DetectedCli {
  readonly cli: string;
  readonly path: string;
  readonly displayName?: string;
  readonly multiModel?: boolean;
  readonly version?: string;
  readonly vendor?: string;
  readonly defaultModel?: string;
}

export interface ParentSessionContext {
  readonly cli: string;
  readonly model: string;
  readonly vendor?: string;
  readonly quotaPool?: string;
  readonly afkArgs?: readonly string[];
  readonly reasoningBudget?: ReasoningBudget;
}

export interface ValidationIssue {
  readonly path: string;
  readonly message: string;
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly errors: readonly ValidationIssue[] };

export interface RedLineRelaxationViolation {
  readonly rule: string;
  readonly globalValue: string;
  readonly attemptedValue: string;
  readonly message: string;
}

export type SetupWarning =
  | {
      readonly code: "reviewer_fake_heterogeneity";
      readonly tier: "primary" | "secondary";
      readonly effectiveModel: string;
      readonly seatIds: readonly string[];
      readonly message: string;
    }
  | {
      readonly code: "same_vendor_or_quota_pool";
      readonly role: RoleName;
      readonly seatId?: string;
      readonly sharedVendor?: string;
      readonly sharedQuotaPool?: string;
      readonly message: string;
    }
  | {
      readonly code: "cli_not_installed";
      readonly role: RoleName;
      readonly seatId?: string;
      readonly tier: "primary" | "secondary";
      readonly cli: string;
      readonly message: string;
    };

export type MergeConfigResult =
  | {
      readonly ok: true;
      readonly config: LinearModeConfig;
      readonly warnings: readonly SetupWarning[];
    }
  | {
      readonly ok: false;
      readonly reason: "red_line_relaxation_rejected";
      readonly requiresStartupGateConfirmation: true;
      readonly message: string;
      readonly violations: readonly RedLineRelaxationViolation[];
      readonly config: LinearModeConfig;
      readonly warnings: readonly SetupWarning[];
    };

export interface IdempotentWriteResult {
  readonly path: string;
  readonly changed: boolean;
  readonly content: string;
}

export const SUPPORTED_HOSTS = [
  "claude-code",
  "cursor",
  "agent-skills",
] as const;

export type SupportedHost = (typeof SUPPORTED_HOSTS)[number];

export type HostArtifactFormat = "markdown" | "mdc" | "json";

export interface HostAdapterFile {
  readonly host: SupportedHost;
  readonly relativePath: string;
  readonly format: HostArtifactFormat;
  readonly content: string;
}

export interface SyncedHostFile extends IdempotentWriteResult {
  readonly host: SupportedHost;
  readonly relativePath: string;
  readonly format: HostArtifactFormat;
}

export interface SyncHostAdaptersResult {
  readonly hosts: readonly SupportedHost[];
  readonly changed: boolean;
  readonly files: readonly SyncedHostFile[];
}

export type PlaybookKind =
  | "feature"
  | "bug-fix"
  | "refactoring"
  | "perf-issue"
  | "investigation";

export type CircuitBreakerScope = "ticket" | "cli_capability" | "run";

export type AgentLifecycleState =
  | "idle"
  | "working"
  | "blocked"
  | "done"
  | "unknown";

export const TRANSPORT_MODES = ["herdr-patmat", "host-native-subagent"] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

export const NATIVE_HOST_KINDS = [
  "claude-code",
  "cursor",
  "agent-skills",
  "generic",
] as const;
export type NativeHostKind = (typeof NATIVE_HOST_KINDS)[number];

export const CAPABILITY_KEYS = [
  "crossVendorBlindReview",
  "readOnlySandbox",
  "paneHardExhaustionTakeover",
  "independentProcessCancel",
  "worktreeIsolation",
] as const;
export type CapabilityKey = (typeof CAPABILITY_KEYS)[number];

export const AUTO_MERGE_REQUIRED_CAPABILITIES = [
  "crossVendorBlindReview",
  "paneHardExhaustionTakeover",
  "independentProcessCancel",
] as const;
export type AutoMergeRequiredCapability =
  (typeof AUTO_MERGE_REQUIRED_CAPABILITIES)[number];

export const REQUESTED_LANDING_MODES = [
  "full_auto",
  "candidate_pr_only",
] as const;
export type RequestedLandingMode = (typeof REQUESTED_LANDING_MODES)[number];

export interface CliCommandResult {
  readonly found: boolean;
  readonly path?: string;
  readonly version?: string;
}

export interface CliProbe {
  probe(cliName: string): Promise<CliCommandResult> | CliCommandResult;
}

export interface TransportCapabilityMatrix {
  readonly crossVendorBlindReview: boolean;
  readonly readOnlySandbox: boolean;
  readonly paneHardExhaustionTakeover: boolean;
  readonly independentProcessCancel: boolean;
  readonly worktreeIsolation: boolean;
}

export type CapabilityOverrides = Readonly<Partial<TransportCapabilityMatrix>>;

export interface TransportCapabilityContext {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forcedMode?: TransportMode;
  readonly explicitHost?: NativeHostKind;
  readonly capabilityOverrides?: CapabilityOverrides;
}

interface CapabilityMatrixDeclarationBase {
  readonly capabilities: TransportCapabilityMatrix;
  readonly missingCapabilities: readonly CapabilityKey[];
  readonly missingAutoMergePrerequisites: readonly AutoMergeRequiredCapability[];
  readonly startupGateMarkdown: string;
}

export type CapabilityMatrixDeclaration =
  | (CapabilityMatrixDeclarationBase & {
      readonly transportMode: "herdr-patmat";
      readonly host: "herdr";
      readonly degraded: false;
    })
  | (CapabilityMatrixDeclarationBase & {
      readonly transportMode: "host-native-subagent";
      readonly host: NativeHostKind;
      readonly degraded: true;
    });

export const GITHUB_WRITE_TOKEN_ENV_VARS = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_API_TOKEN",
] as const;

export const EXTERNAL_WRITE_OPERATIONS = [
  "create_issue",
  "update_issue",
  "push_branch",
  "create_pr",
  "comment_pr",
  "merge_pr",
  "create_release",
] as const;

export type ExternalWriteOperation =
  (typeof EXTERNAL_WRITE_OPERATIONS)[number];

export interface AutoMergePolicySnapshot {
  readonly executionMode: RequestedLandingMode;
  readonly authorizedWrites: readonly ExternalWriteOperation[];
  readonly capabilityMatrix?: CapabilityMatrixDeclaration;
}
