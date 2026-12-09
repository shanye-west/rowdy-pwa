import { isNative } from "./native/platform";
import { initializeApp } from "firebase/app";
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager } from "firebase/firestore";
import { getFunctions } from "firebase/functions";
import { 
  getAuth,
  initializeAuth,
  setPersistence,
  browserLocalPersistence,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  type User
} from "firebase/auth";

const firebaseConfig = {
  apiKey: import.meta.env.VITE_API_KEY as string,
  authDomain: import.meta.env.VITE_AUTH_DOMAIN as string,
  projectId: import.meta.env.VITE_PROJECT_ID as string,
  storageBucket: import.meta.env.VITE_STORAGE_BUCKET as string,
  messagingSenderId: import.meta.env.VITE_MESSAGING_SENDER_ID as string,
  appId: import.meta.env.VITE_APP_ID as string,
  measurementId: import.meta.env.VITE_MEASUREMENT_ID as string | undefined,
};

export const app = initializeApp(firebaseConfig);

// Email/password in WKWebView needs persistence, but no browser redirect iframe.
export const auth = isNative()
  ? initializeAuth(app, { persistence: browserLocalPersistence })
  : getAuth(app);
export const functions = getFunctions(app);

// Initialize Firestore with modern persistence API
// - persistentLocalCache: Enables IndexedDB persistence for offline support
// - persistentMultipleTabManager: Allows multiple tabs to share the same cache
// This is critical for golf courses with spotty cell coverage
// - experimentalAutoDetectLongPolling: on flaky networks/proxies/WebViews the
//   streaming WebChannel can stall, delaying the first connection (and the
//   first snapshot) after a hard reload — which is what leaves pages spinning.
//   Auto-detect falls back to long-polling when streaming is blocked, so the
//   connection establishes far more reliably on spotty coverage.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({
    tabManager: persistentMultipleTabManager()
  }),
  ...(isNative()
    ? { experimentalForceLongPolling: true }
    : { experimentalAutoDetectLongPolling: true }),
});

// Export auth utilities for use in AuthContext
export {
  setPersistence,
  browserLocalPersistence,
  signInWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut,
  onAuthStateChanged,
  type User
};