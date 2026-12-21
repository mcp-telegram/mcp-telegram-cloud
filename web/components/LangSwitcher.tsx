"use client";

/** Header language switcher. Lists Tier 1 + Tier 2 locales sorted by native
 * name. If the current page is a Tier 3 locale (reached via direct URL or
 * Accept-Language) the active locale is appended so the `<select>` never
 * renders an unmatched value. */

import { useLocale, useTranslations } from "next-intl";
import { usePathname, useRouter } from "@/i18n/navigation";
import { isGuideLocale } from "@/lib/guides";
import { getLocale, switchableLocales } from "@/lib/locales";
import s from "./LangSwitcher.module.css";

// Fixed collation locale: with the runtime default, the server (en-US in Docker)
// and a browser with another UI language order the options differently, and
// hydration fails with React error #418.
const nameCollator = new Intl.Collator("en", { sensitivity: "base" });
const sortedSwitchable = [...switchableLocales].sort((a, b) => nameCollator.compare(a.nameNative, b.nameNative));

export function LangSwitcher() {
  const t = useTranslations("language");
  const router = useRouter();
  const pathname = usePathname();
  const currentLocale = useLocale();

  // If we're on a Tier 3 locale, ensure the switcher includes it so the
  // controlled <select> can render the matching <option>.
  const inSwitchable = sortedSwitchable.some((l) => l.code === currentLocale);
  const activeMeta = inSwitchable ? null : getLocale(currentLocale);
  const available = inSwitchable || !activeMeta ? sortedSwitchable : [activeMeta, ...sortedSwitchable];
  const options = pathname.startsWith("/guides/") ? available.filter((l) => isGuideLocale(l.code)) : available;

  return (
    <label className={s.label}>
      <span className={s.srOnly}>{t("switcherLabel")}</span>
      <select
        className={s.select}
        value={currentLocale}
        onChange={(e) => router.replace(pathname, { locale: e.target.value })}
      >
        {options.map((l) => (
          <option key={l.code} value={l.code}>
            {l.nameNative}
          </option>
        ))}
      </select>
    </label>
  );
}
