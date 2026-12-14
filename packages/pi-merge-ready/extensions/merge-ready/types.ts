export type MergeReadyState = 'ready' | 'blocked' | 'pending' | 'unknown';

export type PullRequestLifecycle = 'open' | 'merged' | 'closed';

export type MergeReadyCurrentBranchTarget = {
  mode: 'current_branch';
  owner?: string;
  repo?: string;
  branch?: string;
};

export type MergeReadyUrlTarget = {
  mode: 'url';
  url: string;
  owner: string;
  repo: string;
  prNumber: number;
};

export type MergeReadyTarget = MergeReadyCurrentBranchTarget | MergeReadyUrlTarget;

export type MergeReadyBadgeId =
  | 'draft'
  | 'merge_conflicts'
  | 'branch_out_of_date'
  | 'merge_blocked'
  | 'ci_failing'
  | 'changes_requested'
  | 'unresolved_conversations'
  | 'ci_running'
  | 'ci_missing'
  | 'review_pending'
  | 'ready'
  | 'merged'
  | 'closed'
  | 'unknown';

export type MergeReadyRepositoryIdentity = {
  owner: string;
  repo: string;
};

export type MergeReadyPullRequest = {
  lifecycle: PullRequestLifecycle;
  number: number;
  title: string;
  url: string;
  headRefName: string;
  baseRefName: string;
  headRepository?: MergeReadyRepositoryIdentity;
  mergeRoute?: 'stack';
};

export type MergeReadyBooleanSignal = 'yes' | 'no' | 'unknown';

export type MergeReadyChecksSignal = 'passing' | 'failing' | 'running' | 'missing' | 'unknown';

export type MergeReadyCheckDetailStatus = Exclude<MergeReadyChecksSignal, 'passing'>;

export type MergeReadyOpenItemDetail = {
  label: string;
  status?: MergeReadyCheckDetailStatus;
  url?: string;
};

export type MergeReadyCheckDetail = MergeReadyOpenItemDetail & {
  status: MergeReadyCheckDetailStatus;
};

export type MergeReadyCheckDetails = {
  failing: MergeReadyCheckDetail[];
  running: MergeReadyCheckDetail[];
  missing: MergeReadyCheckDetail[];
  unknown: MergeReadyCheckDetail[];
};

export type MergeReadyReviewSignal = 'approved' | 'changes_requested' | 'pending' | 'unknown';

export type MergeReadyConversationRequirementSignal = 'required' | 'optional' | 'unknown';

export type MergeReadyMergeabilitySignal =
  | 'mergeable'
  | 'conflicting'
  | 'behind'
  | 'blocked'
  | 'unknown';

export type MergeReadySignals = {
  draft: boolean;
  mergeability: MergeReadyMergeabilitySignal;
  checks: MergeReadyChecksSignal;
  checkDetails?: MergeReadyCheckDetails;
  review: MergeReadyReviewSignal;
  unresolvedConversations: boolean;
  unresolvedConversationCount?: number;
  unresolvedConversationRequirement: MergeReadyConversationRequirementSignal;
};

export type MergeReadySignalsInput = {
  draft?: boolean;
  mergeability?: MergeReadyMergeabilitySignal;
  checks?: MergeReadyChecksSignal;
  checkDetails?: MergeReadyCheckDetails;
  review?: MergeReadyReviewSignal;
  unresolvedConversations?: boolean;
  unresolvedConversationCount?: number;
  unresolvedConversationRequirement?: MergeReadyConversationRequirementSignal;
};

export const MERGE_READY_REPAIR_GUIDANCE_IDS = [
  'branch_out_of_date',
  'merge_conflicts',
  'ci_failing',
] as const;

export type MergeReadyRepairGuidanceId = (typeof MERGE_READY_REPAIR_GUIDANCE_IDS)[number];

const MERGE_READY_REPAIR_GUIDANCE_ID_SET = new Set<string>(MERGE_READY_REPAIR_GUIDANCE_IDS);

export function isMergeReadyRepairGuidanceId(value: string): value is MergeReadyRepairGuidanceId {
  return MERGE_READY_REPAIR_GUIDANCE_ID_SET.has(value);
}

export const MERGE_READY_OPEN_ITEM_IDS = [
  'no_pull_request',
  'status_ambiguous',
  'merge_conflicts',
  'branch_out_of_date',
  'merge_blocked',
  'draft',
  'ci_failing',
  'changes_requested',
  'unresolved_conversations',
  'ci_running',
  'ci_missing',
  'review_pending',
] as const;

export type MergeReadyOpenItemId = (typeof MERGE_READY_OPEN_ITEM_IDS)[number];

export type MergeReadyRepairGuidanceMap = Partial<Record<MergeReadyRepairGuidanceId, string>>;

export type MergeReadyOpenItem = {
  id: MergeReadyOpenItemId;
  summary: string;
  details?: MergeReadyOpenItemDetail[];
};

export type MergeReadyStatus = {
  state: MergeReadyState;
  target: MergeReadyTarget;
  pr: MergeReadyPullRequest | null;
  summary: string;
  openItems: MergeReadyOpenItem[];
  signals: MergeReadySignals;
  generatedAt: string;
};

export type CreateMergeReadyStatusOptions = {
  generatedAt: string | Date;
  target?: MergeReadyTarget;
  pr?: MergeReadyPullRequest | null;
  hasPr?: boolean;
  forceStatusAmbiguous?: boolean;
  signals?: MergeReadySignalsInput;
  openItems?: MergeReadyOpenItem[];
  summary?: string;
};

export type MergeReadyBadgeContext = Pick<MergeReadyStatus, 'pr' | 'openItems'>;
