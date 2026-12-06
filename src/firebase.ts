import { initializeApp, getApps, getApp, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  getAuth,
  GoogleAuthProvider,
  setPersistence,
  type Auth,
} from 'firebase/auth';
import { getDatabase, type Database } from 'firebase/database';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';
import appletConfig from '../firebase-applet-config.json';

export const BOOTSTRAP_ADMIN_EMAIL = 'amanuelyohannes929@gmail.com';
export const BOOTSTRAP_ADMIN_EMAILS = [
  'amanman771277@gmail.com',
  'amanuelyohannes929@gmail.com',
] as const;
export const DESIGNATED_ADMIN_PHONE = '0977127799';

export type FirebaseDatabaseBackend = 'firestore' | 'rtdb' | 'none';

interface ResolvedFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  firestoreDatabaseId?: string;
  databaseURL?: string;
}

function cleanEnv(val: string | undefined): string {
  return (val ?? '').trim().replace(/^["']|["']$/g, '');
}

function extractRtdbUrl(raw: string | undefined): string {
  const trimmed = cleanEnv(raw);
  if (!trimmed) return '';
  const match = trimmed.match(/https:\/\/[a-z0-9.-]+(?:\.firebaseio\.com|\.firebasedatabase\.app)/i);
  return match ? match[0] : '';
}

const hasProvisionedAppletConfig = Boolean(
  appletConfig.apiKey &&
    appletConfig.projectId &&
    appletConfig.appId &&
    appletConfig.projectId !== 'remixed-project-id'
);

function sanitizeFirestoreDatabaseId(raw: string | undefined): string {
  const trimmed = cleanEnv(raw);
  if (!trimmed || trimmed === '(default)') return '';
  // Reject Realtime Database URLs or markdown-formatted links passed into VITE_FIREBASE_DATABASE_ID
  if (trimmed.includes('://') || trimmed.includes('[') || !/^[a-z0-9-]+$/i.test(trimmed)) {
    return '';
  }
  return trimmed;
}

const isAiStudioRuntimeHost =
  typeof window !== 'undefined' &&
  (window.location.hostname.endsWith('.run.app') ||
    window.location.hostname.endsWith('.aistudio.google.com') ||
    window.location.hostname === 'localhost' ||
    window.location.hostname === '127.0.0.1');

const envRtdbUrl =
  extractRtdbUrl(import.meta.env.VITE_FIREBASE_DATABASE_URL) ||
  extractRtdbUrl(import.meta.env.VITE_FIREBASE_DATABASE_ID);

const forceRtdbFlag =
  cleanEnv(import.meta.env.VITE_FIREBASE_USE_RTDB).toLowerCase() === 'true';

const envConfig = {
  apiKey: cleanEnv(import.meta.env.VITE_FIREBASE_API_KEY),
  authDomain: cleanEnv(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN),
  projectId: cleanEnv(import.meta.env.VITE_FIREBASE_PROJECT_ID),
  storageBucket: cleanEnv(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET),
  messagingSenderId: cleanEnv(import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID),
  appId: cleanEnv(import.meta.env.VITE_FIREBASE_APP_ID),
  firestoreDatabaseId: sanitizeFirestoreDatabaseId(import.meta.env.VITE_FIREBASE_DATABASE_ID),
  databaseURL: envRtdbUrl,
};

const hasCompleteEnvConfig = Boolean(
  envConfig.apiKey &&
    envConfig.projectId &&
    envConfig.appId &&
    envConfig.projectId !== 'remixed-project-id'
);

const hasExplicitRtdbEnvOverride = Boolean(
  hasCompleteEnvConfig &&
    (envConfig.databaseURL ||
      forceRtdbFlag ||
      envConfig.projectId === 'social-media-54318')
);

const useEnvConfig =
  hasCompleteEnvConfig &&
  (hasExplicitRtdbEnvOverride || !(isAiStudioRuntimeHost && hasProvisionedAppletConfig));

const shouldEnvUseRtdb = Boolean(
  useEnvConfig &&
    (envConfig.databaseURL ||
      forceRtdbFlag ||
      envConfig.projectId === 'social-media-54318')
);

const resolvedConfig: ResolvedFirebaseConfig = useEnvConfig
  ? {
      apiKey: envConfig.apiKey,
      authDomain: envConfig.authDomain || `${envConfig.projectId}.firebaseapp.com`,
      projectId: envConfig.projectId,
      storageBucket: envConfig.storageBucket || `${envConfig.projectId}.firebasestorage.app`,
      messagingSenderId: envConfig.messagingSenderId,
      appId: envConfig.appId,
      firestoreDatabaseId: shouldEnvUseRtdb
        ? ''
        : envConfig.firestoreDatabaseId ||
          (envConfig.projectId === appletConfig.projectId
            ? sanitizeFirestoreDatabaseId(appletConfig.firestoreDatabaseId)
            : ''),
      databaseURL: shouldEnvUseRtdb
        ? envConfig.databaseURL || `https://${envConfig.projectId}-default-rtdb.firebaseio.com`
        : undefined,
    }
  : hasProvisionedAppletConfig
    ? {
        apiKey: appletConfig.apiKey,
        authDomain: appletConfig.authDomain,
        projectId: appletConfig.projectId,
        storageBucket: appletConfig.storageBucket,
        messagingSenderId: appletConfig.messagingSenderId,
        appId: appletConfig.appId,
        firestoreDatabaseId: sanitizeFirestoreDatabaseId(appletConfig.firestoreDatabaseId),
      }
    : {
        apiKey: envConfig.apiKey,
        authDomain: envConfig.authDomain,
        projectId: envConfig.projectId,
        storageBucket: envConfig.storageBucket,
        messagingSenderId: envConfig.messagingSenderId,
        appId: envConfig.appId,
        firestoreDatabaseId: envConfig.firestoreDatabaseId,
        databaseURL: envConfig.databaseURL || undefined,
      };

export const isFirebaseConfigured = Boolean(
  resolvedConfig.apiKey &&
    resolvedConfig.projectId &&
    resolvedConfig.appId &&
    resolvedConfig.projectId !== 'remixed-project-id'
);

export const databaseBackend: FirebaseDatabaseBackend = !isFirebaseConfigured
  ? 'none'
  : resolvedConfig.databaseURL
    ? 'rtdb'
    : 'firestore';

export const activeFirebaseConfigInfo = {
  projectId: resolvedConfig.projectId,
  authDomain: resolvedConfig.authDomain,
  firestoreDatabaseId: resolvedConfig.firestoreDatabaseId || '(default)',
  databaseURL: resolvedConfig.databaseURL || '',
  databaseBackend,
};

let app: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Firestore | null = null;
let rtdbInstance: Database | null = null;
let googleProviderInstance: GoogleAuthProvider | null = null;

if (isFirebaseConfigured) {
  app = getApps().length > 0 ? getApp() : initializeApp(resolvedConfig);
  authInstance = getAuth(app);
  void setPersistence(authInstance, browserLocalPersistence).catch(() => {});
  googleProviderInstance = new GoogleAuthProvider();
  googleProviderInstance.setCustomParameters({ prompt: 'select_account' });

  if (databaseBackend === 'rtdb') {
    rtdbInstance = getDatabase(app, resolvedConfig.databaseURL);
  } else {
    const databaseId = resolvedConfig.firestoreDatabaseId?.trim() ?? '';
    const hasCustomDatabaseId = Boolean(databaseId && databaseId !== '(default)');
    try {
      dbInstance = hasCustomDatabaseId
        ? initializeFirestore(app, { experimentalForceLongPolling: true }, databaseId)
        : initializeFirestore(app, { experimentalForceLongPolling: true });
    } catch {
      dbInstance = hasCustomDatabaseId ? getFirestore(app, databaseId) : getFirestore(app);
    }
  }
}

export const firebaseApp = app;
export const auth = authInstance;
export const db = dbInstance;
export const rtdb = rtdbInstance;
export const googleProvider = googleProviderInstance;
export const googleOAuthClientId =
  cleanEnv(import.meta.env.VITE_GOOGLE_CLIENT_ID) ||
  cleanEnv((appletConfig as { oAuthClientId?: string }).oAuthClientId);

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Database Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testConnection(): Promise<boolean> {
  if (!isFirebaseConfigured) {
    console.warn('Firebase configuration not found; running in local fallback mode.');
    return false;
  }
  if (databaseBackend === 'rtdb') {
    return Boolean(rtdb);
  }
  if (!db) {
    return false;
  }
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      await getDocFromServer(doc(db, 'test', 'connection'));
      return true;
    } catch (error) {
      const msg =
        error instanceof Error ? error.message.toLowerCase() : String(error ?? '').toLowerCase();
      const isTransientOffline =
        msg.includes('the client is offline') || msg.includes('unavailable');
      if (isTransientOffline && attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        continue;
      }
      if (
        error instanceof Error &&
        error.message.includes('the client is offline') &&
        (typeof navigator === 'undefined' || navigator.onLine !== false)
      ) {
        console.error('Please check your Firebase configuration.');
      }
      return false;
    }
  }
  return false;
}

void testConnection();
