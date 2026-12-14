import { NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebaseAdmin";

// Hinweis: firebase-admin braucht die Node.js-Laufzeit. Das ist in Next.js
// ohnehin der Standard, daher steht hier kein "export const runtime".
// (Mit cacheComponents in next.config ist diese Angabe sogar verboten.)

// Claude-Modell; lässt sich über AI_MODEL in .env.local bzw. bei Vercel überschreiben
const AI_MODEL = process.env.AI_MODEL || "claude-sonnet-5-5";

const SYSTEM_PROMPT =
  "Du bist ein hilfreicher Assistent in einer Chat-App. Antworte kurz, freundlich und auf Deutsch.";

// Grenzen gegen zu große (und teure) Anfragen
const MAX_HISTORY_MESSAGES = 20;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_OUTPUT_TOKENS = 1024;

type ChatRole = "user" | "assistant";
type ChatHistoryEntry = { role: ChatRole; content: string };

// ---------- 1. Berechtigung prüfen ----------

// Liest das Firebase-ID-Token aus dem Header "Authorization: Bearer <token>"
// und prüft es. Gibt die uid zurück oder null, wenn nicht eingeloggt.
async function getAuthenticatedUserId(request: Request) {
  const authorizationHeader = request.headers.get("authorization") ?? "";
  const match = authorizationHeader.match(/^Bearer (.+)$/);
  if (!match) return null;

  try {
    // Prüft Signatur, Ablaufzeit und dass das Token zu "maschlernen" gehört
    const decodedToken = await adminAuth.verifyIdToken(match[1]);
    return decodedToken.uid;
  } catch {
    return null;
  }
}

// ---------- 2. Eingabe prüfen ----------

// Nimmt nur gültige Einträge an und kürzt auf die letzten Nachrichten
function parseHistory(body: unknown): ChatHistoryEntry[] | null {
  if (typeof body !== "object" || body === null) return null;
  const rawMessages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(rawMessages)) return null;

  const validMessages: ChatHistoryEntry[] = [];
  for (const entry of rawMessages) {
    if (typeof entry !== "object" || entry === null) continue;
    const { role, content } = entry as { role?: unknown; content?: unknown };
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") continue;
    const trimmedContent = content.trim().slice(0, MAX_MESSAGE_LENGTH);
    if (trimmedContent) validMessages.push({ role, content: trimmedContent });
  }

  const recentMessages = validMessages.slice(-MAX_HISTORY_MESSAGES);

  // Der Verlauf muss mit einer Nutzer-Nachricht beginnen …
  while (recentMessages.length > 0 && recentMessages[0].role !== "user") {
    recentMessages.shift();
  }
  // … und mit einer Nutzer-Nachricht enden, sonst gibt es nichts zu beantworten
  if (recentMessages.length === 0) return null;
  if (recentMessages[recentMessages.length - 1].role !== "user") return null;

  // Aufeinanderfolgende Nachrichten derselben Rolle zusammenfassen
  // (z. B. wenn eine frühere KI-Antwort fehlgeschlagen ist)
  const mergedMessages: ChatHistoryEntry[] = [];
  for (const message of recentMessages) {
    const lastMessage = mergedMessages[mergedMessages.length - 1];
    if (lastMessage && lastMessage.role === message.role) {
      lastMessage.content += `\n\n${message.content}`;
    } else {
      mergedMessages.push({ ...message });
    }
  }
  return mergedMessages;
}

// ---------- 3. Claude aufrufen (Anthropic Messages API) ----------

async function askAnthropic(history: ChatHistoryEntry[]) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY fehlt");

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      max_tokens: MAX_OUTPUT_TOKENS,
      system: SYSTEM_PROMPT,
      messages: history,
    }),
  });

  if (!response.ok) {
    throw new Error(`Anthropic-Fehler ${response.status}: ${await response.text()}`);
  }

  const data = (await response.json()) as {
    content?: { type: string; text?: string }[];
  };
  // Die Antwort kann aus mehreren Blöcken bestehen – nur Text übernehmen
  return (data.content ?? [])
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text)
    .join("\n")
    .trim();
}

// ---------- Route: POST /api/chat ----------

export async function POST(request: Request) {
  // Nicht eingeloggt → 401, die KI wird gar nicht erst aufgerufen
  const userId = await getAuthenticatedUserId(request);
  if (!userId) {
    return NextResponse.json({ error: "Nicht angemeldet." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Ungültige Anfrage." }, { status: 400 });
  }

  const history = parseHistory(body);
  if (!history) {
    return NextResponse.json({ error: "Keine Nachricht gefunden." }, { status: 400 });
  }

  try {
    const reply = await askAnthropic(history);

    if (!reply) {
      return NextResponse.json({ error: "Die KI hat keine Antwort geliefert." }, { status: 502 });
    }
    return NextResponse.json({ reply });
  } catch (error) {
    // Details nur ins Server-Log (Terminal bzw. Vercel-Logs), nicht an den Browser
    console.error(`[api/chat] uid=${userId}`, error);
    return NextResponse.json({ error: "Die KI ist gerade nicht erreichbar." }, { status: 502 });
  }
}