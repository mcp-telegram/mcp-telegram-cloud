"use client";

/** Copy a connector URL or a wrapping chat prompt. */

import { useState } from "react";
import s from "./CopyableUrl.module.css";

type Props = {
  text: string;
  wrap?: boolean;
  label: string;
  copyLabel: string;
  copiedLabel: string;
};

export function CopyableUrl({ url, ...labels }: Omit<Props, "text" | "wrap"> & { url: string }) {
  return <CopyableText text={url} {...labels} />;
}

export function CopyableText({ text, wrap, label, copyLabel, copiedLabel }: Props) {
  const [copied, setCopied] = useState(false);

  return (
    <div className={s.wrap}>
      <span className={s.label}>{label}</span>
      {wrap ? (
        <code dir="ltr" className={s.url}>
          {text}
        </code>
      ) : (
        <input className={s.url} readOnly value={text} aria-label={label} />
      )}
      <button
        type="button"
        className={s.btn}
        data-copied={copied}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          } catch {
            // Clipboard write can fail in some browsers without HTTPS or with
            // tight permissions. Silently no-op — the URL is still selectable.
          }
        }}
      >
        {copied ? copiedLabel : copyLabel}
      </button>
    </div>
  );
}
