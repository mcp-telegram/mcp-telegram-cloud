// Editorial guides are translated independently of the 20-locale interface.
export const guideLocales = ["en", "ru"] as const;
export type GuideLocale = (typeof guideLocales)[number];
export function isGuideLocale(locale: string): locale is GuideLocale {
  return guideLocales.some((code) => code === locale);
}

export const guideSlugs = [
  "search-telegram-messages",
  "telegram-mcp-comparison",
  "transcribe-telegram-voice-messages",
] as const;
export type GuideSlug = (typeof guideSlugs)[number];

export function isGuideSlug(slug: string): slug is GuideSlug {
  return guideSlugs.some((name) => name === slug);
}

export function guidePath(slug: GuideSlug) {
  return `/guides/${slug}` as const;
}
