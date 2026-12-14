"use client";

import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { useRouter } from "next/navigation";
import { onAuthStateChanged, signOut, type User } from "firebase/auth";
import {
  onChildAdded,
  onChildChanged,
  onChildRemoved,
  orderByChild,
  push,
  query,
  ref,
  remove,
  serverTimestamp,
  type DataSnapshot,
} from "firebase/database";
import { auth, database } from "@/lib/firebase";

// So viele der letzten Nachrichten gehen als Kontext an die KI
const HISTORY_LIMIT = 20;

// Fragt die KI über die eigene API-Route /api/chat.
// Das Firebase-ID-Token beweist dem Server, dass der Nutzer eingeloggt ist.
async function requestAiReply(
  user: User,
  history: { role: ChatRole; content: string }[]
) {
  const idToken = await user.getIdToken();

  const response = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${idToken}`,
    },
    body: JSON.stringify({ messages: history }),
  });

  const data = (await response.json().catch(() => ({}))) as {
    reply?: string;
    error?: string;
  };
  if (!response.ok || !data.reply) {
    throw new Error(data.error ?? "Die KI hat nicht geantwortet.");
  }
  return data.reply;
}

// Horizontale Streifen in der unteren Hälfte der Sonne, typisch für den 80er-Look
// (gleiche Dekoration wie auf /auth)
const SUN_STRIPE_MASK =
  "linear-gradient(to bottom, #000 0 55%, transparent 55% 59%, #000 59% 67%, transparent 67% 72%, #000 72% 79%, transparent 79% 85%, #000 85% 90%, transparent 90% 97%, #000 97%)";
const GRID_FADE_MASK = "linear-gradient(to top, #000 30%, transparent)";

type ChatRole = "user" | "assistant";

type ChatMessage = {
  id: string;
  role: ChatRole;
  text: string;
  createdAt: number | null;
};

// Jeder Nutzer bekommt einen eigenen Bereich in der Datenbank:
// chats/<uid>/messages/<messageId>
function getChatPath(userId: string) {
  return `chats/${userId}`;
}

function getMessagesPath(userId: string) {
  return `${getChatPath(userId)}/messages`;
}

// Wandelt einen Datenbank-Eintrag in eine ChatMessage um
function snapshotToMessage(snapshot: DataSnapshot): ChatMessage {
  const value = snapshot.val();
  return {
    id: snapshot.key ?? "",
    role: value.role === "assistant" ? "assistant" : "user",
    text: String(value.text ?? ""),
    createdAt: typeof value.createdAt === "number" ? value.createdAt : null,
  };
}

// Sortiert nach Zeitstempel. Bei gleichem Zeitstempel entscheidet die
// Push-ID, die Firebase ebenfalls zeitlich aufsteigend vergibt.
function sortMessagesByTimestamp(messageList: ChatMessage[]) {
  return [...messageList].sort((first, second) => {
    const firstTime = first.createdAt ?? Number.MAX_SAFE_INTEGER;
    const secondTime = second.createdAt ?? Number.MAX_SAFE_INTEGER;
    if (firstTime !== secondTime) return firstTime - secondTime;
    // Kein localeCompare: Push-IDs müssen nach Zeichencode verglichen werden
    if (first.id < second.id) return -1;
    if (first.id > second.id) return 1;
    return 0;
  });
}

// Zeitstempel als Uhrzeit, z. B. "14:05"
function formatTime(timestamp: number | null) {
  if (!timestamp) return "";
  return new Date(timestamp).toLocaleTimeString("de-DE", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function HomePage() {
  const router = useRouter();
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draftText, setDraftText] = useState("");
  const [isSending, setIsSending] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  // Unsichtbares Element am Ende der Liste – dorthin wird gescrollt
  const messagesEndRef = useRef<HTMLDivElement>(null);

  // Prüft den Anmeldestatus. Nicht angemeldet → weiter zur Anmeldeseite.
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      if (!currentUser) {
        router.replace("/auth");
        return;
      }
      setUser(currentUser);
      setIsLoading(false);
    });
    return unsubscribe;
  }, [router]);

  // Realtime-Listener: Jede Änderung am Chat (neue Nachricht, Löschen,
  // Änderung aus einem anderen Tab oder später vom KI-Agenten) landet sofort hier.
  // Statt immer den ganzen Chat neu zu laden (onValue), kommt pro Ereignis
  // nur die betroffene Nachricht an.
  useEffect(() => {
    if (!user) return;

    // Die Datenbank liefert die Nachrichten nach createdAt sortiert.
    // Dafür braucht es ".indexOn": ["createdAt"] in den Database Rules.
    const messagesQuery = query(
      ref(database, getMessagesPath(user.uid)),
      orderByChild("createdAt")
    );

    function handleListenerError(error: Error) {
      setErrorMessage(`Chat konnte nicht geladen werden: ${error.message}`);
    }

    // Neue Nachricht: wird beim Start einmal pro vorhandener Nachricht
    // aufgerufen, danach für jede neu hinzukommende
    const unsubscribeAdded = onChildAdded(
      messagesQuery,
      (snapshot) => {
        const addedMessage = snapshotToMessage(snapshot);
        setMessages((previousMessages) =>
          sortMessagesByTimestamp([
            // Doppelte Einträge vermeiden
            ...previousMessages.filter((message) => message.id !== addedMessage.id),
            addedMessage,
          ])
        );
      },
      handleListenerError
    );

    // Geänderte Nachricht: passiert z. B., wenn der Server den echten
    // Zeitstempel bestätigt (lokal steht zuerst nur ein Schätzwert)
    const unsubscribeChanged = onChildChanged(
      messagesQuery,
      (snapshot) => {
        const changedMessage = snapshotToMessage(snapshot);
        setMessages((previousMessages) =>
          sortMessagesByTimestamp(
            previousMessages.map((message) =>
              message.id === changedMessage.id ? changedMessage : message
            )
          )
        );
      },
      handleListenerError
    );

    // Gelöschte Nachricht: beim "Chat löschen" kommt das für jede Nachricht
    const unsubscribeRemoved = onChildRemoved(
      messagesQuery,
      (snapshot) => {
        setMessages((previousMessages) =>
          previousMessages.filter((message) => message.id !== snapshot.key)
        );
      },
      handleListenerError
    );

    // Alle drei Listener beim Verlassen der Seite oder Nutzerwechsel abmelden
    // und die Anzeige leeren, damit kein fremder Chat stehen bleibt
    return () => {
      unsubscribeAdded();
      unsubscribeChanged();
      unsubscribeRemoved();
      setMessages([]);
    };
  }, [user]);

  // Bei neuen Nachrichten (und beim "KI schreibt …"-Hinweis) nach unten scrollen
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, isSending]);

  async function sendMessage() {
    if (!user || isSending) return;

    const trimmedText = draftText.trim();
    if (!trimmedText) return;

    setIsSending(true);
    setErrorMessage("");
    const messagesRef = ref(database, getMessagesPath(user.uid));

    // Verlauf für die KI: bisherige Nachrichten plus die neue
    const history = [
      ...messages.map((message) => ({ role: message.role, content: message.text })),
      { role: "user" as const, content: trimmedText },
    ].slice(-HISTORY_LIMIT);

    try {
      // 1. Nachricht des Nutzers speichern
      await push(messagesRef, {
        role: "user",
        text: trimmedText,
        createdAt: serverTimestamp(),
      });
      // Eingabefeld erst leeren, wenn das Speichern geklappt hat
      setDraftText("");
    } catch {
      setErrorMessage("Nachricht konnte nicht gespeichert werden.");
      setIsSending(false);
      return;
    }

    try {
      // 2. KI fragen und die Antwort ebenfalls in Firebase speichern.
      // Der Realtime-Listener zeigt sie dann automatisch an.
      const reply = await requestAiReply(user, history);
      await push(messagesRef, {
        role: "assistant",
        text: reply,
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      setErrorMessage(
        error instanceof Error ? error.message : "Die KI hat nicht geantwortet."
      );
    } finally {
      setIsSending(false);
    }
  }

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    void sendMessage();
  }

  // Enter = absenden, Shift+Enter = neue Zeile
  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    // isComposing: verhindert Absenden während einer Eingabe per IME (z. B. Japanisch)
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void sendMessage();
    }
  }

  async function handleClearChat() {
    if (!user) return;
    if (!window.confirm("Den gesamten Chatverlauf wirklich löschen?")) return;

    setErrorMessage("");
    try {
      // Entfernt den kompletten Chat-Knoten des Nutzers.
      // Der Realtime-Listener bekommt das mit und leert die Anzeige.
      await remove(ref(database, getChatPath(user.uid)));
    } catch {
      setErrorMessage("Chat konnte nicht gelöscht werden.");
    }
  }

  async function handleSignOut() {
    // Nach dem Abmelden leitet onAuthStateChanged automatisch zu /auth
    await signOut(auth);
  }

  // Hintergrund wie auf /auth: Verlauf von Hellblau zu Rosa
  const backgroundClassName =
    "relative flex h-screen items-center justify-center overflow-hidden bg-gradient-to-b from-[#9be7ff] via-[#d6f4ff] to-[#ffd1ea] px-4 py-6 font-sans sm:py-10";

  if (isLoading) {
    return (
      <main className={backgroundClassName}>
        <p className="relative z-10 font-semibold text-sky-900/70">Lädt …</p>
      </main>
    );
  }

  return (
    <main className={backgroundClassName}>
      {/* ---------- Dekoration: Retro-Sonne ---------- */}
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-[8%] h-80 w-80 -translate-x-1/2 rounded-full opacity-80"
        style={{
          background: "linear-gradient(to bottom, #ff4fa3, #ff8ac4 45%, #ffb86b)",
          maskImage: SUN_STRIPE_MASK,
          WebkitMaskImage: SUN_STRIPE_MASK,
        }}
      />

      {/* ---------- Dekoration: Neon-Gitterboden ---------- */}
      <div
        aria-hidden
        className="pointer-events-none absolute -bottom-10 left-1/2 h-72 w-[200%] -translate-x-1/2"
        style={{
          backgroundImage:
            "linear-gradient(rgba(255,79,163,0.45) 2px, transparent 2px), linear-gradient(90deg, rgba(255,79,163,0.45) 2px, transparent 2px)",
          backgroundSize: "60px 40px",
          transform: "translateX(-50%) perspective(400px) rotateX(60deg)",
          transformOrigin: "bottom",
          maskImage: GRID_FADE_MASK,
          WebkitMaskImage: GRID_FADE_MASK,
        }}
      />

      {/* ---------- Karte mit Glas-Effekt ---------- */}
      <div className="relative z-10 flex h-full w-full max-w-3xl flex-col gap-4 rounded-3xl border border-white/70 bg-white/65 p-4 shadow-[0_0_50px_rgba(255,79,163,0.30)] backdrop-blur-xl sm:p-8">
        {/* ---------- Kopfzeile ---------- */}
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="bg-gradient-to-r from-[#1cb5e0] to-[#ff4fa3] bg-clip-text text-4xl font-extrabold tracking-tight text-transparent">
              Chat
            </h1>
            <p className="mt-1 text-sm text-sky-900/70">
              Angemeldet als <span className="font-semibold">{user?.email}</span>
            </p>
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={handleClearChat}
              disabled={messages.length === 0}
              className="h-10 rounded-full bg-sky-100/80 px-4 text-sm font-semibold text-sky-800/80 transition-all hover:bg-white hover:text-[#ff4fa3] hover:shadow-[0_2px_12px_rgba(255,79,163,0.35)] disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-sky-100/80 disabled:hover:text-sky-800/80 disabled:hover:shadow-none"
            >
              Chat löschen
            </button>
            <button
              type="button"
              onClick={handleSignOut}
              className="h-10 rounded-full border border-[#ff4fa3] px-4 text-sm font-semibold text-[#ff4fa3] transition-colors hover:bg-[#ff4fa3] hover:text-white"
            >
              Abmelden
            </button>
          </div>
        </header>

        {/* ---------- Chat-Fenster mit Nachrichten-Historie ---------- */}
        <section className="flex flex-1 flex-col gap-3 overflow-y-auto rounded-2xl border border-sky-200 bg-white/50 p-4">
          {messages.length === 0 ? (
            <p className="m-auto text-sm text-sky-900/60">
              Noch keine Nachrichten. Schreib unten etwas, um zu starten.
            </p>
          ) : (
            messages.map((message) => {
              const isOwnMessage = message.role === "user";
              return (
                <div
                  key={message.id}
                  className={`flex flex-col ${isOwnMessage ? "items-end" : "items-start"}`}
                >
                  {/* whitespace-pre-wrap: Zeilenumbrüche aus Shift+Enter bleiben sichtbar */}
                  <div
                    className={`max-w-[80%] whitespace-pre-wrap break-words rounded-2xl px-4 py-2 ${
                      isOwnMessage
                        ? "rounded-br-sm bg-gradient-to-r from-[#ff4fa3] to-[#ff7ac0] text-white shadow-[0_4px_16px_rgba(255,79,163,0.35)]"
                        : "rounded-bl-sm border border-sky-200 bg-white/90 text-sky-950"
                    }`}
                  >
                    {message.text}
                  </div>
                  <span className="mt-1 px-1 text-xs text-sky-900/50">
                    {formatTime(message.createdAt)}
                  </span>
                </div>
              );
            })
          )}
          {/* Hinweis, solange auf die KI gewartet wird */}
          {isSending && (
            <div className="flex items-start">
              <div className="animate-pulse rounded-2xl rounded-bl-sm border border-sky-200 bg-white/90 px-4 py-2 text-sky-900/60">
                KI schreibt …
              </div>
            </div>
          )}
          <div ref={messagesEndRef} />
        </section>

        {/* ---------- Fehlermeldung ---------- */}
        {errorMessage && (
          <p className="rounded-2xl border border-[#ff4fa3]/40 bg-[#ff4fa3]/10 px-4 py-2 text-sm text-[#c2185b]">
            {errorMessage}
          </p>
        )}

        {/* ---------- Eingabe ---------- */}
        <form onSubmit={handleSubmit} className="flex items-end gap-2">
          <textarea
            value={draftText}
            onChange={(event) => setDraftText(event.target.value)}
            onKeyDown={handleKeyDown}
            rows={2}
            placeholder="Nachricht schreiben … (Shift+Enter für neue Zeile)"
            className="max-h-40 flex-1 resize-none rounded-2xl border border-sky-200 bg-white/80 px-4 py-3 text-sky-950 outline-none transition placeholder:text-sky-300 focus:border-[#ff4fa3] focus:ring-4 focus:ring-[#ff4fa3]/20"
          />
          <button
            type="submit"
            disabled={isSending || draftText.trim() === ""}
            className="h-12 rounded-2xl bg-gradient-to-r from-[#ff4fa3] to-[#ff7ac0] px-6 font-semibold text-white shadow-[0_6px_24px_rgba(255,79,163,0.45)] transition hover:shadow-[0_8px_32px_rgba(255,79,163,0.65)] hover:brightness-105 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSending ? "…" : "Senden"}
          </button>
        </form>
      </div>
    </main>
  );
}