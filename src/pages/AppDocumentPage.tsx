import type { FC } from "hono/jsx";
import { getMessages, isRtl } from "../../app/src/i18n/index.js";
import { config } from "../config.js";
import { card, scope, subtitle, title } from "../styles.js";
import { Layout } from "./Layout.js";

/**
 * Answer to /oauth/authorize when the app's metadata document (its client_id is a URL) could
 * not be loaded or was not acceptable. Nothing here redirects back: without the document the
 * redirect_uri is unverified.
 */
export const AppDocumentPage: FC<{ locale: string }> = ({ locale }) => {
  const m = getMessages(locale).appDocument;
  return (
    <Layout title={`${config.brandName} — ${m.title}`} lang={locale} dir={isRtl(locale) ? "rtl" : undefined}>
      <div class={card}>
        <h1 class={title}>{config.brandName}</h1>
        <p class={subtitle}>{m.title}</p>
        <p>{m.body}</p>
        <p class={scope}>{m.hint}</p>
      </div>
    </Layout>
  );
};
