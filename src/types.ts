export interface Target {
  id: string;
  upstream: string;
  package?: string;
  dependent?: string;
  branch?: string;
  /** npm script names to run in the dependent repo. Detected when omitted. */
  checks?: string[];
  keywords: string[];
  lookbackDays: number;
}

export type Mode = "scheduled" | "adhoc";

export interface Mention {
  key: string;
  type: "issue" | "pull request" | "comment" | "discussion";
  title: string;
  url: string;
  author: string;
  updatedAt: string;
  keywords: string[];
  snippet: string;
  /** A longer excerpt, for the AI summary. */
  context?: string;
}

export interface ApiChange {
  kind: "removed" | "changed";
  name: string;
  entries: string[];
  details: string[];
}

export interface ApiDiff {
  changes: ApiChange[];
  added: number;
  contract: string[];
  removedEntries: string[];
}

export interface Usage {
  entry: string;
  /** Imported name, or "*" for namespace and dynamic imports. */
  name: string;
  file: string;
  line: number;
}

export interface NoteHit {
  version: string;
  line: string;
  url: string;
}

export interface VerifyRequest {
  index: number;
  package: string;
  dependent: string;
  sha: string;
  baseline: string;
  candidate: string;
  checks: string[];
}

export interface CheckResult {
  name: string;
  baseline: "pass" | "fail";
  candidate: "pass" | "fail";
  /** Tail of the candidate output when it fails. */
  output?: string;
}

export interface VerifyResult {
  checks: CheckResult[];
  peerConflict: boolean;
  error?: string;
}

export interface ReleaseScan {
  package: string;
  baseline: string;
  candidate: string;
  publishedAt?: string;
  versions: string[];
  upToDate: boolean;
  sha?: string;
  api?: ApiDiff;
  usages: Usage[];
  notes: NoteHit[];
  /** Full release notes, for the AI summary. */
  noteBodies?: { version: string; text: string }[];
  versionsWithoutNotes: string[];
  semverBreaking: boolean;
  outsidePeerRange?: string;
  verify?: VerifyRequest;
  /** Set when this exact combination was already evaluated. */
  cached?: VerdictRecord;
}

export interface TargetScan {
  target: Target;
  mentions: Mention[];
  checkpoint?: string;
  release?: ReleaseScan;
  errors: string[];
}

export interface Scan {
  mode: Mode;
  requestId?: string;
  notify: boolean;
  startedAt: string;
  targets: TargetScan[];
}

/** Written by a model from untrusted text: escape it, and never base a decision on it. */
export interface AiSummary {
  summary: string;
  nextStep?: string;
  /** Notes on mentions, by mention key. */
  mentions: Record<string, string>;
}

export type Verdict = "breaking" | "suspect" | "clean" | "unknown";

export interface VerdictRecord {
  package: string;
  baseline: string;
  candidate: string;
  sha?: string;
  verdict: Verdict;
  reasons: string[];
  at: string;
}

export interface TargetState {
  checkpoint?: string;
  seen: Record<string, { keywords: string[]; at: string }>;
  verdicts: VerdictRecord[];
}

export interface State {
  version: 1;
  targets: Record<string, TargetState>;
}
