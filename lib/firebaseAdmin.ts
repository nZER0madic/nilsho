import { getApps, initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";

// Firebase Admin läuft nur auf dem Server (in Route Handlern), nie im Browser.
// Zum Prüfen von ID-Tokens reicht die Projekt-ID – ein Service-Account ist
// dafür nicht nötig, weil Firebase die öffentlichen Schlüssel selbst lädt.
const adminApp =
  getApps()[0] ?? initializeApp({ projectId: "maschlernen" });

export const adminAuth = getAuth(adminApp);