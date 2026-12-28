import type { MediaInfo, TelegramService } from "@overpod/mcp-telegram/service";
import { normalizeMimeType } from "./download-store.js";
import { accountBinding, markWedged, requireMediaCore } from "./media-access.js";
import { MediaError } from "./media-errors.js";
import { mediaTimeouts, previewQueue } from "./media-queue.js";
import type { ToolDeps } from "./tool-registry.js";
import { MAX_INLINE_MEDIA } from "./tools/helpers.js";

/** Image types every client renders, returned inline as an image block. */
const INLINE_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

export const isInlineImage = (mimeType: string) => INLINE_IMAGE_TYPES.has(mimeType);

export interface InlinePreview {
  buffer: Buffer;
  /** Normalized: the original comes from the chat and never goes into a response. */
  mimeType: string;
  isThumb: boolean;
  /** Read together with the bytes, unlike `info`: the message may be edited in between. */
  fileName?: string;
}

/** The whole image, one of about 320 pixels, or Telegram's smallest: often a blurred 40-pixel one. */
export type PreviewSize = "full" | "preview" | "smallest";

/** The media of one message, read for the account that was active when the call arrived. */
export interface MessageMedia {
  info: MediaInfo;
  accountId: number;
  canRead: () => boolean;
  /** Throws when the account was detached or replaced while Telegram was answering. */
  assertReadable: () => void;
  /** The image, "too-large" for the inline limit, or undefined when it is not an image. */
  loadPreview: (size: PreviewSize) => Promise<InlinePreview | "too-large" | undefined>;
}

/** Look a message's media up. Every Telegram call goes through one queue and one deadline. */
export async function openMessageMedia(
  chatId: string,
  messageId: number,
  { telegram, userId, sessions, sourceAccountId, sourceAttachmentId }: ToolDeps,
): Promise<MessageMedia> {
  if (!userId || !sessions) throw new MediaError("SERVER_MISCONFIGURED", "Media is unavailable on this server.");
  const { accountId, canRead } = accountBinding(sessions, userId, sourceAccountId, sourceAttachmentId);
  requireMediaCore(telegram);
  const queued = <T>(run: (telegram: TelegramService, signal: AbortSignal) => Promise<T>) =>
    previewQueue.runWithDeadline(
      userId,
      (signal) => run(telegram, signal),
      mediaTimeouts.stepMs,
      "DOWNLOAD_FAILED",
      () => markWedged(sessions, userId, telegram),
    );
  const assertReadable = () => {
    if (!canRead())
      throw new MediaError("ACCOUNT_UNAVAILABLE", "Source account is no longer available. Reconnect and try again.");
  };
  const info = await queued((t) => t.getMediaInfo(chatId, messageId));

  const loadPreview: MessageMedia["loadPreview"] = async (size) => {
    let preview: InlinePreview;
    try {
      preview = await queued((t, signal) => {
        assertReadable(); // The account may have been detached while the call waited in the queue.
        return t.downloadMediaBounded(chatId, messageId, {
          maxBytes: MAX_INLINE_MEDIA,
          signal,
          ...(size !== "full" && { thumb: size === "preview" ? ("preview" as const) : 0 }),
        });
      });
    } catch (e) {
      if (!/exceeds \d+ byte limit/.test((e as Error).message ?? "")) throw e;
      return "too-large";
    }
    const mimeType = normalizeMimeType(preview.mimeType);
    return isInlineImage(mimeType) ? { ...preview, mimeType } : undefined;
  };
  return { info, accountId, canRead, assertReadable, loadPreview };
}
