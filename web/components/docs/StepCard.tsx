/** RSC-rendered numbered step card. Used in Quickstart guides.
 *
 * `image` is optional: screenshots live in `web/public/docs/`. Retina
 * captures should pass `imageWidth`/`imageHeight` (half the natural pixel size):
 * a narrow dialog is not stretched to the full column, and the space is reserved
 * before the lazy image loads. */

import type { ReactNode } from "react";
import s from "./StepCard.module.css";

type Props = {
  num: number;
  title: string;
  description: string;
  image?: string;
  imageAlt?: string;
  cropTop?: boolean;
  imageWidth?: number;
  imageHeight?: number;
  children?: ReactNode;
};

/** Wrapper for a run of StepCards. Required — the connector line between steps
 * is drawn relative to this element, not to the page. */
export function Stepper({ children }: { children: ReactNode }) {
  return <div className={s.stepper}>{children}</div>;
}

export function StepCard({
  num,
  title,
  description,
  image,
  imageAlt,
  cropTop,
  imageWidth,
  imageHeight,
  children,
}: Props) {
  return (
    <div className={s.card}>
      <div className={s.num}>{num}</div>
      <div className={s.body}>
        <h2 className={s.title}>{title}</h2>
        <p className={s.desc}>{description}</p>
        {children}
        {image ? (
          // biome-ignore lint/performance/noImgElement: served from /public/docs/, no domain optimisation needed.
          <img
            className={s.image}
            style={
              cropTop
                ? { aspectRatio: `${imageWidth} / ${imageHeight}`, objectFit: "cover", objectPosition: "top" }
                : undefined
            }
            src={image}
            alt={imageAlt ?? title}
            width={imageWidth}
            height={imageHeight}
            loading="lazy"
          />
        ) : null}
      </div>
    </div>
  );
}
