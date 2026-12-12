"use client";

/** Lightweight YouTube embed: a self-hosted cover with a play button. Nothing
 * is requested from YouTube until the visitor clicks; then the player loads
 * from youtube-nocookie.com. Without JS the cover is a plain link to the video. */

import { useEffect, useRef, useState } from "react";
import s from "./VideoEmbed.module.css";

type Props = {
  videoId: string;
  /** Self-hosted cover image (16:9). */
  cover: string;
  caption: string;
  playLabel: string;
  /** Subtitle language to switch on in the player, when the video has one. */
  captionLang?: string | undefined;
};

export function VideoEmbed({ videoId, cover, caption, playLabel, captionLang }: Props) {
  const [playing, setPlaying] = useState(false);
  const playerRef = useRef<HTMLIFrameElement>(null);

  // The clicked link is gone once the player mounts; move focus to the player
  // so keyboard users keep their place (Tab then enters the player controls).
  // Focus inside the cross-origin player itself cannot be set from here.
  useEffect(() => {
    if (playing) playerRef.current?.focus();
  }, [playing]);

  const params = new URLSearchParams({ autoplay: "1", rel: "0" });
  if (captionLang) {
    params.set("hl", captionLang);
    params.set("cc_lang_pref", captionLang);
    params.set("cc_load_policy", "1");
  }
  const embedSrc = `https://www.youtube-nocookie.com/embed/${videoId}?${params}`;

  return (
    <figure className={s.figure}>
      <div className={s.frame}>
        {playing ? (
          <iframe
            ref={playerRef}
            className={s.player}
            src={embedSrc}
            title={caption}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        ) : (
          <a
            className={s.cover}
            href={`https://www.youtube.com/watch?v=${videoId}`}
            aria-label={`${playLabel}: ${caption}`}
            onClick={(e) => {
              // Let modified clicks open YouTube in a new tab as a normal link.
              if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
              e.preventDefault();
              setPlaying(true);
            }}
          >
            {/* biome-ignore lint/performance/noImgElement: static cover, same as StepCard screenshots. */}
            <img className={s.image} src={cover} alt="" width={1280} height={720} loading="lazy" decoding="async" />
            <span className={s.play} aria-hidden>
              <svg viewBox="0 0 68 48" width="68" height="48" role="presentation">
                <path
                  className={s.playBg}
                  d="M66.5 7.7a8.5 8.5 0 0 0-6-6C55.2.3 34 .3 34 .3s-21.2 0-26.5 1.4a8.5 8.5 0 0 0-6 6C.1 13 .1 24 .1 24s0 11 1.4 16.3a8.5 8.5 0 0 0 6 6C12.8 47.7 34 47.7 34 47.7s21.2 0 26.5-1.4a8.5 8.5 0 0 0 6-6C67.9 35 67.9 24 67.9 24s0-11-1.4-16.3Z"
                />
                <path d="M45 24 27 14v20z" fill="#fff" />
              </svg>
            </span>
          </a>
        )}
      </div>
      <figcaption className={s.caption}>{caption}</figcaption>
    </figure>
  );
}
