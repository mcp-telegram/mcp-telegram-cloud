import type { FC } from "hono/jsx";
import { getMessages, isRtl } from "../../app/src/i18n/index.js";
import { config } from "../config.js";
import { card, scope, subtitle, title } from "../styles.js";
import { Layout } from "./Layout.js";

/**
 * Answer to /oauth/authorize for a client_id this server does not have.
 *
 * The app that sent it registered once and its row is gone (or never existed). It keeps
 * retrying with the same id and does not register again by itself, so a bare
 * "Unknown client" left the user with no way forward. The fix is on their side:
 * remove the connector and add it again. Nothing here can redirect back: the
 * redirect_uri of an unknown client is unverified (RFC 6749 §4.1.2.1).
 */
export const UnknownClientPage: FC<{ locale: string }> = ({ locale }) => {
  const m = getMessages(locale).unknownClient;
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
