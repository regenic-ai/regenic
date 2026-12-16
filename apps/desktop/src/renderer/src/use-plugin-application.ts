import { useCallback, useEffect, useRef, useState } from "react";
import type { PluginApplyOperation } from "../../shared/plugin-apply";
import { applyPluginChanges, currentApiOrigin, fetchPluginState, readPluginApplication } from "./api";
import { startPluginApplication, waitForPluginApplication, type PluginApplyProgress } from "./plugin-apply-flow";

export function usePluginApplication({ activeOperation, onResult }: {
  activeOperation?: PluginApplyOperation | null;
  onResult: (error?: unknown) => void;
}) {
  const [phase, setPhase] = useState<PluginApplyProgress | null>(null);
  const [running, setRunning] = useState(false);
  const session = useRef<AbortController | null>(null);
  const lastWatched = useRef<string | null>(null);
  const result = useRef(onResult);

  useEffect(() => { result.current = onResult; }, [onResult]);
  useEffect(() => () => {
    session.current?.abort();
    session.current = null;
    lastWatched.current = null;
  }, []);

  const run = useCallback(async (
    start: (signal: AbortSignal) => Promise<PluginApplyOperation | undefined>,
  ) => {
    if (session.current) return;
    const controller = new AbortController();
    const { signal } = controller;
    session.current = controller;
    setRunning(true);
    try {
      const operation = await start(signal);
      if (!operation || signal.aborted) return;
      setPhase(operation.phase);
      await waitForPluginApplication({
        operation,
        read: () => readPluginApplication(operation.id, signal),
        progress: setPhase,
        signal,
      });
      lastWatched.current = operation.id;
      if (!signal.aborted) result.current();
    } catch (error) {
      if (!signal.aborted) result.current(error);
    } finally {
      if (session.current === controller) {
        session.current = null;
        setRunning(false);
        setPhase(null);
      }
    }
  }, []);

  useEffect(() => {
    if (activeOperation && lastWatched.current !== activeOperation.id) {
      void run(async () => activeOperation);
    }
  }, [activeOperation, run]);

  function apply(confirm: (ids: string[]) => boolean): Promise<void> {
    return run((signal) => startPluginApplication({
      origin: currentApiOrigin,
      readState: fetchPluginState,
      confirm,
      progress: setPhase,
      submit: applyPluginChanges,
      storage: window.localStorage,
      newKey: () => crypto.randomUUID(),
      signal,
    }));
  }

  return { phase, running, apply };
}
