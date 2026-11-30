export type DependencyMode = "full" | "degraded" | "observe";

export interface DependencySnapshot {
  readonly plugins: readonly string[];
  readonly mcpServers: readonly string[];
  readonly missing: readonly string[];
  readonly mode: DependencyMode;
  readonly checkedAt: number;
}

export interface DependencyCheckerOptions {
  readonly listPlugins?: () => Promise<unknown>;
  readonly listMcpServers?: () => Promise<unknown>;
  readonly requiredPlugins?: readonly string[];
  readonly optionalPlugins?: readonly string[];
  readonly optionalMcp?: readonly string[];
  readonly now?: () => number;
}

function normalize(name: string): string {
  let clean = name.trim().toLowerCase();
  // Strip a trailing version or git spec, but keep a leading npm scope.
  const versionAt = clean.indexOf("@", clean.startsWith("@") ? 1 : 0);
  if (versionAt !== -1) clean = clean.slice(0, versionAt);
  clean = clean.replace(/^(opencode\.|local\.)/, "").replace(/^@?[^/]+\//, "");
  if (clean === "home-memory" || clean === "opencode-mem") return "mem";
  if (clean === "server-sequential-thinking") return "sequential-thinking";
  return clean;
}

export function namesFrom(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(namesFrom);
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of ["data", "servers", "plugins"]) {
      if (record[key] !== undefined) return namesFrom(record[key]);
    }
    if (typeof record.id === "string") return [record.id];
    if (typeof record.name === "string") return [record.name];
  }
  return [];
}

async function safeList(list?: () => Promise<unknown>): Promise<string[]> {
  if (!list) return [];
  try {
    return namesFrom(await list()).map(normalize).filter((name) => name.length > 0);
  } catch {
    return [];
  }
}

export class DependencyChecker {
  private readonly options: DependencyCheckerOptions;
  private current: DependencySnapshot;

  constructor(options: DependencyCheckerOptions) {
    this.options = options;
    this.current = {
      plugins: [],
      mcpServers: [],
      missing: [],
      mode: "degraded",
      checkedAt: options.now?.() ?? Date.now(),
    };
  }

  async refresh(): Promise<DependencySnapshot> {
    const [plugins, mcpServers] = await Promise.all([
      safeList(this.options.listPlugins),
      safeList(this.options.listMcpServers),
    ]);
    const required = (this.options.requiredPlugins ?? []).map(normalize).filter(Boolean);
    const optional = [
      ...(this.options.optionalPlugins ?? []),
      ...(this.options.optionalMcp ?? []),
    ].map(normalize).filter(Boolean);
    const known = new Set([...plugins, ...mcpServers]);
    const missing = [...required, ...optional].filter((name) => !known.has(name));
    const mode: DependencyMode = required.some((name) => !known.has(name))
      ? "observe"
      : plugins.length > 0 || mcpServers.length > 0 ? "full" : "degraded";
    this.current = {
      plugins,
      mcpServers,
      missing,
      mode,
      checkedAt: this.options.now?.() ?? Date.now(),
    };
    return this.current;
  }

  get snapshot(): DependencySnapshot {
    return this.current;
  }

  isAvailable(name: string): boolean {
    return this.current.plugins.includes(normalize(name)) || this.current.mcpServers.includes(normalize(name));
  }

  isDegraded(): boolean {
    return this.current.mode !== "full";
  }
}
