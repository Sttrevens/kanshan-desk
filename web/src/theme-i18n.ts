import type { ThemePack } from "../../packages/shared/src/index.ts";
import type { Lang } from "./copy.ts";

const EN_THEME_OVERRIDES: Record<
  string,
  {
    name: string;
    tagline: string;
    wallScreenTitle: string;
    breakItemLabel: string;
    copyMap: ThemePack["copyMap"];
    pokeLines: string[];
  }
> = {
  "office-zhihu": {
    name: "Zhihu Modern Office",
    tagline: "Sunlit oak studio with agent workstations and a live Zhihu Hot List wall screen",
    wallScreenTitle: "Zhihu Live Hot List",
    breakItemLabel: "Offer coffee",
    copyMap: {
      idle: "Taking a coffee break",
      working: "Typing at the desk",
      thinking: "Reading docs",
      tool: "Running commands",
      needs_action: "Waiting for approval",
      error: "Hit an error, checking Zhihu",
      complete: "Finished this turn",
    },
    pokeLines: [
      "Ears perked up and tidied the sticky notes on the desk.",
      "Glanced at the Zhihu Hot List on the wall and jotted down a note.",
      "Stretched briefly and nudged the keyboard closer.",
      "Took a sip of coffee and kept watching the terminal output.",
    ],
  },
  "rpg-arctic": {
    name: "Arctic Knowledge Camp",
    tagline: "Hot-swap theme: every session is a Liu Kanshan expedition party beneath a bounty board",
    wallScreenTitle: "Arctic Bounty Board",
    breakItemLabel: "Offer cocoa",
    copyMap: {
      idle: "Resting by the campfire",
      working: "Forging gear at camp",
      thinking: "Charting the polar map",
      tool: "Casting tool commands",
      needs_action: "Lit a signal flare",
      error: "Caught in fog, consulting Zhida",
      complete: "Planted the flag and logged loot",
    },
    pokeLines: [
      "Tightened the expedition scarf and raised the lantern.",
      "Checked the bounty board and packed rations for the next run.",
      "Tapped the wooden map table to mark the next sector.",
    ],
  },
  "ramen-kyoto": {
    name: "Kyoto Late-Night Ramen",
    tagline: "Hot-swap theme: paper lanterns, copper broth counter, and a chalkboard Zhihu board",
    wallScreenTitle: "Tonight's Hot List",
    breakItemLabel: "Add chashu",
    copyMap: {
      idle: "Wiping bowls at the counter",
      working: "Cooking at full flame",
      thinking: "Tasting the broth balance",
      tool: "Prepping ingredients to order",
      needs_action: "Checking spice level with you",
      error: "Pan smoked, checking Zhihu notes",
      complete: "Served hot at the counter",
    },
    pokeLines: [
      "Adjusted the headband and added another ladle of broth.",
      "Checked tonight's Zhihu board for fresh counter topics.",
      "Stacked the warm bowls and watched the order ticket.",
    ],
  },
  "starship-bridge": {
    name: "Polaris Orbital Bridge",
    tagline: "Hot-swap theme: retro-futurist ceramic consoles, viewport stars, and holographic hot board",
    wallScreenTitle: "Orbital Hot Chart",
    breakItemLabel: "Energy bar",
    copyMap: {
      idle: "Watching nebula drift",
      working: "Calibrating drive output",
      thinking: "Plotting orbital course",
      tool: "Running exterior arm sequence",
      needs_action: "Awaiting captain clearance",
      error: "Bay alert, querying Earth archive",
      complete: "Reached target orbit",
    },
    pokeLines: [
      "Tapped the visor twice as the gravity indicator blinked green.",
      "Logged a fresh Zhihu signal from the bridge main screen.",
      "Checked the horizon arc and steadied the console mug.",
    ],
  },
};

const EN_STYLE_FALLBACKS: Record<
  ThemePack["proceduralStyle"],
  {
    tagline: string;
    wallScreenTitle: string;
    breakItemLabel: string;
    copyMap: ThemePack["copyMap"];
    pokeLines: string[];
  }
> = {
  office: EN_THEME_OVERRIDES["office-zhihu"],
  arctic_camp: EN_THEME_OVERRIDES["rpg-arctic"],
  ramen_shop: EN_THEME_OVERRIDES["ramen-kyoto"],
  starship: EN_THEME_OVERRIDES["starship-bridge"],
  bookstore: {
    tagline: "Walnut shelves, warm desk lamp, and a wall Zhihu reading board",
    wallScreenTitle: "Study Hot List Board",
    breakItemLabel: "Refill black tea",
    copyMap: {
      idle: "Browsing catalog by the shelves",
      working: "Annotating manuscripts under the lamp",
      thinking: "Adjusting glasses to cross-check notes",
      tool: "Searching citations and index cards",
      needs_action: "Closed the book waiting for your call",
      error: "Hit a tricky reference, checking Zhihu",
      complete: "Shelved the finished chapter",
    },
    pokeLines: [
      "Pushed up round glasses and turned to the bookmarked page.",
      "Copied a hot-list thread onto an index card for later review.",
    ],
  },
  garden: {
    tagline: "Sunlit glasshouse, timber plant racks, and a wall Zhihu feed window",
    wallScreenTitle: "Greenhouse Hot List Window",
    breakItemLabel: "Pour floral tea",
    copyMap: {
      idle: "Watering succulents on the sill",
      working: "Sorting botanical notes at the wood bench",
      thinking: "Logging sunlight readings",
      tool: "Trimming stems and checking humidity",
      needs_action: "Holding the trowel waiting for your nod",
      error: "Wilting leaves, checking Zhihu care notes",
      complete: "New shoots spotted, closing the logbook",
    },
    pokeLines: [
      "Shook the leaf sprout on top and checked the rosemary.",
      "Glanced at the greenhouse hot-list window and tucked a bookmark.",
    ],
  },
};

function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
  return Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

export function localizeTheme(theme: ThemePack, lang: Lang): ThemePack {
  if (lang === "zh") return theme;
  const exact = ownGet(EN_THEME_OVERRIDES, theme.id);
  if (exact) {
    return {
      ...theme,
      name: exact.name,
      tagline: exact.tagline,
      zones: { ...theme.zones, wallScreenTitle: exact.wallScreenTitle },
      character: { ...theme.character, breakItemLabel: exact.breakItemLabel },
      copyMap: exact.copyMap,
      pokeLines: exact.pokeLines,
    };
  }
  const byStyle = ownGet(EN_STYLE_FALLBACKS, theme.proceduralStyle) ?? EN_STYLE_FALLBACKS.office;
  // Translate custom theme fields entry-by-entry so authored English entries and style-specific copy survive intact,
  // while strictly guarding typeof === "string" so legacy persisted non-coercible objects never crash rendering (F4/F14)
  const localizeField = (val: unknown, fallback: string): string => {
    if (typeof val !== "string" || !val.trim()) return fallback;
    return /[\u4e00-\u9fff]/.test(val) ? fallback : val;
  };
  const cm = (theme.copyMap && typeof theme.copyMap === "object"
    ? theme.copyMap
    : {}) as Partial<Record<keyof ThemePack["copyMap"], unknown>>;
  const localizedCopyMap: ThemePack["copyMap"] = {
    idle: localizeField(cm.idle, byStyle.copyMap.idle),
    working: localizeField(cm.working, byStyle.copyMap.working),
    thinking: localizeField(cm.thinking, byStyle.copyMap.thinking),
    tool: localizeField(cm.tool, byStyle.copyMap.tool),
    needs_action: localizeField(cm.needs_action, byStyle.copyMap.needs_action),
    error: localizeField(cm.error, byStyle.copyMap.error),
    complete: localizeField(cm.complete, byStyle.copyMap.complete),
  };
  const localizedPokeLines =
    Array.isArray(theme.pokeLines) && theme.pokeLines.length > 0
      ? theme.pokeLines.map((line, idx) =>
          localizeField(line, byStyle.pokeLines[idx % byStyle.pokeLines.length]),
        )
      : byStyle.pokeLines;
  return {
    ...theme,
    tagline: localizeField(theme.tagline, byStyle.tagline),
    zones: {
      ...theme.zones,
      wallScreenTitle: localizeField(theme.zones?.wallScreenTitle, byStyle.wallScreenTitle),
    },
    character: {
      ...theme.character,
      breakItemLabel: localizeField(theme.character?.breakItemLabel, byStyle.breakItemLabel),
    },
    copyMap: localizedCopyMap,
    pokeLines: localizedPokeLines,
  };
}
