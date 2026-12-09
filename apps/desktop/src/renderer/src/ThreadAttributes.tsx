import { useEffect, useState } from "react";
import { fetchThreadAttributes, type ThreadAttributePanel } from "./api";
import { useLocale } from "./LocaleContext";

export function ThreadAttributes({ threadId }: { threadId: string }) {
  const { t, locale } = useLocale();
  const [panel, setPanel] = useState<ThreadAttributePanel | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    setPanel(null);
    void fetchThreadAttributes(threadId, controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) setPanel(next);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPanel(null);
      });
    return () => controller.abort();
  }, [threadId]);

  if (!panel || panel.fields.length === 0) return null;
  const when = panel.observed_at ? relativeWhen(panel.observed_at, locale) : "";
  return (
    <section className="thread-attributes" aria-label={t("thread.attributes")}>
      <p className="thread-attributes-meta">
        {when
          ? t("thread.attributesWhen", { source: panel.source_label, when })
          : panel.source_label}
      </p>
      <dl className="thread-attribute-list">
        {panel.fields.map((field) => (
          <div
            key={field.key}
            className={`thread-attribute${field.type === "text" ? " is-text" : ""}`}
          >
            <dt>{field.label}</dt>
            <dd
              className={[
                field.type === "number" ? "is-number" : "",
                field.known_option ? "" : "is-unknown",
              ].filter(Boolean).join(" ")}
            >
              {field.display}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function relativeWhen(iso: string, locale: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return "";
  const seconds = Math.round((then - Date.now()) / 1000);
  const abs = Math.abs(seconds);
  const unit = abs < 60 ? "second"
    : abs < 3600 ? "minute"
      : abs < 86_400 ? "hour"
        : "day";
  const amount = unit === "second" ? seconds
    : unit === "minute" ? Math.round(seconds / 60)
      : unit === "hour" ? Math.round(seconds / 3600)
        : Math.round(seconds / 86_400);
  return new Intl.RelativeTimeFormat(locale === "zh" ? "zh-CN" : "en", {
    numeric: "auto",
  }).format(amount, unit);
}
