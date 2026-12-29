import { YEAR_AGENT_IDS, type YearAgentId, type YearAgentStats } from "../protocol/remote.generated";

const labels: Record<YearAgentId, string> = {
  codex: "Codex", claude: "Claude Code", antigravity: "Antigravity", opencode: "OpenCode",
  cursor: "Cursor", kimi: "Kimi", qoder: "Qoder", comate: "Comate", codebuddy: "CodeBuddy",
  grok: "Grok", gemini: "Gemini", deepseek: "DeepSeek", zcode: "ZCode", cline: "Cline",
  devin: "Devin", pi: "Pi"
};

const modelIcons: Record<string, string> = {
  GPT: "openai", o1: "openai", o3: "openai", o4: "openai", Claude: "claude", Gemini: "gemini",
  DeepSeek: "deepseek", Kimi: "kimi", Grok: "grok", Qwen: "qwen", GLM: "glm", MiniMax: "minimax",
  Mistral: "mistral", Codestral: "mistral", Llama: "meta"
};

function modelIcon(name: string) {
  const brand = name.split(/[- ]/)[0];
  return Object.prototype.hasOwnProperty.call(modelIcons, brand) ? modelIcons[brand] : undefined;
}

function publicModel(name: unknown): name is string {
  return typeof name === "string" && name.length <= 48 && !!modelIcon(name) &&
    /^[A-Za-z0-9][A-Za-z0-9 .-]+$/.test(name);
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

// Project only the public fields that this page understands. The extension
// is optional so an older desktop can still supply the original calendar.
export function checkedAgentStats(stats: YearAgentStats, conversations: number, lastMonth: number): YearAgentStats {
  const invalid = () => new Error("invalid annual Agent statistics");
  if (!stats || !Array.isArray(stats.agents) || !stats.agents.length || stats.agents.length > YEAR_AGENT_IDS.length) {
    throw invalid();
  }
  const totals = new Map<YearAgentId, number>();
  const agents = stats.agents.map(row => {
    if (!row || !YEAR_AGENT_IDS.includes(row.id) || totals.has(row.id) ||
        !Array.isArray(row.months) || row.months.length !== 12) throw invalid();
    const months = [...row.months];
    const turns = sum(months);
    if (!months.every((n, i) => count(n) && (i <= lastMonth || !n)) || !count(turns) || !turns) throw invalid();
    totals.set(row.id, turns);
    return { id: row.id, months };
  });
  const { sharedConversations, identifiedTurns, favoriteModel: model, favoritePair: pair } = stats;
  const total = sum([...totals.values()]);
  if (!conversations || !count(total) || !count(sharedConversations) || sharedConversations > conversations ||
      sharedConversations * 2 > total || (agents.length === 1 && sharedConversations) ||
      !count(identifiedTurns) || identifiedTurns > total || !!identifiedTurns !== !!model) throw invalid();
  const result: YearAgentStats = { agents, sharedConversations, identifiedTurns };
  if (model) {
    if (!count(model.turns) || !model.turns || !Array.isArray(model.names) || !model.names.length ||
        !model.names.every(publicModel) || new Set(model.names).size !== model.names.length ||
        model.names.length * model.turns > identifiedTurns) throw invalid();
    result.favoriteModel = { names: [...model.names], turns: model.turns };
  }
  if (pair) {
    if (!model || !totals.has(pair.id) || !publicModel(pair.model) || !count(pair.turns) || !pair.turns ||
        pair.turns > Math.min(model.turns, totals.get(pair.id)!) ||
        (pair.turns === model.turns && !model.names.includes(pair.model))) throw invalid();
    result.favoritePair = { id: pair.id, model: pair.model, turns: pair.turns };
  }
  return result;
}

function icon(key: string) { return "/assets/agents/" + key + ".png"; }

export function yearLineup(stats: YearAgentStats) {
  const agents = stats.agents.map(({ id, months }) => ({
    id, name: labels[id], src: icon(id === "comate" ? "wenxin" : id), turns: sum(months), months
  })).sort((a, b) => b.turns - a.turns || YEAR_AGENT_IDS.indexOf(a.id) - YEAR_AGENT_IDS.indexOf(b.id));
  const turns = sum(agents.map(row => row.turns));
  const leaders = agents.filter(row => row.turns === agents[0].turns);
  const monthly = Array.from({ length: 12 }, (_, i) => {
    const high = Math.max(...agents.map(a => a.months[i]));
    const winners = high ? agents.filter(a => a.months[i] === high) : [];
    return { month: i + 1, turns: high, names: winners.map(a => a.name).join("、"),
      icons: winners.map(a => ({ name: a.name, src: a.src })) };
  });
  const { favoriteModel: model, favoritePair: pair, sharedConversations, identifiedTurns } = stats;
  const badge = agents.length >= 8 ? "AI 收藏家" : sharedConversations >= 3 ? "协作指挥官"
    : turns >= 10 && leaders[0].turns / turns >= 0.8 ? "专一主义者" : "我的 AI 搭档";
  return {
    agents: agents.map(agent => ({
      ...agent,
      leading: monthly.filter(m => m.icons.some(w => w.src === agent.src))
        .map(m => m.month + (m.icons.length > 1 ? "月并列" : "月")).join("、")
    })),
    turns, leaders, monthly, sharedConversations, identifiedTurns, badge,
    models: model ? model.names.map(name => ({ name, src: icon(modelIcon(name)!), turns: model.turns })) : [],
    modelNames: model?.names.join("、") ?? "",
    pair: pair ? { agent: labels[pair.id], model: pair.model, turns: pair.turns } : null
  };
}

export type YearLineup = ReturnType<typeof yearLineup>;
