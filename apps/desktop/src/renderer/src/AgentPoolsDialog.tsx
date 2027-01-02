import { useEffect, useState } from "react";
import { Dialog } from "./Dialog";
import { useLocale } from "./LocaleContext";
import { previewAgentPool, type AgentPoolPreview, fetchAgentPools, fetchWorkRunDetail, installExecutor, recoverAgentPoolStart, resolveAgentObservation, resolveAgentPoolStart, updateAgentPool, type PoolDirectory, type PoolMember } from "./api";
import type { WorkRunDetail } from "./types";

export function AgentPoolsDialog({ onClose }: { onClose: () => void }) {
  const { t } = useLocale();
  const [data, setData] = useState<PoolDirectory>();
  const [selected, setSelected] = useState("");
  const [name, setName] = useState("");
  const [members, setMembers] = useState<PoolMember[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState<AgentPoolPreview>();
  const [interactive, setInteractive] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [review, setReview] = useState<{ id: string; detail: WorkRunDetail }>();
  const [confirm, setConfirm] = useState<string>();
  const [confirmObservation, setConfirmObservation] = useState<string>();
  const [confirmPending, setConfirmPending] = useState<string>();
  const pool = data?.pools.find(p => p.id === selected);
  const id = selected || name.trim();
  const duplicate = !selected && data?.pools.some(p => p.id === id);
  const valid = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id) && !duplicate &&
    (selected || members.length > 0) && members.length <= 32 &&
    members.every(m => Number.isInteger(m.max_active) && m.max_active > 0 && m.max_active <= 100);
  const choices = new Map(data?.agents.map(a => [a.executor_id, a]));
  for (const m of pool?.members ?? []) {
    if (!choices.has(m.executor_id)) choices.set(m.executor_id, {
      executor_id: m.executor_id, installation_id: m.installation_id, label: t("pool.unavailable"), source: pool!.source,
    });
  }
  const source = pool?.source || choices.get(members[0]?.executor_id)?.source;
  function choose(directory: PoolDirectory, value: string) {
    setName("");
    setSelected(value);
    setPreview(undefined);
    setReview(undefined);
    setConfirm(undefined);
    setConfirmObservation(undefined);
    setConfirmPending(undefined);
    setDirty(false);
    setMembers((directory.pools.find(p => p.id === value)?.members ?? [])
      .map(({ executor_id, max_active, draining }) => ({ executor_id, max_active, draining })));
    setSaved(false);
    setError("");
  }
  useEffect(() => {
    let active = true;
    void fetchAgentPools().then(directory => {
      if (active) {
        setData(directory);
        choose(directory, directory.pools[0]?.id ?? "");
      }
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, []);

  async function plan() {
    setBusy(true);
    setError("");
    setSaved(false);
    setPreview(undefined);
    try { setPreview(await previewAgentPool(selected, interactive)); }
    catch { setError(t("pool.loadError")); }
    finally { setBusy(false); }
  }

  async function run(action?: () => Promise<unknown>, save = false) {
    setBusy(true);
    setPreview(undefined);
    setError("");
    setSaved(false);
    try {
      await action?.();
      const directory = await fetchAgentPools();
      setData(directory);
      if (save || !data) choose(directory, save ? id : directory.pools[0]?.id ?? "");
      setSaved(save);
    } catch (e) {
      setError(e instanceof Error ? e.message : t("pool.saveError"));
    } finally {
      setBusy(false);
    }
  }
  function edit(next: PoolMember[]) {
    setSaved(false);
    setMembers(next);
    setDirty(true);
    setPreview(undefined);
  }
  return <Dialog title={t("pool.title")} onClose={onClose} dismissible={!busy} closeLabel={t("plugins.cancel")} wide
    actions={<>
      <button className="ghost" disabled={busy} onClick={() => void run()}>{t("plugins.refresh")}</button>
      <button className="primary" disabled={busy || !data || !valid}
        onClick={() => void run(() => updateAgentPool(id, members), true)}>{t("connector.save")}</button>
    </>}>
    <p className="muted">{t("pool.rule")}</p>
    {data && <fieldset className="pool-editor" disabled={busy}>
      <div className="inference-fields">
        <label>{t("pool.select")}
          <select value={selected} onChange={e => choose(data, e.target.value)}>
            {data.pools.map(p => <option key={p.id} value={p.id}>{p.id} · {p.members.length}</option>)}
            <option value="">{t("pool.new")}</option>
          </select>
        </label>
        {!selected && <label>{t("pool.name")}
          <input value={name} maxLength={64} placeholder="build-team" onChange={e => setName(e.target.value)} />
        </label>}
      </div>
      {!selected && <small className="muted">{duplicate ? t("pool.duplicate") : t("pool.naming")}</small>}
      {pool && <div className="pool-plan">
        <button className="ghost" disabled={dirty} onClick={() => void plan()}>{t("pool.preview")}</button>
        <label><input type="checkbox" checked={interactive} onChange={e => {
          setInteractive(e.target.checked);
          setPreview(undefined);
        }} /> {t("pool.interactive")}</label>
        {dirty && <small className="muted">{t("pool.saveFirst")}</small>}
        {preview && <span role="status">{preview.selected_executor_id
          ? t("pool.next", { name: choices.get(preview.selected_executor_id)?.label ?? preview.selected_executor_id })
          : t("pool.wait")}</span>}
      </div>}
      <strong>{t("pool.members", { count: members.length })}</strong>
      {!choices.size && !data.unpinned.length && <p>{t("pool.empty")}</p>}
      {[...choices.values()].map(agent => {
        const key = agent.executor_id;
        const member = members.find(m => m.executor_id === key);
        const live = (preview ?? pool)?.members.find(m => m.executor_id === key);
        const patch = (change: Partial<PoolMember>) => edit(members.map(m => m === member ? { ...m, ...change } : m));
        return <div className="pool-row" key={key}>
          <label className="pool-agent">
            <input type="checkbox" checked={!!member} disabled={!member && !!source && agent.source !== source}
              onChange={() => edit(member ? members.filter(m => m !== member) :
                [...members, { executor_id: key, max_active: 1, draining: false }])} />
            <span>{agent.label}<small>{agent.source} · {agent.installation_id.slice(-8)}</small></span>
          </label>
          {live && <div className="pool-health" data-state={live.status}>
            <strong>{t(`pool.${live.status}`)}</strong>
            <small>{t("pool.load", { active: live.active, starting: live.starting, failures: live.failures })}</small>
            {live.observation_pending && <small>{t("pool.observationPending")}</small>}
            {live.observation_guard && (confirmObservation === key ? <div>
              <p>{t("pool.observationWarning")}</p>
              <button type="button" className="ghost" onClick={() => setConfirmObservation(undefined)}>{t("plugins.cancel")}</button>
              <button type="button" onClick={() => {
                setConfirmObservation(undefined);
                void run(() => resolveAgentObservation(selected, key, live.observation_guard!));
              }}>{t("pool.observationConfirmed")}</button>
            </div> : <button type="button" className="ghost" onClick={() => setConfirmObservation(key)}>{t("pool.observationResolve")}</button>)}
            {live.recovery_pending && <small>{t("pool.recoveryPending")}</small>}
            {live.blocking_runs?.map(block => <div key={block.run_id}>
              <small>{t("pool.blockingRun", { id: block.run_id })}</small>
              <button type="button" className="ghost" onClick={() => {
                setConfirm(undefined);
                setBusy(true);
                void fetchWorkRunDetail(block.run_id).then(detail => setReview({ id: block.run_id, detail }))
                  .catch(() => setError(t("pool.runLoadError"))).finally(() => setBusy(false));
              }}>{t("pool.viewRun")}</button>
              {review?.id === block.run_id && <div>
                <small>{t("pool.blockingWork", { id: block.work_item_id })}</small>
                {review.detail.task && <p>{review.detail.task}</p>}
                {review.detail.run.failure_reason && <p>{review.detail.run.failure_reason}</p>}
                {block.can_recover && (confirmPending === block.run_id ? <div>
                  <p>{t("pool.pendingRecoverWarning")}</p>
                  <button type="button" className="ghost" onClick={() => setConfirmPending(undefined)}>{t("plugins.cancel")}</button>
                  <button type="button" onClick={() => {
                    setConfirmPending(undefined);
                    setReview(undefined);
                    void run(() => recoverAgentPoolStart(selected, key, block.run_id, block.run_version));
                  }}>{t("pool.pendingRecoverConfirmed")}</button>
                </div> : <button type="button" className="ghost" onClick={() => setConfirmPending(block.run_id)}>{t("pool.pendingRecover")}</button>)}
                {block.can_resolve && (confirm === block.run_id ? <div>
                  <p>{t("pool.resolveWarning")}</p>
                  <button type="button" className="ghost" onClick={() => setConfirm(undefined)}>{t("plugins.cancel")}</button>
                  <button type="button" onClick={() => {
                    setConfirm(undefined);
                    setReview(undefined);
                    void run(() => resolveAgentPoolStart(selected, key, block.run_id, block.run_version));
                  }}>{t("pool.resolveConfirmed")}</button>
                </div> : <button type="button" className="ghost" onClick={() => setConfirm(block.run_id)}>{t("pool.resolve")}</button>)}
              </div>}
            </div>)}
            {live.retry_at && live.retry_at > Date.now() && <small>{t("pool.retry")} {new Date(live.retry_at).toLocaleString()}</small>}
            {live.observation?.quotas?.map((q, index) => <small key={index}>
              {q.kind} · {q.unlimited ? t("plugins.routingUnlimited") : (q.remaining_decimal ?? q.remaining) != null
                ? [q.remaining_decimal ?? q.remaining, q.unit].join(" ") : q.remaining_percent != null
                  ? q.remaining_percent + "%" : t("plugins.routingQuotaUnknown")}
              {q.scope !== "agent_start" && " · " + t("pool.info")}
            </small>)}
            {live.observation?.authorization === "unknown" && <small>{t("plugins.routingAuthUnknown")}</small>}
          </div>}
          {member && <div className="pool-controls">
            <label>{t("pool.max")} <input type="number" min={1} max={100} value={member.max_active || ""}
              onChange={e => patch({ max_active: Number(e.target.value) })} /></label>
            <label><input type="checkbox" checked={member.draining}
              onChange={e => patch({ draining: e.target.checked })} /> {t("pool.drain")}</label>
            {live && ["credentials", "configuration", "cooldown", "exhausted"].includes(live.status) &&
              <button className="ghost" onClick={() => void run(() => updateAgentPool(selected, { reset: key }))}>{t("pool.reset")}</button>}
          </div>}
        </div>;
      })}
      {data.unpinned.map(agent => <div className="pool-row" key={agent.installation_id}>
        <span>{agent.label}<small>{agent.source} · {agent.installation_id.slice(-8)}</small></span>
        <button className="ghost" onClick={() => void run(() =>
          installExecutor("local_connector", { installation_id: agent.installation_id }))}>{t("pool.bind")}</button>
      </div>)}
      {selected && !members.length && <small>{t("pool.pause")}</small>}
    </fieldset>}
    {error && <p role="alert">{error}</p>}
    {saved && <p role="status">{t("pool.saved")}</p>}
  </Dialog>;
}
