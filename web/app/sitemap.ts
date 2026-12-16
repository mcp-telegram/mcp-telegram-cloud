import type { MetadataRoute } from "next";
import { guideLocales, guidePath, guideSlugs } from "@/lib/guides";
import { defaultLocale, indexableLocales } from "@/lib/locales";
import { canonicalForLocale, languageAlternates } from "@/lib/seo";

/** Sitemap with hreflang alternates for every indexable locale × every page.
 *
 * Tier 3 locales are excluded — they serve EN content at runtime via
 * `i18n/request.ts` fallback, so listing them with hreflang alternates would
 * mislead crawlers. They remain reachable via direct URL.
 *
 * The editorial guides add only their published translations to the 240 base URLs.
 * Default locale (en) is at the un-prefixed URL (`/`), others at `/<locale>/...`. */

const PAGES: { path: string; changeFrequency: MetadataRoute.Sitemap[number]["changeFrequency"]; priority: number }[] = [
  { path: "/", changeFrequency: "monthly", priority: 1 },
  { path: "/docs/quickstart", changeFrequency: "monthly", priority: 0.9 },
  { path: "/docs/quickstart/claude", changeFrequency: "monthly", priority: 0.85 },
  { path: "/docs/quickstart/chatgpt", changeFrequency: "monthly", priority: 0.85 },
  { path: "/docs/oauth", changeFrequency: "monthly", priority: 0.8 },
  { path: "/docs/multi-account", changeFrequency: "monthly", priority: 0.8 },
  { path: "/docs/stories", changeFrequency: "monthly", priority: 0.8 },
  { path: "/docs/uploads", changeFrequency: "monthly", priority: 0.8 },
  { path: "/docs/access-model", changeFrequency: "yearly", priority: 0.5 },
  { path: "/examples", changeFrequency: "monthly", priority: 0.85 },
  { path: "/privacy", changeFrequency: "yearly", priority: 0.3 },
  { path: "/terms", changeFrequency: "yearly", priority: 0.3 },
];

export default function sitemap(): MetadataRoute.Sitemap {
  const entries: MetadataRoute.Sitemap = [];

  for (const page of PAGES) {
    const alternates = languageAlternates(page.path);
    for (const locale of indexableLocales) {
      entries.push({
        url: canonicalForLocale(locale.code, page.path),
        // A rebuild can leave the page unchanged. Omit lastmod until we track edits per locale.
        changeFrequency: page.changeFrequency,
        // Boost the default-locale (en) entry priority slightly so it stays
        // primary signal; localised entries inherit the same alternates map.
        priority: locale.code === defaultLocale ? page.priority : Math.max(0.1, page.priority - 0.1),
        alternates: { languages: alternates },
      });
    }
  }

  for (const slug of guideSlugs) {
    const path = guidePath(slug);
    const languages = languageAlternates(path, guideLocales);
    for (const locale of guideLocales) {
      entries.push({ url: canonicalForLocale(locale, path), alternates: { languages } });
    }
  }
  return entries;
}
