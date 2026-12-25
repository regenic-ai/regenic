import { executorLocaleTables } from "./executor-copy";
import {
  handleFromWait,
  prepareLocalAgentStart,
} from "./executor";
import type {
  ExecutorContext,
  ExecutorResumeInput,
  ExecutorRunHandle,
  ExecutorStartInput,
  TaskExecutor,
} from "./executor";
import { parseConversationThread } from "./channel-driver";
import { waitFromAbsentee } from "./job-control";
import type { WorkRun } from "./work";

export function composeSessionStdin(input: {
  prompt?: string;
  evidence_text: string;
}): string {
  const prompt = input.prompt?.trim() ?? "";
  if (!prompt) {
    return input.evidence_text;
  }
  return input.evidence_text.trim() ? [prompt, "", "WORK", input.evidence_text].join("\n") : prompt;
}

/** Absentee session runner. Uses ExecutorContext only; no private HTTP. */
export function createSessionTaskExecutor(meta?: {
  executor_type?: string;
  label?: string;
  description?: string;
  source?: string;
  /** The bound connector exposes structured prompts and accepts answers. */
  prompts?: boolean;
}): TaskExecutor {
  const executorType = meta?.executor_type ?? "session";
  return {
    executor_type: executorType,

    capabilities() {
      return {
        start: true,
        resume: true,
        status: true,
        prompts: meta?.prompts === true,
        steer: true,
        continue: true,
        local_workspace: true,
        wait: true,
      };
    },

    async contextSelfServe(ctx) {
      return Boolean(ctx.writeWorkFiles) && (await ctx.sysoutSupportsMcp?.()) === true;
    },

    locales() {
      return executorLocaleTables;
    },

    catalog() {
      return {
        executor_type: executorType,
        label: meta?.label ? { literal: meta.label } : "session.label",
        description: meta?.description
          ? { literal: meta.description }
          : "session.description",
        source: meta?.source,
        attach: "absentee",
        kind: "local_connector",
        agent: true,
        fields: [],
      };
    },

    async start(input: ExecutorStartInput, ctx: ExecutorContext) {
      const prepared = await prepareLocalAgentStart(input, ctx);
      const prompt = input.task_instruction;
      const evidence_text = prepared.evidence_text;
      const stdin = composeSessionStdin({ prompt, evidence_text });
      const prior = input.continue_thread_id?.trim();
      if (prior) {
        await ctx.writeStdin(parseConversationThread(prior), stdin);
        return {
          external_run_id: prior,
          agent_thread_id: prior,
          status: "running" as const,
        };
      }
      const withTask = (await ctx.sysoutCreateWithTask?.()) === true;
      const thread = await ctx.spawnSysout({
        ...prepared.spawn,
        ...(withTask ? { text: stdin } : {}),
      });
      const sysoutId = `${thread.source}:${thread.target}`;
      if (!withTask) {
        await ctx.writeStdin(thread, stdin);
      }
      return {
        external_run_id: sysoutId,
        agent_thread_id: sysoutId,
        status: "running" as const,
      };
    },

    async resume(input: ExecutorResumeInput, ctx: ExecutorContext) {
      const followUp = input.input?.trim();
      if (followUp) {
        const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
        if (!sysoutId) {
          throw new Error("Session executor cannot take more input");
        }
        await ctx.writeStdin(parseConversationThread(sysoutId), followUp);
      }
      if (input.answer) {
        const sysoutId = input.run.agent_thread_id ?? input.run.external_run_id;
        if (!sysoutId || !ctx.answerPrompt) {
          throw new Error("Session executor cannot answer this prompt");
        }
        const accepted = await ctx.answerPrompt(
          parseConversationThread(sysoutId),
          input.answer,
        );
        if (!accepted.accepted) {
          throw new Error("Session connector rejected the prompt answer");
        }
      }
      const run = input.answer
        ? { ...input.run, prompts: input.run.prompts?.filter((prompt) => prompt.prompt_id !== input.answer?.prompt_id) }
        : input.run;
      const handle = await this.status(run, ctx);
      return input.answer && handle.prompts === undefined
        ? { ...handle, prompts: run.prompts ?? [] }
        : handle;
    },

    async status(
      run: WorkRun,
      ctx: ExecutorContext,
    ): Promise<ExecutorRunHandle> {
      const sysoutId = run.agent_thread_id ?? run.external_run_id;
      if (!sysoutId) {
        throw new Error("Session executor requires a known execution identity");
      }
      let thread;
      try {
        thread = parseConversationThread(sysoutId);
      } catch {
        return {
          external_run_id: sysoutId,
          agent_thread_id: sysoutId,
          status: "failed",
        };
      }
      const prompts = await ctx.listPrompts(thread);
      const transcript = await ctx.readTranscript(sysoutId);
      const handle = handleFromWait(waitFromAbsentee({ prompts, transcript }), {
        external_run_id: sysoutId,
        sysout_id: sysoutId,
      });
      return prompts.length === 0 ? { ...handle, prompts: undefined } : handle;
    },
  };
}

export const sessionTaskExecutor = createSessionTaskExecutor();
