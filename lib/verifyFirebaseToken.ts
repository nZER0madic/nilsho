import { createRemoteJWKSet, jwtVerify } from "jose";

// Prüft Firebase-ID-Tokens auf dem Server – ohne firebase-admin.
// Vorgehen laut Firebase-Doku ("Verify ID tokens using a third-party JWT library").

const FIREBASE_PROJECT_ID = "maschlernen";

// Öffentliche Schlüssel von Google, mit denen Firebase die Tokens signiert.
// jose lädt sie bei Bedarf und speichert sie zwischen.
const googlePublicKeys = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com"
  )
);

// Gibt die uid zurück, wenn das Token gültig ist – sonst null
export async function verifyFirebaseIdToken(idToken: string) {
  try {
    const { payload } = await jwtVerify(idToken, googlePublicKeys, {
      // Token muss von Firebase Auth für genau dieses Projekt stammen
      issuer: `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`,
      audience: FIREBASE_PROJECT_ID,
      algorithms: ["RS256"],
      // Ablaufzeit (exp) und Ausstellungszeit (iat) prüft jose automatisch
    });

    // "sub" ist die uid des Nutzers und darf nicht leer sein
    if (typeof payload.sub !== "string" || payload.sub === "") return null;

    // Anmeldezeitpunkt darf nicht in der Zukunft liegen
    const nowInSeconds = Math.floor(Date.now() / 1000);
    if (typeof payload.auth_time !== "number" || payload.auth_time > nowInSeconds) {
      return null;
    }

    return payload.sub;
  } catch {
    // Ungültige Signatur, abgelaufen, falsches Projekt usw.
    return null;
  }
}