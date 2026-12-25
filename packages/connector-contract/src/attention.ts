export type PromptPresentation = "choice" | "approval" | "plan_review";

export interface PromptOption {
  label: string;
  description?: string;
  /** Presentation-only. `plan_review` points at the affirmative option. */
  emphasized?: boolean;
}

export interface PromptQuestion {
  /**
   * Reply id from the host. Absent when the host did not give a unique one.
   * Position is not an id, and a repeated id is not a reply address.
   */
  id?: string;
  prompt: string;
  options?: PromptOption[];
  multi_select?: boolean;
  allow_custom?: boolean;
  /** Supporting text shown with this question, such as a reviewed plan. */
  detail?: string;
  /** The host accepts this question left unanswered: empty `selected` and no `custom`. */
  allow_skip?: boolean;
  /** Shown, not submitted. A missing or repeated host id stays on the question. */
  read_only?: boolean;
}

export interface ThreadPrompt {
  prompt_id: string;
  presentation: PromptPresentation;
  title?: string;
  detail?: string;
  questions: PromptQuestion[];
}

export interface PromptAnswerItem {
  id: string;
  selected: string[];
  custom?: string;
}

export interface PromptAnswer {
  prompt_id: string;
  answers: PromptAnswerItem[];
  /**
   * Optional note from the executor (second line / why). Not a selected option.
   * Channels may write this back as a comment. Single-select `custom` still
   * overrides `selected`; this field does not.
   */
  comment?: string;
}

export interface ThreadAttention {
  unread: boolean;
  unread_count?: number;
  mentioned?: boolean;
}

/** Peer read of my outbound. Not the same as my unread of their inbound. */
export type ReceiptState = "sent" | "read";

export interface MessageReceipt {
  state: ReceiptState;
  read_at?: string;
  read_count?: number;
}

export interface AttentionAck {
  last_read_at?: string;
  last_read_external_id?: string;
}

export interface ThreadInboundCursor {
  external_id: string;
  occurred_at: string;
}
