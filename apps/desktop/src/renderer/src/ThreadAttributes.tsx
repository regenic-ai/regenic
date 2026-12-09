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
  }, [threadId, locale]);

  if (!panel || panel.fields.length === 0) return null;
  return (
    <dl className="thread-attributes" aria-label={t("thread.attributes")}>
      {panel.fields.map((field) => (
        <div
          key={field.key}
          className={`thread-attribute${field.type === "text" ? " is-text" : ""}`}
        >
          <dt>{field.label}</dt>
          <dd className={field.known_option ? undefined : "is-unknown"} title={field.display}>
            {field.display}
          </dd>
        </div>
      ))}
    </dl>
  );
}
