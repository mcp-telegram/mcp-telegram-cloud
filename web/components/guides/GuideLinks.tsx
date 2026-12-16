import { useLocale } from "next-intl";
import { TbArrowRight, TbMicrophone, TbScale, TbSearch } from "react-icons/tb";
import { Link } from "@/i18n/navigation";
import { type GuideSlug, guidePath, guideSlugs, isGuideLocale } from "@/lib/guides";
import { catalog } from "./catalog";
import s from "./Guides.module.css";

const icons = {
  "search-telegram-messages": TbSearch,
  "telegram-mcp-comparison": TbScale,
  "transcribe-telegram-voice-messages": TbMicrophone,
};

export function GuideLinks({ current }: { current?: GuideSlug }) {
  const locale = useLocale();
  if (!isGuideLocale(locale)) return null;

  return (
    <section className={s.related}>
      <h2>{locale === "ru" ? "Руководства по Telegram" : "Telegram guides"}</h2>
      <ul>
        {guideSlugs
          .filter((slug) => slug !== current)
          .map((slug) => {
            const Icon = icons[slug];
            return (
              <li key={slug}>
                <Link href={guidePath(slug)}>
                  <Icon size={22} aria-hidden />
                  {catalog[slug][locale].link}
                  <TbArrowRight size={18} aria-hidden />
                </Link>
              </li>
            );
          })}
      </ul>
    </section>
  );
}
