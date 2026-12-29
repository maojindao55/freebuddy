import type { WechatApi } from "../platform/wechatApi";
import { isRemoteId } from "../protocol/remote.generated";
import { validInscription } from "./yearButler";
import { checkedYearReview, type YearReview } from "./yearReview";

const STORAGE_KEY = "freebuddy.remote.yearReviews.v1";
const MAX_REVIEWS = 12;
type Storage = Pick<WechatApi, "getStorageSync" | "setStorageSync" | "removeStorageSync">;

// Keep the original aggregate, never the editable poster. The letter stays on the desktop.
interface SavedSummary {
  report: YearReview;
  word: string;
  phrase: string;
}

export interface SavedLetter {
  id: string;
  runId: string;
  agentId: string;
}

interface SavedReview {
  host: string;
  year: number;
  summary?: SavedSummary;
  letter?: SavedLetter;
}

function checkedSummary(year: number, saved: SavedSummary): SavedSummary | undefined {
  try {
    const { report, word, phrase } = saved;
    if (report.year !== year || !report.messages || typeof report.through !== "string" ||
      !/^\d{2}\.\d{2}$/.test(report.through)) return;
    const [month, day] = report.through.split(".").map(Number);
    const checked = checkedYearReview(report, new Date(year, month - 1, day));
    if (checked.year !== year || checked.through !== report.through) return;
    if ((word !== "" || phrase !== "") && !validInscription(word, phrase)) return;
    return { report: checked, word, phrase };
  } catch {
    return;
  }
}

function checkedReview(value: SavedReview): SavedReview | null {
  if (!value || !isRemoteId(value.host) || !Number.isInteger(value.year) || value.year < 1000 || value.year > 9999) return null;
  const { host, year, summary, letter } = value;
  const result: SavedReview = { host, year };
  if (summary) result.summary = checkedSummary(year, summary);
  if (letter && isRemoteId(letter.id) && isRemoteId(letter.runId) && isRemoteId(letter.agentId)) {
    result.letter = { id: letter.id, runId: letter.runId, agentId: letter.agentId };
  }
  return result.summary || result.letter ? result : null;
}

export function createYearReviewHistory(storage?: Storage) {
  let records: SavedReview[] | undefined;

  function read(): SavedReview[] {
    if (records) return records;
    records = [];
    try {
      const raw = storage?.getStorageSync(STORAGE_KEY);
      const parsed = typeof raw === "string" ? JSON.parse(raw) : null;
      if (Array.isArray(parsed)) {
        for (const value of parsed.slice(0, MAX_REVIEWS)) {
          const review = checkedReview(value);
          if (review) records.push(review);
        }
      }
    } catch { /* Storage is optional. A damaged cache must not prevent generation. */ }
    return records;
  }

  function write(next: SavedReview[]) {
    records = next.slice(0, MAX_REVIEWS);
    try {
      if (records.length) storage?.setStorageSync(STORAGE_KEY, JSON.stringify(records));
      else storage?.removeStorageSync(STORAGE_KEY);
    } catch { /* Retain the in-memory copy when the device is out of space. */ }
  }

  function get(host: string, year: number) {
    return read().find(item => item.host === host && item.year === year);
  }

  function save(host: string, year: number, patch: Pick<SavedReview, "summary" | "letter">) {
    const previous = get(host, year);
    const next = checkedReview({ ...previous, host, year, ...patch });
    if (next) write([next, ...read().filter(item => item !== previous)]);
  }

  return {
    get,
    saveSummary(host: string, report: YearReview, inscription?: { word: string; phrase: string }) {
      // A failed or pending rewrite must not replace a completed inscription.
      if (!inscription && get(host, report.year)?.summary?.word) return;
      save(host, report.year, { summary: { report, word: inscription?.word ?? "", phrase: inscription?.phrase ?? "" } });
    },
    saveLetter(host: string, year: number, letter: SavedLetter) {
      save(host, year, { letter });
    },
    clearHostCache(host: string) {
      write(read().filter(item => item.host !== host));
    },
    clearAll() {
      write([]);
    }
  };
}

export type YearReviewHistory = ReturnType<typeof createYearReviewHistory>;
