import { useEffect, useId, type ReactNode } from "react";
import { CloseIcon } from "./Icons";

export function Dialog({
  title,
  children,
  actions,
  onClose,
  closeLabel,
  dismissible = true,
  wide = false,
}: {
  title: string;
  children: ReactNode;
  actions?: ReactNode;
  onClose?: () => void;
  closeLabel: string;
  dismissible?: boolean;
  wide?: boolean;
}) {
  const titleId = useId();
  const canClose = Boolean(onClose) && dismissible;

  useEffect(() => {
    if (!canClose || !onClose) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canClose, onClose]);

  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (canClose && onClose && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className={`dialog${wide ? " dialog-wide" : ""}${actions ? " has-actions" : ""}${canClose ? " has-close" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
      >
        <header className="dialog-head">
          <h2 id={titleId}>{title}</h2>
          {canClose && onClose ? (
            <button type="button" className="dialog-close" aria-label={closeLabel} onClick={onClose}>
              <CloseIcon />
            </button>
          ) : null}
        </header>
        <div className="dialog-body">{children}</div>
        {actions ? <footer className="dialog-actions">{actions}</footer> : null}
      </div>
    </div>
  );
}
