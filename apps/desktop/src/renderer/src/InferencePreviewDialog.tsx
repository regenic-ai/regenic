import { useEffect, useState, type FormEvent } from "react";
import { fetchInferenceOptions, previewInference, type InferenceOption, type InferencePreview } from "./api";
import { Dialog } from "./Dialog";
import { useLocale } from "./LocaleContext";

export function InferencePreviewDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const [options, setOptions] = useState<InferenceOption[]>();
  const [ids, setIds] = useState<string[]>([]);
  const [pin, setPin] = useState("");
  const [paid, setPaid] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [result, setResult] = useState<InferencePreview>();
  useEffect(() => {
    let active = true;
    void fetchInferenceOptions().then(rows => { if (active) setOptions(rows); },
      () => { if (active) setError(true); });
    return () => { active = false; };
  }, []);

  const label = (id: string) => {
    const name = options?.find(item => item.id === id)?.label;
    return options?.some(item => item.id !== id && item.label === name)
      ? name + " · " + id.slice(-8) : name;
  };
  const hasPaid = options?.some(item => item.billing === "paid" && ids.includes(item.id) && (!pin || pin === item.id));
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(false);
    setResult(undefined);
    try {
      setResult(await previewInference({
        ids, pin: pin || undefined, model: String(form.get("model")).trim(),
        requests: Number(form.get("requests")), tokens: Number(form.get("tokens")),
        allow_unknown: form.has("unknown"), allow_paid: Boolean(hasPaid && paid),
        ...(hasPaid && paid ? {
          cost: form.get("cost") ? Number(form.get("cost")) : undefined,
          budget: form.get("budget") ? Number(form.get("budget")) : undefined,
          reserved: Number(form.get("reserved")),
        } : {}),
      }));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }

  return <Dialog title={t("preview.title")} closeLabel={t("plugins.cancel")} onClose={onClose} wide>
    <p className="muted">{t("preview.intro")}</p>
    {error && <p role="alert">{t("preview.error")}</p>}
    {!options && !error && <p>{t("preview.loading")}</p>}
    {options?.length === 0 && <p>{t("preview.empty")}</p>}
    {!!options?.length && <form onSubmit={submit} onChange={() => { setResult(undefined); setError(false); }}>
      <fieldset className="inference-preview" disabled={busy}>
        <legend>{t("preview.options")}</legend>
        {options.map(item => <label key={item.id}>
          <input type="checkbox" checked={ids.includes(item.id)}
            disabled={ids.length >= 8 && !ids.includes(item.id)}
            onChange={e => {
              setIds(e.target.checked ? [...ids, item.id] : ids.filter(id => id !== item.id));
              if (item.id === pin) setPin("");
              if (item.billing === "paid") setPaid(false);
            }} />
          {item.kind === "api" ? "API" : "Agent"} · {label(item.id)}
        </label>)}
        <div className="inference-fields">
          <label>{t("preview.model")}<input name="model" required maxLength={200} defaultValue={options.find(o => o.kind === "api")?.label} /></label>
          <label>{t("preview.pin")}<select value={pin} onChange={e => setPin(e.target.value)}>
            <option value="">{t("preview.rank")}</option>
            {ids.map(id => <option key={id} value={id}>{label(id)}</option>)}
          </select></label>
          <label>{t("preview.requests")}<input name="requests" type="number" min={1} required defaultValue={1} /></label>
          <label>{t("preview.tokens")}<input name="tokens" type="number" min={1} required defaultValue={1000} /></label>
        </div>
        <label><input type="checkbox" name="unknown" /> {t("preview.unknown")}</label>
        {hasPaid && <label><input type="checkbox" checked={paid} onChange={e => setPaid(e.target.checked)} /> {t("preview.paid")}</label>}
        {hasPaid && paid && <div className="inference-fields">
          <label>{t("preview.cost")}<input name="cost" type="number" min={1} /></label>
          <label>{t("preview.budget")}<input name="budget" type="number" min={0} /></label>
          <label>{t("preview.reserved")}<input name="reserved" type="number" min={0} defaultValue={0} required /></label>
        </div>}
        <button className="primary" type="submit" disabled={!ids.length}>{t(busy ? "preview.loading" : "preview.run")}</button>
      </fieldset>
    </form>}
    {result && <section aria-live="polite">
      <strong>{result.decision.account_id
        ? t("preview.selected", { name: label(result.decision.account_id) ?? "" })
        : t(result.decision.reason === "pin_unavailable" ? "preview.unavailable" : "preview.none")}</strong>
      {result.rows.map(row => {
        const status = row.access === "denied" ? "preview.denied" : row.access === "unknown" ? "plugins.routingAuthUnknown"
          : row.billing === "paid" && !paid ? "preview.disabled" : row.budget !== undefined && row.budget !== "available" ? "preview.over"
          : row.availability === "blocked" ? "preview.blocked" : row.availability === "unknown" ? "plugins.routingQuotaUnknown" : "preview.available";
        const estimate = row.estimate;
        const amount = (n: number | null) => n === null ? "?" : Number(n.toPrecision(8));
        return <p key={row.id}>{label(row.id)} · {t(status)}
          {row.access === "allowed" && <span className="muted"> · {t("preview.remaining")} {row.requests === "unlimited" ? t("plugins.routingUnlimited") : row.requests ?? "?"}
            {row.tokens !== undefined && <> · {row.tokens ?? "?"} tokens</>}</span>}
          {estimate && <span className="muted"><br />
            {t("preview.estimate")} {amount(estimate.cost)} {estimate.unit}
            {" · "}{t(estimate.basis === "token" ? "preview.byToken" : estimate.basis === "request"
              ? "preview.byRequest" : estimate.basis === "manual" ? "preview.manual" : "preview.noPrice")}
            {" · "}{t(estimate.observed_budget ? "preview.effective" : "preview.scenario")} {amount(estimate.remaining)} {estimate.unit}
          </span>}
        </p>;
      })}
    </section>}
  </Dialog>;
}
