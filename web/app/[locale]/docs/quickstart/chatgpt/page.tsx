import type { Metadata } from "next";
import { useLocale, useTranslations } from "next-intl";
import { getTranslations, setRequestLocale } from "next-intl/server";
import { TbInfoCircle } from "react-icons/tb";
import { CopyableUrl } from "@/components/docs/CopyableUrl";
import { StepCard, Stepper } from "@/components/docs/StepCard";
import { Troubleshooting } from "@/components/docs/Troubleshooting";
import { VideoEmbed } from "@/components/docs/VideoEmbed";
import { Link } from "@/i18n/navigation";
import { config } from "@/lib/config";
import { canonicalForLocale, languageAlternates, socialMetadata, socialTitle } from "@/lib/seo";
import s from "../../../doc.module.css";

type PageProps = { params: Promise<{ locale: string }> };

const PATH = "/docs/quickstart/chatgpt";
// Real ChatGPT screenshots (English UI, shared by all locales).
const IMG = "/docs/chatgpt";
const STEPS = [1, 2, 3, 4, 5] as const;
// Desktop app path: verified in the ChatGPT app for Windows, no screenshots yet.
const DESKTOP_STEPS = [1, 2, 3, 4, 5] as const;
// Desktop app walkthrough on YouTube (English audio). The cover is self-hosted
// so the page makes no YouTube requests until the visitor presses play.
const VIDEO_ID = "IAyP2NJ9Jp8";
const VIDEO_COVER = `${IMG}/video-desktop-cover.webp`;
// Subtitle tracks the video has besides English; codes match our locales.
const VIDEO_SUBTITLES = new Set(["es", "pt-BR", "de", "fr", "hi", "id", "ru", "ja"]);

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "quickstart" });
  const canonical = canonicalForLocale(locale, PATH);
  const social = socialMetadata(locale, canonical);

  return {
    title: t("chatgptMetaTitle"),
    description: t("chatgptMetaDescription"),
    alternates: { canonical, languages: languageAlternates(PATH) },
    openGraph: {
      url: canonical,
      title: socialTitle(t("chatgptMetaTitle")),
      description: t("chatgptMetaDescription"),
      images: social.openGraph.images,
    },
    twitter: { ...social.twitter, title: socialTitle(t("chatgptMetaTitle")), description: t("chatgptMetaDescription") },
  };
}

export default async function QuickstartChatGPTPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  return <Body />;
}

function Body() {
  const t = useTranslations("quickstart");
  const tExamples = useTranslations("examples");
  const tFooter = useTranslations("footer");
  const locale = useLocale();
  const mcpUrl = `${config.mcpBaseUrl}/mcp`;

  const howTo = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "HowTo",
    name: t("chatgptHeading"),
    description: t("chatgptIntro"),
    totalTime: "PT1M",
    step: STEPS.map((n) => ({
      "@type": "HowToStep",
      position: n,
      name: t(`chatgptStep${n}Title` as "chatgptStep1Title"),
      text: t(`chatgptStep${n}Desc` as "chatgptStep2Desc", { url: mcpUrl }),
    })),
  }).replace(/</g, "\\u003c");

  const video = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "VideoObject",
    name: t("chatgptVideoCaption"),
    description: t("chatgptVideoDescription"),
    thumbnailUrl: `${config.issuer}${VIDEO_COVER}`,
    uploadDate: "2026-12-08",
    duration: "PT5M34S",
    embedUrl: `https://www.youtube-nocookie.com/embed/${VIDEO_ID}`,
    inLanguage: "en",
  }).replace(/</g, "\\u003c");

  return (
    <main className={s.container}>
      <Link href="/docs/quickstart" className={s.backLink}>
        ← {t("backToOverview")}
      </Link>

      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD payload, manually escaped above. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: howTo }} />
      {/* biome-ignore lint/security/noDangerouslySetInnerHtml: JSON-LD payload, manually escaped above. */}
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: video }} />

      <h1 className={s.h1}>{t("chatgptHeading")}</h1>
      <p className={s.lead}>{t("chatgptIntro")}</p>
      <div className={s.guideLinks}>
        <a href="#desktop">{t("chatgptDesktopHeading")}</a>
        <Link href="/docs/access-model">{tFooter("accessModel")}</Link>
        <Link href="/examples">{tExamples("ctaSeeAll")}</Link>
      </div>

      <Stepper>
        <StepCard
          num={1}
          title={t("chatgptStep1Title")}
          description={t("chatgptStep1Desc")}
          image={`${IMG}/01-plugins-add.webp`}
          imageWidth={445}
          imageHeight={260}
          imageAlt={t("chatgptStep1ImageAlt")}
        />
        <StepCard
          num={2}
          title={t("chatgptStep2Title")}
          description={t("chatgptStep2Desc", { url: mcpUrl })}
          image={`${IMG}/02-form.webp`}
          imageWidth={450}
          imageHeight={570}
          imageAlt={t("chatgptStep2ImageAlt")}
        >
          <CopyableUrl url={mcpUrl} label={t("urlLabel")} copyLabel={t("copyLabel")} copiedLabel={t("copiedLabel")} />
        </StepCard>
        <StepCard
          num={3}
          title={t("chatgptStep3Title")}
          description={t("chatgptStep3Desc")}
          image={`${IMG}/03-connect.webp`}
          imageWidth={280}
          imageHeight={476}
          imageAlt={t("chatgptStep3ImageAlt")}
        />
        <StepCard
          num={4}
          title={t("chatgptStep4Title")}
          description={t("chatgptStep4Desc")}
          image={`${IMG}/04-qr.webp`}
          imageWidth={320}
          imageHeight={353}
          imageAlt={t("chatgptStep4ImageAlt")}
        />
        <StepCard num={5} title={t("chatgptStep5Title")} description={t("chatgptStep5Desc")} />
      </Stepper>

      <h2 id="desktop" className={s.h2}>
        {t("chatgptDesktopHeading")}
      </h2>
      <p className={s.lead}>{t("chatgptDesktopIntro")}</p>
      <VideoEmbed
        videoId={VIDEO_ID}
        cover={VIDEO_COVER}
        caption={t("chatgptVideoCaption")}
        playLabel={t("chatgptVideoPlay")}
        captionLang={VIDEO_SUBTITLES.has(locale) ? locale : undefined}
      />
      <Stepper>
        {DESKTOP_STEPS.map((n) => (
          <StepCard
            key={n}
            num={n}
            title={t(`chatgptDesktopStep${n}Title` as "chatgptDesktopStep1Title")}
            description={t(`chatgptDesktopStep${n}Desc` as "chatgptDesktopStep2Desc", { url: mcpUrl })}
          >
            {n === 2 && (
              <CopyableUrl
                url={mcpUrl}
                label={t("urlLabel")}
                copyLabel={t("copyLabel")}
                copiedLabel={t("copiedLabel")}
              />
            )}
          </StepCard>
        ))}
      </Stepper>

      <div className={s.note}>
        <TbInfoCircle size={19} color="var(--tg-link)" className={s.noteIcon} aria-hidden />
        <span>
          <span className={s.noteTitle}>{t("chatgptLegacyHeading")}</span>
          {t("chatgptLegacyDesc")}
        </span>
      </div>

      <h2 className={s.h2}>{t("chatgptTroubleshootHeading")}</h2>
      <Troubleshooting
        items={[
          {
            title: t("chatgptTroubleshootWrongUrlTitle"),
            body: t("chatgptTroubleshootWrongUrlDesc", { url: mcpUrl }),
          },
          {
            title: t("chatgptTroubleshootDoubleQRTitle"),
            body: t("chatgptTroubleshootDoubleQRDesc"),
          },
          {
            title: t("chatgptTroubleshootLinkNotFoundTitle"),
            body: t("chatgptTroubleshootLinkNotFoundDesc"),
          },
          {
            title: t("chatgptTroubleshootAppTitle"),
            body: t("chatgptTroubleshootAppDesc"),
          },
        ]}
      />
    </main>
  );
}
