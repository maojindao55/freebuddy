import { YEAR_AGENT_IDS, type YearAgentId, type YearAgentStats } from "@freebuddy/protocol/remote";

export function agentFamily(value: string): YearAgentId | "butlerbuddy" | undefined {
  const name = value.toLowerCase().replace(/^cli-/, "");
  if (/^agy-acp(?:[-_]|$)/.test(name)) return "antigravity";
  if (/^dsh-acp(?:[-_]|$)/.test(name)) return "deepseek";
  if (/^butlerbuddy(?:[-_]|$)/.test(name)) return "butlerbuddy";
  return YEAR_AGENT_IDS.find(id => name === id || name.startsWith(id + "-") || name.startsWith(id + "_"));
}

// Public product names only. Never put a raw provider path, account, arbitrary
// profile label, or the conversation's *current* model on the annual poster.
const brands = new Map(Object.entries({
  gpt: "GPT", claude: "Claude", gemini: "Gemini", deepseek: "DeepSeek", kimi: "Kimi", glm: "GLM",
  qwen: "Qwen", grok: "Grok", minimax: "MiniMax", mistral: "Mistral", codestral: "Codestral",
  llama: "Llama", o1: "o1", o3: "o3", o4: "o4"
}));
const variants = new Set([
  "opus", "sonnet", "haiku", "flash", "lite", "pro", "preview", "exp", "turbo", "mini", "nano",
  "max", "plus", "fast", "instant", "thinking", "codex", "coder", "code", "chat", "large", "small",
  "reasoner", "high", "low", "medium", "sol", "luna", "astra"
]);

function publicModel(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 180) return;
  const raw = value.trim().toLowerCase().split("/").pop()!
    .replace(/\[.*$/, "").replace(/_[0-9a-f]{12,}$/, "").replace(/\s+\(.*\)$/, "")
    .replace(/[-_]20\d{6}$/, "").replace(/^(qwen|glm)(?=\d)/, "$1-")
    .replace(/^(claude[-_ ](?:opus|haiku|sonnet)[-_ ]\d)[-_](\d)(?=$|[-_ ])/, "$1.$2");
  const [key, ...tokens] = raw.split(/[-_ ]+/);
  const brand = brands.get(key);
  if (!brand || tokens.length > 5 || (!tokens.length && !/^o\d$/.test(key))) return;
  const words = [brand];
  for (const token of tokens) {
    if (/^[vkrm]?\d{1,3}(?:\.\d{1,2}){0,2}b?$/.test(token)) words.push(token.toUpperCase());
    else if (variants.has(token)) words.push(token[0].toUpperCase() + token.slice(1));
    else return;
  }
  const name = words.join(" ").replace(/^(GPT|GLM) (\d)/, "$1-$2");
  return name.length <= 48 ? name : undefined;
}

/** Only the selected value recorded in this turn counts. An option list is not usage. */
export function recordedModel(stream: string): string | undefined {
  if (!stream.includes('"config-options"')) return;
  let items: unknown;
  try { items = JSON.parse(stream); } catch { return; }
  if (!Array.isArray(items)) return;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item?.kind !== "config-options" || !Array.isArray(item.options)) continue;
    const options: { id?: string; category?: string; currentValue?: unknown; currentLabel?: unknown }[] = item.options;
    const option = options.find(o => o?.id === "model")
      ?? options.find(o => o?.id !== "provider" && o?.category === "model");
    if (!option) continue;
    const value = option.currentValue;
    if (typeof value === "string" && /^(?:auto|automatic|default|unknown|dynamic|recommended)(?:$|[-_ :])/i.test(value.trim())) return;
    return publicModel(value) ?? publicModel(option.currentLabel);
  }
}

export class YearAgentActivity {
  private readonly months = new Map<YearAgentId, number[]>();
  private readonly models = new Map<string, number>();
  private readonly combinations = new Map<YearAgentId, Map<string, number>>();
  private readonly seenTasks = new Set<string>();
  private readonly chats = new Map<string, Set<YearAgentId>>();
  private identified = 0;

  add(chat: string, task: string, id: YearAgentId, month: number, stream: () => string) {
    if (this.seenTasks.has(task)) return;
    this.seenTasks.add(task);
    const counts = this.months.get(id) ?? Array<number>(12).fill(0);
    counts[month]++;
    this.months.set(id, counts);
    const actors = this.chats.get(chat) ?? new Set<YearAgentId>();
    actors.add(id);
    this.chats.set(chat, actors);

    const model = recordedModel(stream());
    if (!model) return;
    this.identified++;
    this.models.set(model, (this.models.get(model) ?? 0) + 1);
    const byModel = this.combinations.get(id) ?? new Map<string, number>();
    byModel.set(model, (byModel.get(model) ?? 0) + 1);
    this.combinations.set(id, byModel);
  }

  summary(): YearAgentStats | undefined {
    if (!this.months.size) return;
    const result: YearAgentStats = {
      agents: Array.from(this.months, ([id, months]) => ({ id, months })),
      sharedConversations: [...this.chats.values()].filter(ids => ids.size > 1).length,
      identifiedTurns: this.identified
    };
    if (this.identified) {
      const turns = Math.max(...this.models.values());
      const names = [...this.models.keys()].filter(name => this.models.get(name) === turns).sort();
      result.favoriteModel = { names, turns };
      const pairs = [...this.combinations].flatMap(([id, byModel]) =>
        Array.from(byModel, ([model, count]) => ({ id, model, turns: count })));
      pairs.sort((a, b) => b.turns - a.turns);
      if (pairs[0].turns !== pairs[1]?.turns) result.favoritePair = pairs[0];
    }
    return result;
  }
}
