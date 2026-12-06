import type { KanshanSession } from "./events.ts";

export interface DeskUnlock {
  id: "succulent" | "mech_keyboard" | "zhihu_mug" | "crystal_globe" | "arctic_crown";
  label: string;
  requiredXp: number;
}

export const DESK_UNLOCKS: DeskUnlock[] = [
  { id: "succulent", label: "工位多肉", requiredXp: 40 },
  { id: "zhihu_mug", label: "蓝标马克杯", requiredXp: 120 },
  { id: "mech_keyboard", label: "客制化键盘", requiredXp: 260 },
  { id: "crystal_globe", label: "北极地球仪", requiredXp: 520 },
  { id: "arctic_crown", label: "盐选荣誉徽章", requiredXp: 900 },
];

export interface ProgressionSummary {
  totalTokens: number;
  completedTasks: number;
  rescuedErrors: number;
  xp: number;
  level: number;
  rankTitle: string;
  nextLevelXp: number;
  levelProgress: number;
  coffeeBeansEarned: number;
  coffeeBeansAvailable: number;
  unlockedItems: DeskUnlock["id"][];
}

const RANKS: Array<{ minXp: number; level: number; title: string }> = [
  { minXp: 0, level: 1, title: "实习小看山" },
  { minXp: 100, level: 2, title: "工位研究员" },
  { minXp: 280, level: 3, title: "高赞答主" },
  { minXp: 560, level: 4, title: "盐选架构师" },
  { minXp: 960, level: 5, title: "北极首席看山" },
];

export function computeProgression(
  sessions: KanshanSession[],
  coffeeSpent = 0,
): ProgressionSummary {
  const totalTokens = sessions.reduce((sum, s) => sum + Math.max(0, s.tokensUsed), 0);
  const completedTasks = sessions.reduce((sum, s) => sum + Math.max(0, s.completedTasks), 0);
  const rescuedErrors = sessions.reduce((sum, s) => sum + Math.max(0, s.rescuedErrors), 0);

  // Simple, gratifying token + outcome progression
  const xp = Math.floor(totalTokens / 400) + completedTasks * 30 + rescuedErrors * 20;
  const coffeeBeansEarned = 3 + Math.floor(totalTokens / 1500) + completedTasks * 4;
  const coffeeBeansAvailable = Math.max(0, coffeeBeansEarned - coffeeSpent);

  let currentRank = RANKS[0];
  let nextRank = RANKS[1];
  for (let i = 0; i < RANKS.length; i++) {
    if (xp >= RANKS[i].minXp) {
      currentRank = RANKS[i];
      nextRank = RANKS[i + 1] ?? {
        minXp: RANKS[i].minXp + 500,
        level: RANKS[i].level + 1,
        title: RANKS[i].title,
      };
    }
  }

  const span = Math.max(1, nextRank.minXp - currentRank.minXp);
  const levelProgress = Math.min(1, Math.max(0, (xp - currentRank.minXp) / span));

  const unlockedItems = DESK_UNLOCKS.filter((u) => xp >= u.requiredXp).map((u) => u.id);

  return {
    totalTokens,
    completedTasks,
    rescuedErrors,
    xp,
    level: currentRank.level,
    rankTitle: currentRank.title,
    nextLevelXp: nextRank.minXp,
    levelProgress,
    coffeeBeansEarned,
    coffeeBeansAvailable,
    unlockedItems,
  };
}

export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}k`;
  return String(Math.max(0, Math.round(tokens)));
}
