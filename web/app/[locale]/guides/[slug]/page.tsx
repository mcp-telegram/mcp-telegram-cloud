import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { ChatGPTInstallLink } from "@/components/ChatGPTInstallLink";
import { Comparison, SearchGuide, VoiceGuide } from "@/components/guides/Articles";
import { catalog } from "@/components/guides/catalog";
import { GuideLinks } from "@/components/guides/GuideLinks";
import s from "@/components/guides/Guides.module.css";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Link } from "@/i18n/navigation";
import { guideLocales, guidePath, guideSlugs, isGuideLocale, isGuideSlug } from "@/lib/guides";
import { canonicalForLocale, languageAlternates, socialMetadata, socialTitle } from "@/lib/seo";
import docs from "../../doc.module.css";

type Props = { params: Promise<{ locale: string; slug: string }> };
const articles = {
  "search-telegram-messages": SearchGuide,
  "telegram-mcp-comparison": Comparison,
  "transcribe-telegram-voice-messages": VoiceGuide,
};

export const dynamicParams = false;

export function generateStaticParams() {
  // Generate only published locale/slug pairs. Other pages support more locales.
  return guideLocales.flatMap((locale) => guideSlugs.map((slug) => ({ locale, slug })));
}

async function getGuide({ params }: Props) {
  const { locale, slug } = await params;
  if (!isGuideLocale(locale) || !isGuideSlug(slug)) notFound();
  const path = guidePath(slug);
  return { locale, slug, path, canonical: canonicalForLocale(locale, path), ...catalog[slug][locale] };
}

export async function generateMetadata(props: Props): Promise<Metadata> {
  const { locale, path, title, description, canonical } = await getGuide(props);
  const social = socialMetadata(locale, canonical);
  return {
    title,
    description,
    alternates: { canonical, languages: languageAlternates(path, guideLocales) },
    openGraph: { ...social.openGraph, type: "article", title: socialTitle(title), description },
    twitter: { ...social.twitter, title: socialTitle(title), description },
  };
}

export default async function GuidePage(props: Props) {
  const { locale, slug, heading, canonical, description } = await getGuide(props);
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: "quickstart" });
  const footer = await getTranslations({ locale, namespace: "footer" });
  const Article = articles[slug];
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "TechArticle",
    headline: heading,
    description,
    inLanguage: locale,
    mainEntityOfPage: canonical,
    image: canonicalForLocale(locale, "/opengraph-image"),
  }).replace(/</g, "\\u003c");

  return (
    <>
      <SiteHeader />
      <main className={docs.container}>
        {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD with angle brackets escaped above. */}
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
        <Link className={docs.backLink} href="/docs/quickstart">
          ← {t("backToOverview")}
        </Link>
        <article className={s.article}>
          <h1 className={docs.h1}>{heading}</h1>
          <Article locale={locale} />
        </article>
        <section className={s.setup}>
          <h2>{locale === "ru" ? "Подключить Telegram через Chatroost" : "Connect Telegram with Chatroost"}</h2>
          <div className={docs.guideLinks}>
            <ChatGPTInstallLink />
            <Link href="/docs/quickstart/chatgpt">{t("tabChatGPTCta")}</Link>
            <Link href="/docs/quickstart/claude">{t("tabClaudeCta")}</Link>
            <Link href="/docs/access-model">{footer("accessModel")}</Link>
          </div>
        </section>
        <GuideLinks current={slug} />
      </main>
      <SiteFooter />
    </>
  );
}
