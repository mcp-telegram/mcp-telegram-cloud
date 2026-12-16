import type { GuideLocale, GuideSlug } from "@/lib/guides";

type Summary = { title: string; description: string; heading: string; link: string };

export const catalog: Record<GuideSlug, Record<GuideLocale, Summary>> = {
  "search-telegram-messages": {
    en: {
      title: "Search Telegram messages with ChatGPT or Claude",
      description:
        "Find an old Telegram message by keyword and date. Try a three-note example in Saved Messages and check the answer against the original text.",
      heading: "How to search Telegram messages with ChatGPT or Claude",
      link: "Find an old Telegram message",
    },
    ru: {
      title: "Поиск сообщений в Telegram с ChatGPT и Claude",
      description:
        "Как найти старое сообщение в Telegram по слову и дате. Пример с тремя заметками в «Избранном» и готовый запрос для проверки ответа по цитате.",
      heading: "Как найти сообщение в Telegram с помощью ChatGPT или Claude",
      link: "Как найти старое сообщение в Telegram",
    },
  },
  "telegram-mcp-comparison": {
    en: {
      title: "Telegram MCP servers compared by access and setup",
      description:
        "Compare Chatroost, MCTL, Automata and chigwell/telegram-mcp. Choose between hosted and local setup, read-only access and limits on individual chats.",
      heading: "Which Telegram MCP server fits your workflow?",
      link: "Compare Telegram MCP servers",
    },
    ru: {
      title: "Сравнение MCP-серверов для Telegram",
      description:
        "Сравните Chatroost, MCTL, Automata и chigwell/telegram-mcp по установке, правам на отправку и выбору чатов. Какой вариант подойдёт для ChatGPT и Claude?",
      heading: "Как выбрать MCP-сервер для Telegram",
      link: "Сравнение MCP-серверов для Telegram",
    },
  },
  "transcribe-telegram-voice-messages": {
    en: {
      title: "Transcribe Telegram voice messages with AI",
      description:
        "Turn a Telegram voice message into text, check names and dates, then extract tasks. Learn when Telegram Premium is needed and what to do if a transcript is pending.",
      heading: "How to turn a Telegram voice message into text",
      link: "Transcribe a Telegram voice message",
    },
    ru: {
      title: "Как перевести голосовое сообщение Telegram в текст",
      description:
        "Расшифруйте голосовое сообщение или видеокружок в Telegram через ChatGPT или Claude. Готовый запрос, ограничения без Premium и проверка результата.",
      heading: "Как расшифровать голосовое сообщение в Telegram",
      link: "Как перевести голосовое сообщение в текст",
    },
  },
};
