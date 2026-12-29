import { useEffect, useState } from "react";
import { openAttachmentFile } from "./attachment-actions";
import {
  activityGroupSeconds,
  activityGroupSummary,
  activityKind,
  activityStepHint,
  activityStepLabel,
} from "./agent-transcript";
import { formatChatTime } from "./format";
import { ChevronIcon } from "./Icons";
import { useLocale } from "./LocaleContext";
import {
  activityFactDetail,
  activitySourceFile,
} from "./message-view";
import type { InboxViewItem } from "./types";

export function ThreadActivityGroup({
  items,
  findEventId,
}: {
  items: InboxViewItem[];
  findEventId?: string | null;
}) {
  const { t } = useLocale();
  const found = Boolean(
    findEventId && items.some((item) => item.event.id === findEventId),
  );
  const [open, setOpen] = useState(found);
  useEffect(() => {
    if (found) {
      setOpen(true);
    }
  }, [found]);
  const summary = activityGroupSummary(items);
  const preview = summary.tools.slice(0, 2).join("、");
  const extra = summary.tools.length > 2 ? t("thread.activityMore") : "";
  const title =
    summary.toolCount > 0
      ? t("thread.activityLog")
      : t("thread.activityThought");
  const seconds = activityGroupSeconds(items);
  const detail = [
    preview ? `${preview}${extra}` : "",
    summary.toolCount > 0
      ? t("thread.activitySteps", { count: summary.toolCount })
      : summary.thoughtCount > 1
        ? t("thread.activityThoughts", { count: summary.thoughtCount })
        : "",
    seconds >= 60
      ? t("thread.activityMinutes", { count: Math.round(seconds / 60) })
      : seconds > 0
        ? t("thread.activitySeconds", { count: seconds })
        : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const steps = items.filter((item) => activityKind(item) !== "quiet");

  return (
    <div className={`thread-activity-group${open ? " is-open" : ""}`}>
      <button
        type="button"
        className="thread-activity-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <span className="thread-activity-caret" aria-hidden="true">
          <ChevronIcon />
        </span>
        <span className="thread-activity-title">{title}</span>
        {detail ? <span className="thread-activity-preview">{detail}</span> : null}
      </button>
      {open ? (
        <ol className="thread-activity-steps">
          {steps.map((item) => (
            <ActivityStep
              key={item.event.id}
              item={item}
              current={item.event.id === findEventId}
              only={steps.length === 1}
            />
          ))}
          {summary.quietCount > 0 ? (
            <li className="thread-activity-quiet">
              {t("thread.activityQuiet", { count: summary.quietCount })}
            </li>
          ) : null}
        </ol>
      ) : null}
    </div>
  );
}

function ActivityStep({
  item,
  current,
  only,
}: {
  item: InboxViewItem;
  current: boolean;
  only: boolean;
}) {
  const { t } = useLocale();
  const kind = activityKind(item);
  const [expanded, setExpanded] = useState(only || current);
  const thoughtText = kind === "thought" ? item.body_text?.trim() : undefined;
  if (thoughtText) {
    return (
      <li
        className={`thread-activity-step is-thought${current ? " is-current" : ""}`}
        title={formatChatTime(item.event.occurred_at)}
      >
        <div className="thread-activity-thought">{thoughtText}</div>
      </li>
    );
  }
  const label =
    kind === "thought"
      ? t("thread.activityThought")
      : kind === "result"
        ? t("thread.activityResult")
        : activityStepLabel(item);
  const hint = activityStepHint(item);
  const detail = activityFactDetail(item);
  const sourceFile = activitySourceFile(item);
  const expandable = Boolean(detail || sourceFile);
  const body = (
    <>
      <span className="thread-activity-step-label">{label}</span>
      {hint ? <span className="thread-activity-step-hint">{hint}</span> : null}
    </>
  );
  return (
    <li
      className={`thread-activity-step is-${kind}${current ? " is-current" : ""}`}
      title={formatChatTime(item.event.occurred_at)}
    >
      {expandable ? (
        <details
          open={expanded}
          onToggle={(event) => setExpanded(event.currentTarget.open)}
        >
          <summary>{body}</summary>
          {detail ? <pre className="chat-activity-detail">{detail}</pre> : null}
          {sourceFile ? (
            <button
              type="button"
              className="chat-activity-file"
              onClick={() => {
                void openAttachmentFile(item.event.id, sourceFile);
              }}
            >
              {t("thread.openSourceFile")}
            </button>
          ) : null}
        </details>
      ) : (
        <div className="thread-activity-step-line">{body}</div>
      )}
    </li>
  );
}
