export type StaticCheckRule =
  | "esm-value-cycle"
  | "domain-root-import"
  | "unsafe-ts-escape"
  | "dead-export"
  | "test-reads-src";

export interface StaticDiagnostic {
  readonly rule: StaticCheckRule;
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

export interface StaticCheckResult {
  readonly ok: boolean;
  readonly diagnostics: readonly StaticDiagnostic[];
}

export type TokenKind =
  | "ident"
  | "string"
  | "number"
  | "punct"
  | "regex"
  | "template";

export interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly line: number;
}

export interface CommentToken {
  readonly text: string;
  readonly line: number;
}

export interface LexResult {
  readonly tokens: readonly Token[];
  readonly comments: readonly CommentToken[];
}

export interface ParsedFile {
  readonly relPath: string;
  readonly absPath: string;
  readonly lex: LexResult;
}

export interface ModuleSpec {
  readonly kind: "import" | "export";
  readonly specifier: string;
  readonly line: number;
  readonly isTypeOnly: boolean;
}
