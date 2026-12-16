/** Executor choice uses declared capabilities. The installation id is only an address. */

export interface ExecutorChoice {
  id: string;
  label: string;
  interactive: boolean;
  steer: boolean;
  continue: boolean;
  cancel: boolean;
  prompts: boolean;
}

export function selectExecutor(
  catalog: readonly ExecutorChoice[],
  preferredId?: string,
): ExecutorChoice | null {
  if (preferredId) {
    return catalog.find((item) => item.id === preferredId && item.interactive) ?? null;
  }
  return catalog.find((item) => item.interactive) ?? null;
}
