import { useTranslations } from "next-intl";
import { CopyExample } from "@/components/examples/CopyExample";
import { Link } from "@/i18n/navigation";
import { config } from "@/lib/config";
import type { GuideLocale } from "@/lib/guides";
import s from "./Guides.module.css";

type Props = { locale: GuideLocale };

function Prompt({ text }: { text: string }) {
  const examples = useTranslations("examplesPage");
  const setup = useTranslations("quickstart");
  return (
    <div className={s.prompt}>
      <blockquote>{text}</blockquote>
      <CopyExample text={text} copyLabel={examples("tryThis")} copiedLabel={setup("copiedLabel")} />
    </div>
  );
}

function Connect({ locale }: Props) {
  return (
    <p>
      {locale === "ru" ? "Сначала подключите Telegram к " : "First connect Telegram to "}
      <Link href="/docs/quickstart/chatgpt">ChatGPT</Link>
      {locale === "ru" ? " или " : " or "}
      <Link href="/docs/quickstart/claude">Claude</Link>.{" "}
      {locale === "ru"
        ? "При входе по QR-коду вы даёте доступ к аккаунту. Указание одного чата в запросе не ограничивает права коннектора."
        : "QR sign-in connects your account. Naming a single chat in a prompt does not restrict the connector’s permissions."}
    </p>
  );
}

export function SearchGuide({ locale }: Props) {
  const ru = locale === "ru";
  const examples = useTranslations("examplesPage");
  return (
    <>
      <p className={s.lead}>
        {ru
          ? "Чтобы найти старое сообщение, укажите чат, одно запомнившееся слово и примерный период. Попросите показать исходную фразу и дату. Так можно отличить принятое решение от последнего предложения."
          : "Start with the chat name, one word you remember and a rough date range. Ask for the original wording and date so you can tell a decision from a later suggestion."}
      </p>
      <Connect locale={locale} />
      <h2>{ru ? "Какая из трёх дат стала сроком сдачи?" : "Which of three dates was the final deadline?"}</h2>
      <p>
        {ru
          ? "Для проверки сохраните в «Избранном» эти три вымышленные заметки по отдельности. Время в примере условное."
          : "Try this with three fictional notes. Save them as separate messages in Telegram Saved Messages. The times here are illustrative."}
      </p>
      <dl className={s.notes}>
        <div>
          <dt>09:20</dt>
          <dd>{ru ? "Маяк. Сдаём макет 18 декабря." : "Lighthouse. Design due Dec 18."}</dd>
        </div>
        <div>
          <dt>13:07</dt>
          <dd>{ru ? "Маяк. Утвердили новый срок — 21 декабря." : "Lighthouse. New deadline approved. December 21."}</dd>
        </div>
        <div>
          <dt>16:14</dt>
          <dd>{ru ? "Маяк. Может, 22-го? Пока только идея." : "Lighthouse. What about Dec 22? Just an idea."}</dd>
        </div>
      </dl>
      <Prompt text={examples("items.findDeadline.prompt")} />
      <p>
        {ru ? (
          <>
            <strong>Правильный ответ — 21 декабря.</strong> Во второй заметке срок утвердили, а в третьей лишь
            предложили его сдвинуть. Сверьте цитату со второй записью в своём Telegram.
          </>
        ) : (
          <>
            <strong>The confirmed date is December 21.</strong> The second note records the decision. The third only
            suggests moving it. Check the quote against your second note in Telegram.
          </>
        )}
      </p>
      <h2>{ru ? "Поиск по слову и дате" : "Narrow the search by keyword and date"}</h2>
      <p>
        {ru
          ? "Подставьте название своего чата, слово из сообщения и даты. Если чатов с таким именем несколько, сначала выберите нужный из списка."
          : "Substitute your own chat, keyword and dates. If several chats share a name, ask to see the matches and choose the right chat first."}
      </p>
      <Prompt
        text={
          ru
            ? "В чате «Макеты» найди до 10 сообщений со словом «обложка» с 1 по 7 декабря 2026 года включительно. Покажи даты и короткие цитаты. Если ничего нет, остановись. Не ищи в других чатах."
            : "In the Design chat, find up to 10 messages containing “cover” from December 1 through 7, 2026. Show dates and short quotes. If nothing matches, stop. Don’t search other chats."
        }
      />
      <h2>{ru ? "Если сообщение не нашлось" : "If you get no matches"}</h2>
      <ul>
        <li>
          {ru ? (
            <>
              Проверьте <Link href="/docs/multi-account">активный аккаунт</Link> и название чата.
            </>
          ) : (
            <>
              Check the <Link href="/docs/multi-account">active account</Link> and the chat name.
            </>
          )}
        </li>
        <li>
          {ru
            ? "Сократите запрос до одного слова. Для сообщений у полуночи уточните часовой пояс или расширьте период на сутки."
            : "Try one distinctive word. For messages around midnight, specify the time zone or widen the date range by a day."}
        </li>
        <li>
          {ru
            ? "Если срок назвали в голосовом сообщении, сначала расшифруйте запись. Текстовый поиск может пропустить произнесённые слова."
            : "If the date was spoken in a voice note, transcribe the recording first. A text search can miss spoken words."}
        </li>
      </ul>
      <p>
        {ru
          ? "Для канала или супергруппы можно запросить ссылку на сообщение. В личном чате и обычной группе ориентируйтесь на дату, время и цитату."
          : "For a channel or supergroup, ask for a message link. In a private chat or basic group, use the timestamp and quoted text to locate the original."}
      </p>
    </>
  );
}

export function VoiceGuide({ locale }: Props) {
  const ru = locale === "ru";
  return (
    <>
      <p className={s.lead}>
        {ru
          ? "В ChatGPT или Claude можно попросить текст голосового сообщения или видеокружка. Chatroost запрашивает расшифровку у Telegram, а ассистент получает текст и может выделить из него задачи."
          : "Ask ChatGPT or Claude for the text of a Telegram voice or video note. Chatroost requests speech recognition from Telegram. Your assistant can then turn the transcript into a task list."}
      </p>
      <Connect locale={locale} />
      <h2>{ru ? "Попробуйте на короткой записи" : "Try one short recording"}</h2>
      <p>
        {ru
          ? "Запишите в «Избранное» голосовое сообщение своими словами. Например, «Во вторник отправить макет. Сначала согласовать цвет с Анной». Убедитесь, что это последняя запись."
          : "Record a voice note in Saved Messages. For example, “Send the design on Tuesday. Check the color with Anna first.” Make sure it’s your latest voice note."}
      </p>
      <Prompt
        text={
          ru
            ? "Найди моё последнее голосовое сообщение в «Избранном» Telegram. Расшифруй только его. Покажи текст отдельно от краткого списка задач. Не додумывай даты и имена. Ничего не отправляй."
            : "Find my latest Telegram voice note in Saved Messages. Transcribe just that note. Show the transcript separately from a short task list. Don’t infer dates or names. Don’t send anything."
        }
      />
      <p>
        {ru ? (
          <>
            <strong>Что проверить.</strong> Сначала нужно согласовать цвет с Анной, затем отправить макет. В записи есть
            день недели, но нет точной даты. Перед добавлением в календарь уточните, о каком вторнике речь.
          </>
        ) : (
          <>
            <strong>What to check.</strong> The first task is to confirm the color with Anna. The design goes out on
            Tuesday, but the recording gives no calendar date. Confirm which Tuesday before scheduling it.
          </>
        )}
      </p>
      <h2>{ru ? "Можно ли без Telegram Premium?" : "Do I need Telegram Premium?"}</h2>
      <p>
        {ru ? (
          <>
            Telegram может дать аккаунту без Premium несколько бесплатных расшифровок в неделю с ограничением длины
            записи. В некоторых супергруппах действуют исключения. Проверьте{" "}
            <a href="https://core.telegram.org/api/transcribe">условия Telegram</a> перед обработкой нескольких записей.
          </>
        ) : (
          <>
            Telegram may offer a limited number of weekly transcriptions for accounts without Premium, with a duration
            limit per note. Some supergroups have exceptions. See{" "}
            <a href="https://core.telegram.org/api/transcribe">Telegram’s transcription rules</a> before processing
            several recordings.
          </>
        )}
      </p>
      <h2>{ru ? "Если расшифровка ещё не готова" : "What if the transcript is pending?"}</h2>
      <p>
        {ru
          ? "Дождитесь обработки и проверьте ту же запись. Если ассистент потерял контекст, укажите чат и время сообщения. Не запрашивайте расшифровки соседних записей для проверки."
          : "Allow time for processing, then check the same note. If the assistant has lost the context, specify the chat and message time. Avoid testing with nearby notes."}
      </p>
      <Prompt
        text={
          ru
            ? "Проверь результат расшифровки того же сообщения. Если Telegram ещё обрабатывает запись, сообщи об этом и остановись."
            : "Check the transcript for the same message. If Telegram is still processing it, tell me and stop."
        }
      />
      <p>
        {ru ? (
          <>
            Инструменты <code>telegram-transcribe-audio</code> и <code>telegram-get-transcription</code> используют один{" "}
            <a href="https://core.telegram.org/method/messages.transcribeAudio">метод Telegram</a>. Проверка другой
            записи может начать новую расшифровку и потратить попытку. Обычный аудиофайл в виде документа для этого
            способа не подходит.
          </>
        ) : (
          <>
            Both <code>telegram-transcribe-audio</code> and <code>telegram-get-transcription</code> call the same{" "}
            <a href="https://core.telegram.org/method/messages.transcribeAudio">Telegram method</a>. Checking another
            message may start a new transcription and use a trial credit. An audio file sent as a document won’t work
            for this workflow.
          </>
        )}
      </p>
    </>
  );
}

export function Comparison({ locale }: Props) {
  const ru = locale === "ru";
  const rows = [
    {
      name: "Chatroost",
      url: config.sourceRepoUrl,
      setup: ru ? "Облако с OAuth и QR или свой сервер" : "Hosted with OAuth and QR sign-in, or self-hosted",
      access: ru
        ? "Поиск по истории и отправка от имени аккаунта. Часть опасных действий отключена по умолчанию."
        : "Search history and send as your account. Selected destructive actions are off by default.",
    },
    {
      name: "MCTL",
      url: "https://tg.mctl.ai/",
      setup: ru ? "Облако или свой сервер" : "Hosted or self-hosted",
      access: ru
        ? "По умолчанию только чтение. Отправка включается отдельно."
        : "Read-only by default. Sending requires a separate opt-in.",
    },
    {
      name: "Automata",
      url: "https://www.getautomata.app/telegram-mcp",
      setup: ru ? "Облако или свой сервер, вход по QR" : "Hosted or self-hosted with QR sign-in",
      access: ru
        ? "Для каждого токена можно отдельно выбрать чаты и разрешённые инструменты."
        : "Choose the allowed chats and tools for each token.",
    },
    {
      name: "chigwell/telegram-mcp",
      url: "https://github.com/chigwell/telegram-mcp",
      setup: ru ? "Своя установка на Python и Telethon" : "Self-hosted with Python and Telethon",
      access: ru
        ? "Ограничения по чатам, темам и папкам. Есть режим чтения с сохранением черновиков."
        : "Chat, topic and folder restrictions. Choose read-only access or allow saving drafts as well.",
    },
  ];
  return (
    <>
      <p className={s.lead}>
        {ru
          ? "Начните с двух вопросов. Где будет храниться сессия Telegram? Какие действия сервер разрешит ассистенту, даже если вы ошибётесь в запросе?"
          : "Start with two questions. Where will the Telegram session live? What can the assistant do even if you make a mistake in your prompt?"}
      </p>
      <p>
        {ru
          ? "Мы разрабатываем Chatroost. Сравнение основано на документации проектов на 16 декабря 2026 года. Названия ведут к источникам."
          : "We build Chatroost. This comparison uses each project’s published documentation as of December 16, 2026. Select a name to check the source."}
      </p>
      <table className={s.comparison}>
        <caption>
          {ru ? "Четыре MCP-сервера для личного аккаунта Telegram" : "Four MCP servers for a personal Telegram account"}
        </caption>
        <thead>
          <tr>
            <th scope="col">{ru ? "Сервер" : "Server"}</th>
            <th scope="col">{ru ? "Установка" : "Setup"}</th>
            <th scope="col">{ru ? "Права" : "Permissions"}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.name}>
              <th scope="row">
                <a href={row.url}>{row.name}</a>
              </th>
              <td>{row.setup}</td>
              <td>{row.access}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <h2>{ru ? "Как выбрать под свою задачу" : "Choose by the permission you need"}</h2>
      <ul>
        <li>
          {ru ? (
            <>
              <strong>Только чтение.</strong> Начните с MCTL или выберите профиль read-only в chigwell. Проверьте, что
              запрет действует на сервере.
            </>
          ) : (
            <>
              <strong>Read-only access.</strong> Start with MCTL or configure the read-only profile in chigwell. Check
              that the server enforces the restriction.
            </>
          )}
        </li>
        <li>
          {ru ? (
            <>
              <strong>Только рабочие чаты.</strong> В Automata можно настроить отдельный токен для каждого ассистента. В
              chigwell можно ограничить доступ конкретными чатами или темами.
            </>
          ) : (
            <>
              <strong>Work chats only.</strong> Automata lets you issue different tokens to different assistants. In
              chigwell you can restrict access to specific chats or topics.
            </>
          )}
        </li>
        <li>
          {ru ? (
            <>
              <strong>Личный и рабочий аккаунты.</strong> В Chatroost можно{" "}
              <Link href="/docs/multi-account">переключать аккаунты</Link> в одном подключении. Перед отправкой
              уточните, какой аккаунт активен. Указание чата в запросе не ограничивает доступ сервера.
            </>
          ) : (
            <>
              <strong>Personal and work accounts.</strong> Chatroost lets you{" "}
              <Link href="/docs/multi-account">switch accounts</Link> in one connection. Check the active account before
              sending. Naming a chat in a prompt does not limit server access.
            </>
          )}
        </li>
      </ul>
      <h2>{ru ? "Облако или локальная установка?" : "Hosted or local?"}</h2>
      <p>
        {ru ? (
          <>
            В облаке Chatroost зашифрованная сессия хранится на сервере. Если хотите держать её на своём компьютере,
            есть <a href="https://github.com/mcp-telegram/mcp-telegram#quick-start">локальная версия</a> для клиентов с
            поддержкой stdio. При любом варианте учтите, какие данные получит выбранный ИИ-сервис при вызове
            инструмента.
          </>
        ) : (
          <>
            Chatroost Cloud stores an encrypted Telegram session on the server. To keep the session on your computer,
            use the <a href="https://github.com/mcp-telegram/mcp-telegram#quick-start">local version</a> with a client
            that supports stdio. In either case, check which tool results your AI provider receives.
          </>
        )}
      </p>
      <h2>{ru ? "Когда достаточно обычного бота?" : "When is a regular bot enough?"}</h2>
      <p>
        {ru ? (
          <>
            Если вы хотите получать команды в отдельном диалоге, рассмотрите{" "}
            <a href="https://core.telegram.org/bots/features">Telegram Bot API</a>. Для поиска старых заметок в
            «Избранном» нужен доступ к истории вашего аккаунта. Обычный бот при создании её не получает.
          </>
        ) : (
          <>
            For commands in a dedicated chat, consider the{" "}
            <a href="https://core.telegram.org/bots/features">Telegram Bot API</a>. Searching old notes in Saved
            Messages requires access to your account history. Creating a regular bot does not grant that access.
          </>
        )}
      </p>
    </>
  );
}
