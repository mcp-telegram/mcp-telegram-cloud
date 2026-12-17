"use client";

/** Landing FAQ accordion — one panel open at a time, the first open initially.
 *
 * Answers can carry links/code, so each item supplies a ReactNode rather than a
 * plain string. Built on native <button> + aria-expanded/aria-controls instead
 * of <details> so the single-open behaviour and the chevron rotation are driven
 * by the same state. */

import type { ReactNode } from "react";
import { useEffect, useId, useState } from "react";
import { TbChevronDown } from "react-icons/tb";
import s from "@/app/landing.module.css";

export type FaqEntry = { id?: string; question: string; answer: ReactNode };

export function FaqAccordion({ items }: { items: FaqEntry[] }) {
  const [open, setOpen] = useState(0);
  const baseId = useId();

  useEffect(() => {
    function openLinkedAnswer() {
      const id = window.location.hash.slice(1);
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return;
      setOpen(index);
      requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView({ block: "center" }));
    }
    openLinkedAnswer();
    window.addEventListener("hashchange", openLinkedAnswer);
    return () => window.removeEventListener("hashchange", openLinkedAnswer);
  }, [items]);

  return (
    <div className={s.faqList}>
      {items.map((item, i) => {
        const isOpen = open === i;
        const panelId = `${baseId}-panel-${i}`;
        const buttonId = `${baseId}-button-${i}`;
        return (
          <div id={item.id} key={item.question} className={s.faqItem}>
            <button
              type="button"
              id={buttonId}
              className={s.faqQuestion}
              aria-expanded={isOpen}
              aria-controls={panelId}
              onClick={() => setOpen(isOpen ? -1 : i)}
            >
              {item.question}
              <TbChevronDown size={20} aria-hidden className={`${s.faqChevron} ${isOpen ? s.faqChevronOpen : ""}`} />
            </button>
            {/* Always rendered, hidden when collapsed: answers stay in the server HTML
                for search engines, text readers and copy-paste. */}
            <section id={panelId} aria-labelledby={buttonId} className={s.faqAnswer} hidden={!isOpen}>
              {item.answer}
            </section>
          </div>
        );
      })}
    </div>
  );
}
