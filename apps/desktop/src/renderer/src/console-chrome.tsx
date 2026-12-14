import { useEffect, useRef, useState, type ReactNode } from "react";
import { chipLabel } from "./format";
import { useLocale } from "./LocaleContext";
import {
  ConnectIcon,
  ConnectedAppsHint,
  ExtensionIcon,
  FlowIcon,
  InboxIcon,
  SearchIcon,
  SettingsIcon,
  SidebarIcon,
} from "./Icons";
import { statusSummary, type ShellStatus, type ShellStatusRow } from "./shell-status";
import {
  ColumnResizeHandle,
  SIDEBAR_MIN,
} from "./ColumnResize";
import type { NavId } from "./types";

const MAC = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
const MOD = MAC ? "⌘" : "Ctrl+";

export const NAV_SHORTCUTS: Partial<Record<string, NavId>> = {
  "1": "inbox",
  "2": "recipes",
  "3": "plugins",
  ",": "settings",
};

function StatusRows({ rows, className }: { rows: ShellStatusRow[]; className: string }) {
  if (rows.length === 0) return null;
  return (
    <dl className={className}>
      {rows.map((row) => (
        <div key={row.label} className={row.tone ? `tone-${row.tone}` : undefined}>
          <dt>{row.label}</dt>
          <dd title={row.mono ? row.value : undefined}>
            {row.mono ? <code>{row.value}</code> : row.value}
          </dd>
        </div>
      ))}
    </dl>
  );
}

function NavItem({
  label,
  icon,
  active,
  collapsed,
  shortcut,
  badge,
  hint,
  onClick,
}: {
  label: string;
  icon: ReactNode;
  active: boolean;
  collapsed: boolean;
  shortcut?: string;
  badge?: number;
  hint?: ReactNode;
  onClick: () => void;
}) {
  const tip = shortcut ? `${label}  ${MOD}${shortcut}` : label;
  return (
    <button
      type="button"
      className={`nav-item${active ? " active" : ""}`}
      aria-label={label}
      aria-current={active ? "page" : undefined}
      title={collapsed ? tip : undefined}
      onClick={onClick}
    >
      <span className="nav-icon">{icon}</span>
      <span className="nav-label">{label}</span>
      {hint}
      {badge ? <span className="nav-badge">{badge > 99 ? "99+" : badge}</span> : null}
    </button>
  );
}

function StatusMenu({
  status,
  collapsed,
  active,
  embeddedPageActive,
  onOpenStatus,
  onOpenConnections,
}: {
  status: ShellStatus;
  collapsed: boolean;
  active: boolean;
  embeddedPageActive: boolean;
  onOpenStatus: () => void;
  onOpenConnections: () => void;
}) {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);
  const summary = statusSummary(status, t);
  const attentionRows = status.rows.filter((row) => row.tone).slice(0, 4);
  return (
    <div className="status-menu" ref={rootRef}>
      <button
        type="button"
        className={`nav-item status-trigger tone-${status.tone}${open || active ? " active" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t("shell.status.title")}
        title={collapsed ? summary : undefined}
        onClick={() => {
          if (embeddedPageActive) {
            setOpen(false);
            onOpenStatus();
            return;
          }
          setOpen((value) => !value);
        }}
      >
        <span className="nav-icon">
          <span className="status-dot" />
        </span>
        <span className="nav-label">{summary}</span>
        {status.alerts.length > 0 ? (
          <span className="nav-badge risk">{status.alerts.length}</span>
        ) : null}
      </button>
      {open ? (
        <div className="status-pop" role="dialog" aria-label={t("shell.status.title")}>
          <div className={`status-pop-head tone-${status.tone}`}>
            <span className="status-dot" />
            <strong>{t("chrome.kernel", { state: chipLabel(status.chip, t) })}</strong>
          </div>
          <StatusRows rows={attentionRows} className="status-pop-rows" />
          {status.errors.length > 0 || status.hints.length > 0 ? (
            <div className="status-pop-notes">
              {status.errors.map((text) => (
                <p key={text} className="action-error">{text}</p>
              ))}
              {status.hints.map((text) => (
                <p key={text} className="action-hint">{text}</p>
              ))}
            </div>
          ) : null}
          {status.alerts.length > 0 ? (
            <ul className="status-pop-alerts">
              {status.alerts.map((alert) => (
                <li key={`${alert.installationId ?? alert.name}:${alert.message}`}>
                  <strong>{alert.name}</strong>
                  <span>{alert.message}</span>
                  {alert.hint ? <span className="muted">{alert.hint}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
          {status.meta.length > 0 ? (
            <details className="status-pop-meta">
              <summary>{t("shell.status.details")}</summary>
              <StatusRows rows={status.meta} className="status-pop-rows" />
            </details>
          ) : null}
          <div className="status-pop-actions">
            {status.alerts.length > 0 ? (
              <button
                type="button"
                className="ghost"
                onClick={() => {
                  setOpen(false);
                  onOpenConnections();
                }}
              >
                {t("shell.status.openConnections")}
              </button>
            ) : null}
            <button
              type="button"
              className="primary"
              onClick={() => {
                setOpen(false);
                onOpenStatus();
              }}
            >
              {t("shell.status.openStatus")}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function Sidebar({
  nav: selected,
  collapsed,
  width,
  workCount,
  status,
  embeddedPageActive = false,
  onNav,
  onReviewConnections,
  onSearch,
  onToggle,
  onWidth,
  onResizeDrag,
  resizeMax,
  extensions = [],
}: {
  nav: NavId;
  collapsed: boolean;
  width: number;
  workCount: number;
  status: ShellStatus;
  embeddedPageActive?: boolean;
  onNav: (nav: NavId) => void;
  onReviewConnections?: () => void;
  onSearch: () => void;
  onToggle: () => void;
  onWidth: (width: number) => void;
  onResizeDrag: (dragging: boolean) => void;
  resizeMax: () => number;
  extensions?: Array<{ key: string; label: string; active: boolean; onClick: () => void }>;
}) {
  const { t } = useLocale();
  const toggleLabel = collapsed ? t("shell.expand") : t("shell.collapse");
  const nav: NavId | null = extensions.some((item) => item.active) ? null : selected;
  return (
    <nav className={`sidebar${collapsed ? " collapsed" : ""}`} aria-label={t("shell.nav")}>
      <div className="sidebar-head">
        <span className="sidebar-traffic" aria-hidden="true" />
        <button
          type="button"
          className="sidebar-toggle"
          aria-label={toggleLabel}
          title={`${toggleLabel}  ${MOD}\\`}
          onClick={onToggle}
        >
          <SidebarIcon />
        </button>
      </div>
      <button
        type="button"
        className={`sidebar-search${nav === "search" ? " active" : ""}`}
        aria-label={t("nav.search")}
        aria-current={nav === "search" ? "page" : undefined}
        title={collapsed ? `${t("nav.search")}  ${MOD}K` : undefined}
        onClick={onSearch}
      >
        <SearchIcon />
        <span className="nav-label">{t("shell.searchPlaceholder")}</span>
        <kbd>{MOD}K</kbd>
      </button>
      <div className="sidebar-group">
        <NavItem
          label={t("nav.inbox")}
          icon={<InboxIcon />}
          active={nav === "inbox"}
          collapsed={collapsed}
          shortcut="1"
          badge={workCount}
          onClick={() => onNav("inbox")}
        />
        <NavItem
          label={t("nav.recipes")}
          icon={<FlowIcon />}
          active={nav === "recipes"}
          collapsed={collapsed}
          shortcut="2"
          onClick={() => onNav("recipes")}
        />
        <NavItem
          label={t("nav.market")}
          icon={<ConnectIcon />}
          hint={<ConnectedAppsHint />}
          active={nav === "plugins" || nav === "engine"}
          collapsed={collapsed}
          shortcut="3"
          onClick={() => onNav("plugins")}
        />
        {extensions.map((item) => (
          <NavItem
            key={item.key}
            label={item.label}
            icon={<ExtensionIcon />}
            active={item.active}
            collapsed={collapsed}
            onClick={item.onClick}
          />
        ))}
      </div>
      <div className="sidebar-foot">
        <StatusMenu
          status={status}
          collapsed={collapsed}
          active={nav === "status"}
          embeddedPageActive={embeddedPageActive}
          onOpenStatus={() => onNav("status")}
          onOpenConnections={onReviewConnections ?? (() => onNav("plugins"))}
        />
        <NavItem
          label={t("nav.settings")}
          icon={<SettingsIcon />}
          active={nav === "settings"}
          collapsed={collapsed}
          shortcut=","
          onClick={() => onNav("settings")}
        />
      </div>
      {collapsed ? null : (
        <ColumnResizeHandle
          label={t("shell.resizeSidebar")}
          width={width}
          min={SIDEBAR_MIN}
          max={resizeMax}
          onWidth={onWidth}
          onDragChange={onResizeDrag}
        />
      )}
    </nav>
  );
}
