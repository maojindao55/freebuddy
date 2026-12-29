import { pickMessage } from "../stores/entityFields";
import { yearMemoryInstructions, type YearReview } from "./yearReview";
import { PHRASE_LIMIT } from "./yearSummary";

// The device supplies counters only. The AI reviews history under its existing permissions.
export function evaluationPrompt(report: YearReview): string {
  const facts = [
    `${report.year} 年，活跃 ${report.days} 天，最长连续 ${report.longestStreak} 天`,
    `${report.conversations} 个会话，${report.messages} 条用户消息，最多一天发了 ${report.peakCount} 条`,
    `凌晨活跃 ${report.earlyDays} 天，有 ${report.partners} 种可识别的 AI 搭档`,
    `1 至 12 月每月活跃天数为 ${report.months.join("、")}`
  ];
  return `回望${report.year}年，如果只用一个汉字概括你眼里的我，你会选哪个字？再写一句短句，让我一看就知道为什么是这个字。

${yearMemoryInstructions(report.year)}只在本会话回复，不另存文件或分享。
像写一封给我的年终信那样，先想想我反复提起的事，比较前后做法的变化。挑一个最能代表我的转折、坚持或小动作，让字和短句说同一件事。用第二人称，写得自然、具体，避免套话、口号和空泛的赞美。
以下是这台电脑上所选年份截至 ${report.through} 的未归档会话统计，供你参考。只有在缺少可用记忆时，才单凭这些数字写出可见的协作节奏。
${facts.join("。")}。

这句话会印在可分享的海报上。不要引用聊天原文，不写人名、联系方式、项目名、文件名、地点、数字或其他隐私。省略查找过程、分析、标题和落款。
只回复两行纯文本。第一行只有一个汉字。第二行用「」括住一句中文短句，建议 8 至 16 字，含标点最多 ${PHRASE_LIMIT} 字。`;
}

export function validInscription(word: string, phrase: string) {
  return typeof word === "string" && /^[\u3400-\u4dbf\u4e00-\u9fff]$/.test(word) &&
    typeof phrase === "string" && Array.from(phrase).length <= PHRASE_LIMIT &&
    (phrase.match(/[\u3400-\u4dbf\u4e00-\u9fff]/g)?.length ?? 0) >= 2 &&
    /^(?:AI|[\u3400-\u4dbf\u4e00-\u9fff，。！？、…—‘’“”「」 ])+$/.test(phrase);
}

export function evaluationFromReply(items: unknown[], conversationId: string, runId: string, finished = false) {
  if (!conversationId || !runId) return null;
  for (const item of items) {
    const message = pickMessage(item);
    if (!message || message.role !== "assistant" || message.conversationId !== conversationId ||
      message.runId !== runId || message.truncated || message.content.length > 128) continue;
    const lines = message.content.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length !== 2) continue;
    const word = /^(?:\*\*|「|『|“|【)?([\u3400-\u4dbf\u4e00-\u9fff])(?:\*\*|」|』|”|】)?[。！]?$/.exec(lines[0])?.[1];
    if (!word) continue;
    // After reconnect an in-progress message may already be persisted. Require a closing mark.
    const quoted = /^(?:「(.+)」|“(.+)”|"(.+)")([。！？]?)$/.exec(lines[1]);
    if (!quoted && (!finished || /^[「“"]|[」”"]$/.test(lines[1]))) continue;
    const phrase = quoted ? (quoted[1] ?? quoted[2] ?? quoted[3]).trim() + quoted[4] : lines[1];
    // Do not print links, IDs, markup or process notes from an unexpected reply.
    if (validInscription(word, phrase)) return { word, phrase };
  }
  return null;
}
