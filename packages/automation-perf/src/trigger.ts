import { measureSamples, type LatencyStats, type SampleOptions } from "@regenic/bench-kit";
import { openOrUpdateWorkItem, selectRecipeForSubject } from "@regenic/domain";
import { recipeCorpus } from "./fixtures";

const NOW = "2026-09-21T00:00:00.000Z";

export interface TriggerMeasurement {
  recipes: number;
  subjects: number;
  trigger: LatencyStats;
  opened: number;
  control_opened: number;
  match_ms: number;
  open_ms: number;
}

export async function measureTrigger(
  recipeCount: number,
  subjectCount: number,
  options: SampleOptions,
): Promise<TriggerMeasurement> {
  const corpus = recipeCorpus(recipeCount, subjectCount);
  const trigger = await measureSamples(
    () => openAll(corpus.recipes, corpus.subjects),
    options,
  );
  const control = await measureSamples(
    () => openAll(corpus.control, corpus.subjects),
    options,
  );
  return {
    recipes: recipeCount,
    subjects: subjectCount,
    trigger: trigger.latency,
    opened: trigger.last.opened,
    control_opened: control.last.opened,
    match_ms: Number(trigger.last.match_ms.toFixed(3)),
    open_ms: Number(trigger.last.open_ms.toFixed(3)),
  };
}

function openAll(
  recipes: Parameters<typeof selectRecipeForSubject>[0],
  subjects: Parameters<typeof selectRecipeForSubject>[1][],
): { opened: number; match_ms: number; open_ms: number } {
  let opened = 0;
  let match_ms = 0;
  let open_ms = 0;
  for (let index = 0; index < subjects.length; index += 1) {
    const itemSubject = subjects[index]!;
    let started = performance.now();
    const recipe = selectRecipeForSubject(recipes, itemSubject);
    match_ms += performance.now() - started;
    started = performance.now();
    const item = openOrUpdateWorkItem({
      org_id: "automation-perf",
      subject: itemSubject,
      recipe,
      head_event_id: `event-${index}`,
      now: NOW,
    });
    open_ms += performance.now() - started;
    if (item) opened += 1;
  }
  return { opened, match_ms, open_ms };
}
