import { useTranslations } from "next-intl";
import { TbBrandOpenai } from "react-icons/tb";
import { chatgptPluginUrl } from "@/lib/config";

/** The public catalog URL is independent of the current locale and release. */
export function ChatGPTInstallLink({ className }: { className?: string | undefined }) {
  const t = useTranslations("quickstart");
  return (
    <a className={className} href={chatgptPluginUrl}>
      {className && <TbBrandOpenai size={20} aria-hidden />}
      {t("installChatGPT")}
    </a>
  );
}
