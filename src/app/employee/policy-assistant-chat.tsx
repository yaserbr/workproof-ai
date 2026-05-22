"use client";

import { useMemo, useState } from "react";
import { MessageSquare, Send, X } from "lucide-react";

const SERVICE_DOWN_MESSAGE = "Policy Assistant is currently unavailable.";

type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  sources?: string[];
};

type AskResponse = {
  answer?: string;
  sources?: string[];
  fallback?: boolean;
  error?: string;
};

export function PolicyAssistantChat() {
  const [isOpen, setIsOpen] = useState(false);
  const [question, setQuestion] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "intro",
      role: "assistant",
      text: "Ask me about company policies. I only answer from uploaded policy documents.",
    },
  ]);

  const canSend = useMemo(() => {
    return question.trim().length > 0 && !isSending;
  }, [question, isSending]);

  async function onSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const prompt = question.trim();
    if (!prompt || isSending) return;

    setIsSending(true);
    setQuestion("");

    const userMessage: ChatMessage = {
      id: `${Date.now()}_user`,
      role: "user",
      text: prompt,
    };
    setMessages((prev) => [...prev, userMessage]);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ question: prompt }),
      });

      const payload = (await response.json()) as AskResponse;

      if (!response.ok) {
        const errorText =
          typeof payload.error === "string" && payload.error
            ? payload.error
            : response.status === 503
              ? SERVICE_DOWN_MESSAGE
              : "Could not process your question.";

        setMessages((prev) => [
          ...prev,
          {
            id: `${Date.now()}_assistant_error`,
            role: "assistant",
            text: errorText,
          },
        ]);
        return;
      }

      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}_assistant`,
          role: "assistant",
          text: payload.answer || "No answer returned.",
          sources: payload.sources ?? [],
        },
      ]);
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: `${Date.now()}_assistant_error`,
          role: "assistant",
          text: SERVICE_DOWN_MESSAGE,
        },
      ]);
    } finally {
      setIsSending(false);
    }
  }

  return (
    <>
      {isOpen ? (
        <section className="fixed bottom-24 right-4 z-50 flex h-[70vh] min-h-[360px] w-[calc(100vw-2rem)] max-w-[380px] flex-col overflow-hidden rounded-2xl border border-zinc-200 bg-white shadow-2xl sm:right-6 sm:h-[560px]">
          <header className="flex items-center justify-between border-b border-zinc-200 bg-emerald-700 px-4 py-3 text-white">
            <div>
              <h2 className="text-sm font-semibold">Policy Assistant</h2>
              <p className="text-xs text-emerald-100">Company policy answers only</p>
            </div>
            <button
              type="button"
              onClick={() => setIsOpen(false)}
              className="inline-flex size-8 items-center justify-center rounded-md text-white/90 transition hover:bg-emerald-800 hover:text-white"
              aria-label="Minimize policy assistant"
            >
              <X className="size-4" />
            </button>
          </header>

          <div className="flex-1 space-y-3 overflow-y-auto bg-stone-50 p-3">
            {messages.map((message) => (
              <article
                key={message.id}
                className={`rounded-lg border p-3 ${
                  message.role === "user"
                    ? "ml-8 border-emerald-200 bg-emerald-50"
                    : "mr-8 border-zinc-200 bg-white"
                }`}
              >
                <p className="text-xs font-semibold uppercase tracking-[0.08em] text-zinc-500">
                  {message.role === "user" ? "Employee" : "Assistant"}
                </p>
                <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-zinc-800">
                  {message.text}
                </p>
                {message.sources?.length ? (
                  <p className="mt-2 text-xs text-zinc-500">
                    Source: {message.sources.join(", ")}
                  </p>
                ) : null}
              </article>
            ))}
          </div>

          <form onSubmit={onSubmit} className="border-t border-zinc-200 bg-white p-3">
            <div className="flex items-center gap-2">
              <input
                value={question}
                onChange={(event) => setQuestion(event.target.value)}
                placeholder="Ask a policy question..."
                className="h-10 w-full rounded-md border border-zinc-300 px-3 text-sm outline-none focus:border-emerald-700"
              />
              <button
                type="submit"
                disabled={!canSend}
                className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-md bg-emerald-700 px-3 text-sm font-semibold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-zinc-300"
              >
                <Send className="size-4" />
                <span className="hidden sm:inline">{isSending ? "Sending..." : "Send"}</span>
              </button>
            </div>
          </form>
        </section>
      ) : null}

      <button
        type="button"
        onClick={() => setIsOpen((value) => !value)}
        className="fixed bottom-6 right-6 z-50 inline-flex size-14 items-center justify-center rounded-full bg-emerald-700 text-white shadow-xl transition hover:bg-emerald-800"
        aria-label={isOpen ? "Close policy assistant" : "Open policy assistant"}
      >
        {isOpen ? <X className="size-6" /> : <MessageSquare className="size-6" />}
      </button>
    </>
  );
}
