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
  onValue,
  orderByKey,
  push,
  query,
  ref,
  remove,
  serverTimestamp,
} from "firebase/database";
import { auth, database } from "@/lib/firebase";

// Platzhalter-Antwort, bis der KI-Agent angebunden ist
const PLACEHOLDER_REPLY = "Dankeschön. Ich kümmere mich später drum.";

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
  useEffect(() => {
    if (!user) return;

    // Push-IDs von Firebase sind zeitlich sortiert – orderByKey reicht daher
    const messagesQuery = query(
      ref(database, getMessagesPath(user.uid)),
      orderByKey()
    );

    const unsubscribe = onValue(
      messagesQuery,
      (snapshot) => {
        const loadedMessages: ChatMessage[] = [];
        snapshot.forEach((childSnapshot) => {
          const value = childSnapshot.val();
          loadedMessages.push({
            id: childSnapshot.key ?? "",
            role: value.role === "assistant" ? "assistant" : "user",
            text: String(value.text ?? ""),
            createdAt: typeof value.createdAt === "number" ? value.createdAt : null,
          });
        });
        setMessages(loadedMessages);
      },
      (error) => {
        setErrorMessage(`Chat konnte nicht geladen werden: ${error.message}`);
      }
    );

    // Listener beim Verlassen der Seite oder Nutzerwechsel abmelden
    return unsubscribe;
  }, [user]);

  // Bei neuen Nachrichten automatisch nach unten scrollen
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages]);

  async function sendMessage() {
    if (!user || isSending) return;

    const trimmedText = draftText.trim();
    if (!trimmedText) return;

    setIsSending(true);
    setErrorMessage("");
    const messagesRef = ref(database, getMessagesPath(user.uid));

    try {
      // 1. Nachricht des Nutzers speichern
      await push(messagesRef, {
        role: "user",
        text: trimmedText,
        createdAt: serverTimestamp(),
      });
      // Eingabefeld erst leeren, wenn das Speichern geklappt hat
      setDraftText("");

      // 2. Platzhalter-Antwort speichern.
      // Hier wird später der Aufruf des KI-Agenten eingesetzt.
      await push(messagesRef, {
        role: "assistant",
        text: PLACEHOLDER_REPLY,
        createdAt: serverTimestamp(),
      });
    } catch {
      setErrorMessage("Nachricht konnte nicht gespeichert werden.");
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

  if (isLoading) {
    return (
      <main className="flex min-h-screen items-center justify-center text-zinc-500">
        Lädt …
      </main>
    );
  }

  return (
    <main className="mx-auto flex h-screen w-full max-w-3xl flex-col gap-4 p-4 sm:p-8">
      {/* ---------- Kopfzeile ---------- */}
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-zinc-900">Chat</h1>
          <p className="text-sm text-zinc-500">
            Angemeldet als <span className="font-medium">{user?.email}</span>
          </p>
        </div>
        <div className="flex gap-2">
          <button
            type="button"
            onClick={handleClearChat}
            disabled={messages.length === 0}
            className="h-10 rounded-full border border-sky-300 px-4 text-sm font-medium text-sky-700 transition-colors hover:bg-sky-50 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Chat löschen
          </button>
          <button
            type="button"
            onClick={handleSignOut}
            className="h-10 rounded-full border border-[#ff4fa3] px-4 text-sm font-medium text-[#ff4fa3] transition-colors hover:bg-[#ff4fa3] hover:text-white"
          >
            Abmelden
          </button>
        </div>
      </header>

      {/* ---------- Chat-Fenster mit Nachrichten-Historie ---------- */}
      <section className="flex flex-1 flex-col gap-3 overflow-y-auto rounded-3xl border border-sky-100 bg-sky-50/60 p-4">
        {messages.length === 0 ? (
          <p className="m-auto text-sm text-zinc-400">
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
                      ? "rounded-br-sm bg-[#ff4fa3] text-white"
                      : "rounded-bl-sm border border-sky-100 bg-white text-zinc-800"
                  }`}
                >
                  {message.text}
                </div>
                <span className="mt-1 px-1 text-xs text-zinc-400">
                  {formatTime(message.createdAt)}
                </span>
              </div>
            );
          })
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
          className="max-h-40 flex-1 resize-none rounded-2xl border border-sky-200 bg-white px-4 py-3 text-zinc-900 outline-none transition placeholder:text-zinc-400 focus:border-[#ff4fa3] focus:ring-4 focus:ring-[#ff4fa3]/20"
        />
        <button
          type="submit"
          disabled={isSending || draftText.trim() === ""}
          className="h-12 rounded-2xl bg-[#ff4fa3] px-6 font-semibold text-white transition hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-50"
        >
          Senden
        </button>
      </form>
    </main>
  );
}