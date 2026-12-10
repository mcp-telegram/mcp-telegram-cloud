import type { Metadata } from "next";
import { getTranslations, setRequestLocale } from "next-intl/server";
import type { ReactNode } from "react";
import { SiteFooter } from "@/components/SiteFooter";
import { SiteHeader } from "@/components/SiteHeader";
import { Link } from "@/i18n/navigation";
import { config, usageLimits } from "@/lib/config";
import { defaultLocale } from "@/lib/locales";
import { canonicalForLocale, languageAlternates, socialMetadata, socialTitle } from "@/lib/seo";
import s from "../../legal.module.css";

type PageProps = { params: Promise<{ locale: string }> };

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "termsPage" });
  const canonical = canonicalForLocale(locale, "/terms");
  const social = socialMetadata(locale, canonical);
  // The root layout's title template appends the brand, so the page title stays
  // unbranded here. Social cards bypass the template and keep the branded form.
  const title = t("title");
  const description = t("metaDescription", { brand: config.brandName });

  return {
    title,
    description,
    alternates: { canonical, languages: languageAlternates("/terms") },
    openGraph: { url: canonical, title: socialTitle(title), description, images: social.openGraph.images },
    twitter: { ...social.twitter, title: socialTitle(title), description },
  };
}

export default async function TermsPage({ params }: PageProps) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations({ locale, namespace: "termsPage" });
  const tContact = await getTranslations({ locale, namespace: "privacyPage.contact" });

  const link = (href: string) => (chunks: ReactNode) => (
    <a className={s.link} href={href}>
      {chunks}
    </a>
  );
  const values = {
    brand: config.brandName,
    host: link(config.issuer),
    hostLabel: config.issuer.replace(/^https?:\/\//, ""),
    repo: link(config.sourceRepoUrl),
    repoLabel: config.sourceRepoUrl.replace(/^https?:\/\//, ""),
    issues: link(config.issuesUrl),
    issuesLabel: config.issuesLabel,
    privacy: (chunks: ReactNode) => (
      <Link className={s.link} href="/privacy">
        {chunks}
      </Link>
    ),
    calls: usageLimits.dailyCalls,
    destructive: usageLimits.dailyDestructive,
  };
  // Sections with a single paragraph; s3 is a list and rendered separately.
  const para = (key: "s1" | "s2" | "s4" | "s5" | "s6" | "s7" | "s8" | "s9" | "s10") => (
    <>
      <h2 className={s.h2}>{t(`${key}.heading`)}</h2>
      <p className={s.p}>{t.rich(`${key}.body`, values)}</p>
    </>
  );

  return (
    <>
      <SiteHeader />

      <div className={s.container}>
        <h1 className={s.h1}>{t("title")}</h1>
        <p className={s.updated}>{t("lastUpdated", { date: t("updatedDate") })}</p>
        {locale !== defaultLocale && (
          <p className={s.p}>
            {t.rich("translationNote", {
              en: (chunks: ReactNode) => (
                <Link className={s.link} href="/terms" locale={defaultLocale}>
                  {chunks}
                </Link>
              ),
            })}
          </p>
        )}

        {para("s1")}
        {para("s2")}

        <h2 className={s.h2}>{t("s3.heading")}</h2>
        <ul className={s.ul}>
          <li>{t("s3.items.0")}</li>
          <li>{t("s3.items.1")}</li>
          <li>{t("s3.items.2")}</li>
        </ul>

        {para("s4")}
        {para("s5")}
        {para("s6")}
        {para("s7")}
        {para("s8")}
        {para("s9")}
        {para("s10")}

        <h2 className={s.h2}>{t("s11.heading")}</h2>
        <p className={s.p}>
          {t.rich("s11.body", values)}
          {config.contactTelegram && (
            <>
              {" "}
              {tContact.rich("telegram", {
                tg: link(`https://t.me/${config.contactTelegram}`),
                handle: config.contactTelegram,
              })}
            </>
          )}
          {config.contactEmail && (
            <>
              {" "}
              {tContact.rich("email", {
                mail: link(`mailto:${config.contactEmail}`),
                address: config.contactEmail,
              })}
            </>
          )}
          .
        </p>
      </div>

      <SiteFooter />
    </>
  );
}
