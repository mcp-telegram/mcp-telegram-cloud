import type { Metadata } from "next";
import { useTranslations } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import type { ReactNode } from "react";
import { SiClaude } from "react-icons/si";
import {
  TbBook,
  TbBrandGithub,
  TbChartBar,
  TbChartPie,
  TbClipboardList,
  TbIdBadge2,
  TbMessageCircle,
  TbPaperclip,
  TbPencil,
  TbPhoto,
  TbSearch,
  TbSun,
  TbUserSearch,
  TbUsers,
  TbZoom,
} from "react-icons/tb";
import { ChatGPTInstallLink } from "@/components/ChatGPTInstallLink";
import { GuideLinks } from "@/components/guides/GuideLinks";
import { ChatDemo } from "@/components/landing/ChatDemo";
import { FaqAccordion, type FaqEntry } from "@/components/landing/FaqAccordion";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Link } from "@/i18n/navigation";
import { accountUrls, chatgptPluginUrl, config, usageLimits } from "@/lib/config";
import { canonicalForLocale, languageAlternates, socialMetadata, socialTitle } from "@/lib/seo";
import s from "../landing.module.css";

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const canonical = canonicalForLocale(locale, "/");
  const t = await getTranslations({ locale, namespace: "metadata" });
  const title = t("siteTitle");
  const description = t("siteDescription");
  const social = socialMetadata(locale, canonical);

  return {
    title,
    description,
    alternates: { canonical, languages: languageAlternates("/") },
    openGraph: { url: canonical, title: socialTitle(title), description, images: social.openGraph.images },
    twitter: { ...social.twitter, title: socialTitle(title), description },
  };
}

export default async function HomePage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  return <HomePageContent />;
}

/** Feature cards: message key ↔ icon ↔ gradient token. */
const FEATURES = [
  { key: "readMessages", Icon: TbMessageCircle, gradient: "var(--tg-grad-read)" },
  { key: "search", Icon: TbSearch, gradient: "var(--tg-grad-search)", href: "/examples" },
  { key: "analytics", Icon: TbChartBar, gradient: "var(--tg-grad-analytics)" },
  { key: "media", Icon: TbPhoto, gradient: "var(--tg-grad-media)" },
  { key: "contacts", Icon: TbUsers, gradient: "var(--tg-grad-contacts)" },
  { key: "write", Icon: TbPencil, gradient: "var(--tg-grad-write)" },
  { key: "multiAccount", Icon: TbIdBadge2, gradient: "var(--tg-grad-multi)", href: "/docs/multi-account" },
  { key: "stories", Icon: TbBook, gradient: "var(--tg-grad-stories)", href: "/docs/stories" },
  { key: "uploads", Icon: TbPaperclip, gradient: "var(--tg-grad-uploads)", href: "/docs/uploads" },
] as const;

/** Landing example prompts: message key ↔ icon. */
const EXAMPLES = [
  { key: "morning", Icon: TbSun },
  { key: "find", Icon: TbZoom },
  { key: "extract", Icon: TbClipboardList },
  { key: "people", Icon: TbUserSearch },
  { key: "overview", Icon: TbChartPie },
  { key: "media", Icon: TbPhoto },
] as const;

/** "How it works" steps. Spelled out rather than built from an index so
 * next-intl can type-check each key against messages/en.json. */
const STEPS = [
  { title: "step1Title", desc: "step1Desc" },
  { title: "step2Title", desc: "step2Desc" },
  { title: "step3Title", desc: "step3Desc" },
] as const;

function HomePageContent() {
  const tHero = useTranslations("hero");
  const tQuick = useTranslations("quickstart");
  const tFeat = useTranslations("features");
  const tEx = useTranslations("examples");
  const tHow = useTranslations("howItWorks");
  const tFaq = useTranslations("faq");
  const tMeta = useTranslations("metadata");

  // Escape `<` so a malicious BRAND_NAME/ISSUER cannot break out of the
  // <script> tag via `</script>`. Same guard as the Hono implementation.
  const jsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: config.brandName,
    description: tMeta("siteDescription"),
    url: config.issuer,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Any",
    license: "https://opensource.org/licenses/MIT",
  }).replace(/</g, "\\u003c");

  const repoLabel = config.sourceRepoUrl.replace(/^https?:\/\//, "");
  const mcpUrl = `${config.mcpBaseUrl}/mcp`;
  const limits = { calls: usageLimits.dailyCalls, destructive: usageLimits.dailyDestructive };
  const accountLinks = {
    settings: (chunks: ReactNode) => <a href={accountUrls.settings}>{chunks}</a>,
    audit: (chunks: ReactNode) => <a href={accountUrls.audit}>{chunks}</a>,
  };
  // Plain-text twin of the tagged answer, for the FAQPage JSON-LD below.
  const plainTags = { settings: (chunks: string) => chunks, audit: (chunks: string) => chunks };

  const faqItems: FaqEntry[] = [
    { question: tFaq("safeQ"), answer: tFaq.rich("safeA", accountLinks) },
    {
      question: tFaq("readQ"),
      answer: (
        <>
          {tFaq("readAStart")} <a href={`${config.sourceRepoUrl}/blob/main/SECURITY.md`}>{tFaq("readALinkLabel")}</a>
          {tFaq("readAEnd")}
        </>
      ),
    },
    { question: tFaq("protocolQ"), answer: tFaq("protocolA") },
    { id: "faq-disconnect", question: tFaq("disconnectQ"), answer: tFaq("disconnectA") },
    { question: tFaq("multiAccountQ"), answer: tFaq("multiAccountA") },
    {
      question: tFaq("chatgptQ"),
      answer: tFaq.rich("chatgptA", { plugin: (name) => <a href={chatgptPluginUrl}>{name}</a> }),
    },
    {
      question: tFaq("openSourceQ"),
      answer: (
        <>
          {tFaq("openSourceAStart")} <a href={config.sourceRepoUrl}>{repoLabel}</a>
          {tFaq("openSourceAEnd")}
        </>
      ),
    },
    { question: tFaq("freeQ"), answer: tFaq("freeA", limits) },
  ];

  const faqLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "FAQPage",
    mainEntity: [
      [tFaq("safeQ"), tFaq.markup("safeA", plainTags)],
      [tFaq("readQ"), `${tFaq("readAStart")} ${tFaq("readALinkLabel")}${tFaq("readAEnd")}`],
      [tFaq("protocolQ"), tFaq("protocolA")],
      [tFaq("disconnectQ"), tFaq("disconnectA")],
      [tFaq("multiAccountQ"), tFaq("multiAccountA")],
      [tFaq("chatgptQ"), tFaq.markup("chatgptA", { plugin: (name) => name })],
      [tFaq("openSourceQ"), `${tFaq("openSourceAStart")} ${repoLabel}${tFaq("openSourceAEnd")}`],
      [tFaq("freeQ"), tFaq("freeA", limits)],
    ].map(([name, text]) => ({ "@type": "Question", name, acceptedAnswer: { "@type": "Answer", text } })),
  }).replace(/</g, "\\u003c");

  return (
    <>
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD payload, manually escaped above. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd }} />
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD payload, manually escaped above. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: faqLd }} />

      <SiteHeader />

      <div className={s.container}>
        <section className={s.hero}>
          <div className={s.heroCopy}>
            <span className={s.badge}>
              <span className={s.badgeDot} />
              MCP · MTProto · Open Source
            </span>

            <h1 className={s.heroTitle}>
              {tHero("titleStart")} <span>{tHero("titleClaude")}</span> {tHero("titleAnd")}{" "}
              <span>{tHero("titleChatGPT")}</span>
            </h1>

            <p className={s.heroSubtitle}>{tHero("subtitle")}</p>

            <div className={s.ctaRow}>
              <ChatGPTInstallLink className={s.ctaPrimary} />
              <Link className={s.ctaSecondary} href="/docs/quickstart/claude">
                <SiClaude size={19} aria-hidden />
                {tQuick("tabClaudeTitle")}
              </Link>
            </div>

            <Link className={s.setupLink} href="/docs/quickstart/chatgpt">
              {tQuick("tabChatGPTCta")}
            </Link>
            <div className={s.clientChips}>
              <span className={s.clientChip}>Cursor</span>
              <span className={s.clientChip}>Hermes CLI</span>
              <a className={s.clientChip} href={config.sourceRepoUrl}>
                <TbBrandGithub size={15} aria-hidden />
                GitHub · MIT
              </a>
            </div>
          </div>

          <ChatDemo />
        </section>
      </div>

      <section className={`${s.section} ${s.sectionAlt}`} id="features">
        <div className={s.container}>
          <h2 className={s.sectionTitle}>{tFeat("heading")}</h2>
          <p className={s.sectionSubtitle}>{tFeat("subheading")}</p>

          <div className={`${s.featureGrid} ${s.sectionBody}`}>
            {FEATURES.map((feature) => {
              const { key, Icon, gradient } = feature;
              const title = tFeat(`${key}Title`);
              return (
                <div key={key} className={s.featureCard}>
                  <div className={s.featureIcon} style={{ background: gradient }}>
                    <Icon size={23} aria-hidden />
                  </div>
                  <h3>{"href" in feature ? <Link href={feature.href}>{title}</Link> : title}</h3>
                  <p>{tFeat(`${key}Desc`)}</p>
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <section className={s.section}>
        <div className={s.container}>
          <h2 className={s.sectionTitle}>{tEx("heading")}</h2>
          <p className={s.sectionSubtitle}>{tEx("subheading")}</p>

          <div className={`${s.exampleGrid} ${s.sectionBody}`}>
            {EXAMPLES.map(({ key, Icon }) => (
              <div key={key}>
                <div className={s.exampleLabel}>
                  <Icon size={16} color="var(--tg-link)" aria-hidden />
                  {tEx(`${key}Title`)}
                </div>
                <p className={s.examplePrompt}>“{tEx(`${key}Prompt`)}”</p>
              </div>
            ))}
          </div>

          <div className={s.centerCta}>
            <Link href="/examples" className={s.ctaSecondary}>
              {tEx("ctaSeeAll")} →
            </Link>
          </div>
          <GuideLinks />
        </div>
      </section>

      <section className={`${s.section} ${s.sectionAlt}`} id="how-it-works">
        <div className={s.container}>
          <h2 className={s.sectionTitle}>{tHow("heading")}</h2>
          <p className={s.sectionSubtitle}>{tHow("subheading")}</p>

          <div className={`${s.stepsRow} ${s.sectionBody}`}>
            {STEPS.map((step, i) => (
              <div key={step.title} className={s.stepCard}>
                <span className={s.stepNumber}>{i + 1}</span>
                <h3>{tHow(step.title)}</h3>
                <p>{tHow(step.desc, { url: mcpUrl })}</p>
              </div>
            ))}
          </div>

          <div className={s.centerCta}>
            <Link href="/docs/quickstart" className={s.ctaPrimary}>
              {tHow("ctaFullGuide")} →
            </Link>
          </div>
        </div>
      </section>

      <section className={s.section} id="faq">
        <div className={s.container}>
          <h2 className={s.sectionTitle}>{tFaq("heading")}</h2>
          <p className={s.sectionSubtitle}>{tFaq("subheading")}</p>
          <div className={s.sectionBody}>
            <FaqAccordion items={faqItems} />
          </div>
        </div>
      </section>

      <div className={s.finalCta}>
        <h2 className={s.finalCtaTitle}>
          {tHero("titleStart")} {tHero("titleClaude")} {tHero("titleAnd")} {tHero("titleChatGPT")}
        </h2>
        <p className={s.finalCtaSubtitle}>{tHow("subheading")}</p>
        <Link href="/docs/quickstart" className={s.finalCtaButton}>
          {tHero("ctaQuickstart")}
        </Link>
      </div>

      <SiteFooter />
    </>
  );
}
