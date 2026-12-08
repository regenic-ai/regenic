import { localeFromLanguage, type Locale } from "./locale.ts";

/** Names an extension page can show for the two interface languages. */
export interface ExtensionNavLabels {
  en?: string;
  zh?: string;
}

export interface ExtensionPageNav {
  id: string;
  label: string;
  labels?: ExtensionNavLabels;
}

function extensionNavText(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Fold a manifest `nav_labels` map into `en` and `zh`.
 * Exact `en` / `zh` keys win over regional tags such as `en-US` and `zh-CN`.
 * A blank exact key does not block a usable regional tag. The first regional tag wins.
 */
export function readExtensionNavLabels(raw: unknown): ExtensionNavLabels | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const labels: ExtensionNavLabels = {};
  const exact = new Set<Locale>();
  for (const [key, value] of Object.entries(raw)) {
    const locale = localeFromLanguage(key);
    if (!locale || exact.has(locale)) continue;
    const text = extensionNavText(value);
    if (!text) continue;
    const tag = key.trim().toLowerCase().replace(/_/g, "-");
    if (tag === locale) {
      labels[locale] = text;
      exact.add(locale);
      continue;
    }
    if (!labels[locale]) labels[locale] = text;
  }
  return labels.en || labels.zh ? labels : undefined;
}

/** Sidebar name: current language, then the default label, then the other language. */
export function extensionNavLabel(
  fallback: unknown,
  labels: ExtensionNavLabels | undefined,
  locale: Locale,
): string {
  const current = extensionNavText(labels?.[locale]);
  if (current) return current;
  const fallbackText = extensionNavText(fallback);
  if (fallbackText) return fallbackText;
  return extensionNavText(locale === "zh" ? labels?.en : labels?.zh);
}

/** One navigation entry, or nothing when the page has no id or no name to show. */
export function extensionPageNav(page: unknown): ExtensionPageNav | undefined {
  if (!page || typeof page !== "object" || Array.isArray(page)) return undefined;
  const record = page as { id?: unknown; nav_label?: unknown; nav_labels?: unknown };
  if (typeof record.id !== "string" || record.id.trim() === "") return undefined;
  const label = extensionNavText(record.nav_label);
  const labels = readExtensionNavLabels(record.nav_labels);
  if (!extensionNavLabel(label, labels, "en")) return undefined;
  return { id: record.id, label, ...(labels ? { labels } : {}) };
}
