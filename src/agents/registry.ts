import type { AgentDefinition, Capability } from "./types.ts";

/**
 * Reusable agent templates, looked up by capability. The orchestrator assembles a task-specific
 * workforce from it; agents are configured instances, never generated code.
 */
export class AgentRegistry {
  private readonly agents = new Map<string, AgentDefinition<any, any>>();

  register(agent: AgentDefinition<any, any>): this {
    if (this.agents.has(agent.name)) throw new Error(`agent ${agent.name} is already registered`);
    this.agents.set(agent.name, agent);
    return this;
  }

  get(name: string): AgentDefinition<any, any> {
    const a = this.agents.get(name);
    if (!a) throw new Error(`no agent named ${name}`);
    return a;
  }

  list(): AgentDefinition<any, any>[] {
    return [...this.agents.values()];
  }

  /** The agent providing a capability; the one with the fewest permissions wins (least privilege). */
  forCapability(cap: Capability): AgentDefinition<any, any> {
    const matches = this.list().filter((a) => a.capabilities.includes(cap));
    if (!matches.length) throw new Error(`no registered agent provides ${cap}`);
    return matches.sort((a, b) => a.permissions.length - b.permissions.length)[0]!;
  }

  /** Assembles the workforce for a set of required capabilities, one agent per role, deduplicated. */
  assemble(required: readonly Capability[]): { capability: Capability; agent: AgentDefinition<any, any> }[] {
    return required.map((capability) => ({ capability, agent: this.forCapability(capability) }));
  }

  /** A serializable description of each agent (for the CLI and dashboard). */
  describe(): Array<Record<string, unknown>> {
    return this.list().map((a) => ({
      name: a.name,
      description: a.description,
      capabilities: a.capabilities,
      tools: a.tools,
      permissions: a.permissions,
      constraints: a.constraints
    }));
  }
}
