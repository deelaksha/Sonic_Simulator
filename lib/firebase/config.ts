/**
 * Firebase initialization and configuration manager
 * Supports both environment variables (.env.local) and in-browser settings.
 */
import type { FirebaseApp } from "firebase/app";
import type { Firestore } from "firebase/firestore";
import { FirebaseConfigOptions } from "./types";
import { getAppStorage } from "./storage-fallback";

const LOCAL_STORAGE_KEY = "sonic_simulator_firebase_config";

/** Default project configuration provided by the user */
export const DEFAULT_FIREBASE_CONFIG: FirebaseConfigOptions = {
  apiKey: "AIzaSyCxne-6ZiUy9xzNsNYoDVs3IgfkVWDjILk",
  authDomain: "switch-1c596.firebaseapp.com",
  projectId: "switch-1c596",
  storageBucket: "switch-1c596.firebasestorage.app",
  messagingSenderId: "350577881833",
  appId: "1:350577881833:web:cfb435763da186aeb9f678",
  measurementId: "G-KJVQCWBFNS",
};

export function getStoredFirebaseConfig(): FirebaseConfigOptions | null {
  const storage = getAppStorage();
  try {
    const raw = storage.getItem(LOCAL_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed.apiKey && parsed.projectId) {
        return parsed as FirebaseConfigOptions;
      }
    }
  } catch (err) {
    console.warn("Failed to read Firebase config from localStorage", err);
  }

  return getEnvFirebaseConfig() || DEFAULT_FIREBASE_CONFIG;
}

/** The user entered their own Firebase project, so nobody else's data is in it. */
export const usesOwnProject = () => !!getAppStorage().getItem(LOCAL_STORAGE_KEY);

export function getEnvFirebaseConfig(): FirebaseConfigOptions | null {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY;
  const projectId = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;

  if (apiKey && projectId) {
    return {
      apiKey,
      authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN || DEFAULT_FIREBASE_CONFIG.authDomain,
      projectId,
      storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || DEFAULT_FIREBASE_CONFIG.storageBucket,
      messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID || DEFAULT_FIREBASE_CONFIG.messagingSenderId,
      appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID || DEFAULT_FIREBASE_CONFIG.appId,
      measurementId: process.env.NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID || DEFAULT_FIREBASE_CONFIG.measurementId,
    };
  }
  return DEFAULT_FIREBASE_CONFIG;
}

export function saveStoredFirebaseConfig(config: FirebaseConfigOptions | null): void {
  const storage = getAppStorage();
  if (!config) {
    storage.removeItem(LOCAL_STORAGE_KEY);
  } else {
    storage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(config));
  }
}

/** NEXT_PUBLIC_CLOUD=off keeps every lab in the browser (and the test suite away from the live database). */
export const cloudDisabled = () => process.env.NEXT_PUBLIC_CLOUD === "off";

/** Loaded on first use: the Firebase client is large, and a lab that stays in the browser never needs it. */
export async function getFirestoreDb(): Promise<Firestore> {
  const config = getStoredFirebaseConfig()!;
  const [{ initializeApp, getApps }, { getFirestore }] = await Promise.all([import("firebase/app"), import("firebase/firestore")]);
  // One app per project, so that changing the project in the settings works without a reload.
  const name = `${config.projectId}/${config.apiKey}`;
  let app = getApps().find((a) => a.name === name);
  if (!app) {
    app = initializeApp(config, name);
    if (typeof window !== "undefined") void startAnalytics(app);
  }
  return getFirestore(app);
}

async function startAnalytics(app: FirebaseApp): Promise<void> {
  try {
    const { initializeAnalytics, isSupported } = await import("firebase/analytics");
    if (await isSupported()) initializeAnalytics(app);
  } catch (err) {
    console.debug("Firebase analytics not supported in current environment", err);
  }
}

export function isFirebaseConfigured(): boolean {
  if (cloudDisabled()) return false;
  const config = getStoredFirebaseConfig();
  return Boolean(config && config.apiKey && config.projectId);
}
