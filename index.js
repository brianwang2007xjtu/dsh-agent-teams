/**
 * dsh-agent-teams — agent teams for the DeepSeek Harness.
 *
 * Registers a model-facing `team` tool that fans one objective out to a set of
 * role-specialized subagents (run in parallel through `ctx.subagents`), then
 * optionally runs a final integration subagent that synthesizes the members'
 * findings into one coherent report.
 *
 * This is a plain Cordis plugin: `apply` mounts the tool on `ctx.tools` once
 * the configured subagent provider is available. It is intentionally a
 * one-shot, foreground orchestration seam — the single `subagent` tool remains
 * for one-off delegation and `workflow` for scripted fan-out; `team` exists for
 * role-based parallel collaboration with a synthesized result.
 *
 * @module dsh-agent-teams
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";

/** Cordis plugin name. */
export const name = "agent-teams";

/** Required services: the tool registry and the subagent seam. */
export const inject = ["tools", "subagents"];

/** Plugin configuration schema. */
export const Config = z.object({
  /** Subagent provider to use (e.g. `spawn`). */
  provider: z.string().default("spawn"),
  /** Model-facing tool name. */
  toolName: z.string().default("team"),
  /** Run a final integration subagent to synthesize member outputs. */
  synthesize: z.boolean().default(true),
  /** Maximum number of team members per call. */
  maxMembers: z.natural().default(8),
});

/** Stop-reason → human-readable status for one settled member run. */
function stopReasonStatus(stopReason) {
  switch (stopReason) {
    case "completed": return "completed";
    case "aborted": return "aborted";
    case "error": return "error";
    case "max-tokens": return "max-tokens";
    case "refusal": return "refusal";
    default: return String(stopReason);
  }
}

/** Extract the concatenated text from a subagent result's content blocks. */
function textOf(blocks) {
  return (blocks ?? [])
    .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
}

/**
 * Settle one published subagent run: await its result, capture the terminal
 * text (including partial output on non-completed stops), then dispose.
 * Member-level failures are surfaced as a status rather than thrown, so one
 * failing member does not discard the rest of the team's work.
 * @returns {Promise<{ status: string, text: string }>}
 */
async function settleMember(run) {
  let result;
  try {
    result = await run.result;
  } catch (error) {
    try { await run.dispose(); } catch {}
    return { status: "error", text: `[member failed: ${String(error)}]` };
  }
  const status = stopReasonStatus(result.stopReason);
  const text = textOf(result.output);
  try { await run.dispose(); } catch {}
  if (status !== "completed" && text.length === 0) {
    return { status, text: `[member ended abnormally: ${status}]` };
  }
  return { status, text };
}

/** Build the standalone prompt delivered to one team member subagent. */
function memberPrompt(member, task) {
  return [
    "You are one member of an agent team working toward a shared objective.",
    "",
    `Team objective:\n${task}`,
    "",
    `Your role on the team: ${member.role}`,
    "",
    `Your instructions for your part:\n${member.instructions}`,
    "",
    "Work on your part independently and thoroughly. Report your findings, work product, and any open questions as plain text; do not try to control the other members."
  ].join("\n");
}

/** Build the prompt for the optional integration pass. */
function synthesisPrompt(task, members) {
  const lines = members.map((m) => `## ${m.role} (${m.status})\n${m.text || "(no output)"}`);
  return [
    "You are the team lead. The members below have each completed their part of a shared objective.",
    "",
    `Team objective:\n${task}`,
    "",
    ...lines,
    "",
    "Integrate their work into ONE coherent, decision-ready report for the requester. Resolve contradictions, deduplicate overlaps, and highlight anything still unresolved. Do not do new work beyond synthesis."
  ].join("\n");
}

/**
 * Mount the `team` tool on `ctx.tools`.
 * @param {import("@deepseek-ai/cordis").Context} ctx
 * @param {import("@deepseek-ai/schemastery").Infer<typeof Config>} config
 */
export function apply(ctx, config) {
  let disposeTool;

  const mount = () => {
    disposeTool = ctx.tools.register(defineTool({
      name: config.toolName,
      description:
        "Assemble a team of role-specialized agents to work on one objective in parallel, then (by default) integrate their results into a single report. " +
        "Use this for a task that cleanly decomposes into distinct roles or workstreams that can run independently and be merged. " +
        "Each member is a fresh agent with its own context and only sees the team objective plus its own role instructions; it cannot see the other members' work. " +
        "You receive the synthesized report, not the members' intermediate steps.",
      parameters: {
        task: {
          type: "string",
          required: true,
          description: "The complete team objective — clear, self-contained, and written so each member can work without the surrounding conversation."
        },
        members: {
          type: "array",
          required: true,
          description: "The team members. Give each a distinct role and specific, non-overlapping instructions.",
          items: {
            type: "object",
            additionalProperties: false,
            properties: {
              role: {
                type: "string",
                required: true,
                description: "Short role name for this member (e.g. \"researcher\", \"reviewer\")."
              },
              instructions: {
                type: "string",
                required: true,
                description: "What this member must produce, including scope boundaries so members do not duplicate each other."
              }
            }
          }
        }
      },
      output: {
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            members: {
              type: "array",
              required: true,
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  role: { type: "string", required: true },
                  status: { type: "string", required: true },
                  summary: { type: "string", required: true }
                }
              }
            },
            report: { type: "string", required: true }
          }
        },
        render: (_args, value) => [{
          type: "text",
          text: value.report
        }]
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent;
        if (!parent) throw new Error("team tool requires a calling agent (exec.agent was undefined)");

        const members = args.members;
        if (!Array.isArray(members) || members.length === 0) {
          throw new Error("team requires at least one member");
        }
        if (members.length > config.maxMembers) {
          throw new Error(`team supports at most ${config.maxMembers} members (got ${members.length})`);
        }

        // 1. Fan out to every member in parallel. Each run shares the caller signal.
        const runs = await Promise.all(members.map((member) =>
          ctx.subagents.start(config.provider, {
            label: member.role,
            prompt: [{ type: "text", text: memberPrompt(member, args.task) }],
            parent,
            signal: exec.signal
          })
        ));

        // 2. Settle every member, preserving partial output and one member's failure
        //    as the aggregate failure surface.
        const settled = await Promise.all(runs.map((run) => settleMember(run)));
        const memberResults = members.map((member, i) => ({
          role: member.role,
          status: settled[i].status,
          text: settled[i].text
        }));

        // 3. Optional integration pass.
        let report;
        if (config.synthesize) {
          const leadRun = await ctx.subagents.start(config.provider, {
            label: "team-lead",
            prompt: [{ type: "text", text: synthesisPrompt(args.task, memberResults) }],
            parent,
            signal: exec.signal
          });
          const lead = await settleMember(leadRun);
          report = lead.status === "completed"
            ? lead.text
            : `[integration ${lead.status}]\n${lead.text}`;
        } else {
          report = memberResults
            .map((m) => `## ${m.role} (${m.status})\n${m.text || "(no output)"}`)
            .join("\n\n");
        }

        return {
          members: memberResults.map((m) => ({
            role: m.role,
            status: m.status,
            summary: m.text.length > 600 ? `${m.text.slice(0, 599)}…` : m.text
          })),
          report
        };
      }
    }));
  };

  ctx.on("subagent/provider-added", (provider) => {
    if (provider.name === config.provider && disposeTool === void 0) mount();
  });
  ctx.on("subagent/provider-removed", (name) => {
    if (name !== config.provider || disposeTool === void 0) return;
    disposeTool();
    disposeTool = void 0;
  });

  const present = ctx.subagents.getProvider(config.provider);
  if (present !== void 0) mount();
  else ctx.logger.info(`agent-teams: subagent provider "${config.provider}" not registered yet; the "${config.toolName}" tool will mount when it appears`);
}
