import React, { useState, useEffect, useRef, useMemo, useCallback, Suspense } from 'react';
import { Loader2, RefreshCw, Trash2, RotateCcw, X } from 'lucide-react';
import { VERSION } from './version';
import { Layout } from './components/Layout';
import { PinPad } from './components/PinPad';
import { AppState, UserRole, Supervisor, Client, Visit, QRCodeBatch, SystemSettings, SystemUser, RegistrationRules, WorkWeek, DeviceMetadata, Financiera, GuarantorRange, Guarantor, ApiKey, ApiPermission, Guarantee } from './types';
import { ADMIN_PIN, SUPER_ADMIN_NAME, normalizePersonName, buildSearchTokens } from './constants';

const AdminPanel = React.lazy(() =>
  import('./components/AdminPanel').then((m) => ({ default: m.AdminPanel }))
);
const SupervisorPanel = React.lazy(() =>
  import('./components/SupervisorPanel').then((m) => ({ default: m.SupervisorPanel }))
);
import { db, auth } from './services/firebase';
import { signInAnonymously, onAuthStateChanged } from 'firebase/auth';
import { getDeviceMetadata } from './services/deviceService';
import { 
  collection, 
  onSnapshot, 
  addDoc, 
  setDoc, 
  deleteDoc, 
  doc, 
  query, 
  orderBy,
  updateDoc,
  getDoc,
  getDocs,
  where,
  writeBatch,
  limit,
  runTransaction,
  deleteField,
  arrayUnion,
  FieldValue
} from 'firebase/firestore';

const CURRENT_APP_VERSION = "8.0-SYNC-FIX";
const SUPERVISOR_SESSION_KEY = "visor_sup_session_v1";

interface SavedSupervisorSession {
  supervisorId: string;
  lastActivityAt: number;
}

const readSupervisorSession = (): SavedSupervisorSession | null => {
  try {
    const raw = localStorage.getItem(SUPERVISOR_SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.supervisorId === 'string' && typeof parsed.lastActivityAt === 'number') {
      return parsed;
    }
  } catch {
    // Ignore storage errors (e.g. private browsing)
  }
  return null;
};

const writeSupervisorSession = (supervisorId: string, lastActivityAt: number = Date.now()) => {
  try {
    localStorage.setItem(
      SUPERVISOR_SESSION_KEY,
      JSON.stringify({ supervisorId, lastActivityAt })
    );
  } catch {
    // Ignore storage errors
  }
};

const clearSupervisorSession = () => {
  try {
    localStorage.removeItem(SUPERVISOR_SESSION_KEY);
  } catch {
    // Ignore storage errors
  }
};

const INITIAL_STATE: AppState = {
  supervisors: [],
  clients: [],
  visits: [],
  qrBatches: [],
  settings: { 
      qrPrefix: 'TP', 
      nextSequence: '100000', 
      appName: 'SUPER VisorApp', 
      logoUrl: '',
      versionName: `v${VERSION}`,
      versionColor: '#4f46e5',
      registrationRules: { requireFacade: true, requireGuarantee: true },
      footerLogoUrl: '',
      footerInfoHtml: '',
      avalRouteBgUrl: '/route-map-visit.png',
      supervisorSessionTimeoutMinutes: 60
  },
  systemUsers: [],
  weeks: [],
  financieras: [],
  apiKeys: []
};

interface CurrentUserContext {
  role: UserRole;
  data?: Supervisor | SystemUser;
  name: string;
}

const setMetaTag = (name: string, content: string) => {
    let meta = document.querySelector(`meta[name='${name}']`);
    if (!meta) {
        meta = document.createElement('meta');
        meta.setAttribute('name', name);
        document.head.appendChild(meta);
    }
    meta.setAttribute('content', content);
};

const setLinkTag = (rel: string, href: string) => {
    let link = document.querySelector(`link[rel='${rel}']`) as HTMLLinkElement;
    if (!link) {
        link = document.createElement('link');
        link.rel = rel;
        document.head.appendChild(link);
    }
    link.href = href;
};

const isPlainObject = (val: any): boolean => {
  if (val === null || typeof val !== 'object') return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
};

const cleanUndefined = (obj: any): any => {
  if (Array.isArray(obj)) {
    return obj.map(cleanUndefined);
  } else if (isPlainObject(obj)) {
    const clean: any = {};
    Object.keys(obj).forEach(key => {
      const val = obj[key];
      if (val !== undefined) {
        clean[key] = cleanUndefined(val);
      }
    });
    return clean;
  }
  // Preserve Firestore FieldValue sentinels (deleteField, arrayUnion, etc.) and Date objects
  return obj;
};

const applyPatchToLocalClient = (base: Client, patch: Record<string, any>): Client => {
  const next: Record<string, any> = { ...base };
  Object.keys(patch).forEach(key => {
    const val = patch[key];
    if (val instanceof FieldValue || (val && typeof val === 'object' && '_methodName' in val)) {
      delete next[key];
    } else if (val !== undefined) {
      next[key] = val;
    }
  });
  return next as Client;
};

// Helper to execute batch updates in chunks of 400 to respect Firestore 500 writes limit
const commitBatchOperations = async (
  operations: ((batch: ReturnType<typeof writeBatch>) => void)[]
) => {
  const CHUNK_SIZE = 400;
  for (let i = 0; i < operations.length; i += CHUNK_SIZE) {
    const chunk = operations.slice(i, i + CHUNK_SIZE);
    const batch = writeBatch(db);
    chunk.forEach(op => op(batch));
    await batch.commit();
  }
};

const App: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [coreReady, setCoreReady] = useState({ settings: false, weeks: false, supervisors: false });
  const hasSavedSupSessionRef = useRef<boolean>(Boolean(readSupervisorSession()));
  const sessionRestoreAttemptedRef = useRef(false);
  const lastActivityWriteRef = useRef<number>(0);
  const [appState, setAppState] = useState<AppState>(INITIAL_STATE);
  // Separate on-demand fetched clients so onSnapshot replacements NEVER erase search hits
  const [fetchedClients, setFetchedClients] = useState<Record<string, Client>>({});
  // Active-window live supervisor stream (only current + previous week = 2 weeks loaded upfront!)
  const [ownSupClients, setOwnSupClients] = useState<Client[] | null>(null);
  const [supInitialLoading, setSupInitialLoading] = useState(false);
  const [supMoreActiveLoaded, setSupMoreActiveLoaded] = useState(false);
  const [supMoreActiveLoading, setSupMoreActiveLoading] = useState(false);
  const [supAllClientsLoaded, setSupAllClientsLoaded] = useState(false);
  const [supAllClientsLoading, setSupAllClientsLoading] = useState(false);
  const [finStreamClients, setFinStreamClients] = useState<Client[]>([]);
  const [currentUser, setCurrentUser] = useState<CurrentUserContext | null>(null);
  const [showFooterModal, setShowFooterModal] = useState(false);
  const [isUpdatingApp, setIsUpdatingApp] = useState(false);
  const manifestUrlRef = useRef<string | null>(null);

  const currentUserRole = currentUser?.role;
  const currentUserId = currentUser?.data?.id || '';
  const currentUserFinId = currentUser?.role === UserRole.SUPERVISOR
    ? ((currentUser.data as Supervisor)?.financieraId || '')
    : '';

  // MÓDULO DE ACTUALIZACIÓN OBLIGATORIA (Mantenimiento)
  const forceUpdateTimestamp = appState.settings?.forceUpdateTimestamp;
  const isForceUpdateRequired = React.useMemo(() => {
    if (!forceUpdateTimestamp) return false;
    try {
      const lastAck = Number(localStorage.getItem('last_force_update_ack') || 0);
      return lastAck < forceUpdateTimestamp;
    } catch {
      return false;
    }
  }, [forceUpdateTimestamp]);

  const handleAcknowledgeForceUpdate = async () => {
    setIsUpdatingApp(true);
    try {
      if ('caches' in window) {
        const cacheKeys = await caches.keys();
        await Promise.all(cacheKeys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const registrations = await navigator.serviceWorker.getRegistrations();
        for (const registration of registrations) {
          await registration.update();
        }
      }
      if (forceUpdateTimestamp) {
        try {
          localStorage.setItem('last_force_update_ack', String(forceUpdateTimestamp));
        } catch {
          // Ignore storage restrictions in private mode
        }
      }
    } catch (err) {
      console.warn("Cache update issue:", err);
    }
    window.location.reload();
  };

  // LOGICA PWA DINAMICA
  useEffect(() => {
      const settings = appState.settings;
      if (!settings) return;
      const appName = settings.appName || 'SUPER VisorApp';
      const logoUrl = settings.logoUrl;
      const themeColor = settings.versionColor || "#4f46e5";
      document.title = appName;
      setMetaTag('application-name', appName);
      setMetaTag('apple-mobile-web-app-title', appName);
      setMetaTag('theme-color', themeColor);
      if (logoUrl) {
          setLinkTag('icon', logoUrl);
          setLinkTag('apple-touch-icon', logoUrl);
      }
      const manifest = {
          name: appName, short_name: appName, start_url: ".", display: "standalone",
          background_color: "#ffffff", theme_color: themeColor, orientation: "portrait",
          icons: logoUrl ? [{ src: logoUrl, sizes: "512x512", type: "image/png", purpose: "any maskable" }] : []
      };
      const linkManifest = document.querySelector("link[rel='manifest']") as HTMLLinkElement;
      if (linkManifest) {
          if (manifestUrlRef.current) {
              URL.revokeObjectURL(manifestUrlRef.current);
          }
          const nextUrl = URL.createObjectURL(new Blob([JSON.stringify(manifest)], {type: 'application/json'}));
          manifestUrlRef.current = nextUrl;
          linkManifest.href = nextUrl;
      }
  }, [appState.settings.appName, appState.settings.logoUrl, appState.settings.versionColor]);

  useEffect(() => {
      return () => {
          if (manifestUrlRef.current) URL.revokeObjectURL(manifestUrlRef.current);
      };
  }, []);

  // 1. Core Startup Listeners (Only lightweight configuration collections)
  useEffect(() => {
    let unsubs: (() => void)[] = [];
    let listenersInitialized = false;
    
    const setupCoreListeners = () => {
      if (listenersInitialized) return;
      listenersInitialized = true;

      // Listener de Ajustes (Esencial para arrancar)
      unsubs.push(onSnapshot(doc(db, 'settings', 'global'), (snap) => {
        if (snap.exists()) {
            setAppState(p => ({ ...p, settings: snap.data() as SystemSettings }));
        }
        setCoreReady(prev => prev.settings ? prev : { ...prev, settings: true });
      }, (err) => {
        console.error("Error listening to settings:", err);
        setCoreReady(prev => prev.settings ? prev : { ...prev, settings: true });
      }));

      // Listener de Semanas (Ampliado a 500 para no perder ciclos de múltiples financieras)
      unsubs.push(onSnapshot(query(collection(db, 'weeks'), orderBy('startDate', 'desc'), limit(500)), (snap) => {
          const weeks = snap.docs.map(d => ({ id: d.id, ...d.data() } as WorkWeek));
          setAppState(p => ({ ...p, weeks }));
          setCoreReady(prev => prev.weeks ? prev : { ...prev, weeks: true });
      }, (err) => {
          console.error("Error listening to weeks:", err);
          setCoreReady(prev => prev.weeks ? prev : { ...prev, weeks: true });
      }));

      unsubs.push(onSnapshot(collection(db, 'supervisors'), (snap) => {
          setAppState(p => ({ ...p, supervisors: snap.docs.map(d => ({ id: d.id, ...d.data() } as Supervisor)) }));
          setCoreReady(prev => prev.supervisors ? prev : { ...prev, supervisors: true });
      }, (err) => {
          console.error("Error listening to supervisors:", err);
          setCoreReady(prev => prev.supervisors ? prev : { ...prev, supervisors: true });
      }));

      unsubs.push(onSnapshot(collection(db, 'system_users'), (snap) => {
          setAppState(p => ({ ...p, systemUsers: snap.docs.map(d => ({ id: d.id, ...d.data() } as SystemUser)) }));
      }, (err) => console.error("Error listening to system_users:", err)));

      unsubs.push(onSnapshot(collection(db, 'financieras'), (snap) => {
          setAppState(p => ({ ...p, financieras: snap.docs.map(d => ({ id: d.id, ...d.data() } as Financiera)) }));
      }, (err) => console.error("Error listening to financieras:", err)));

      unsubs.push(onSnapshot(collection(db, 'api_keys'), (snap) => {
          setAppState(p => ({ ...p, apiKeys: snap.docs.map(d => ({ id: d.id, ...d.data() } as ApiKey)) }));
      }, (err) => console.error("Error listening to api_keys:", err)));
    };

    const unsubAuth = onAuthStateChanged(auth, (user) => { 
        if (user) setupCoreListeners(); 
        else signInAnonymously(auth).catch(e => console.error("Auth Error:", e)); 
    });

    return () => {
      unsubAuth();
      unsubs.forEach(f => f());
    };
  }, []);

  // Split the 13-week active cycle: first 2 weeks live on startup, weeks 3-13 loaded on demand via "Cargar más"
  const { supervisorInitialWeekIds, supervisorRemainingActiveWeekIds } = useMemo(() => {
    if (currentUserRole !== UserRole.SUPERVISOR) {
      return { supervisorInitialWeekIds: [] as string[], supervisorRemainingActiveWeekIds: [] as string[] };
    }
    const finWeeksDesc = appState.weeks
      .filter(w => !currentUserFinId || w.financieraId === currentUserFinId)
      .sort((a, b) => b.startDate - a.startDate);
    const activeIdx = finWeeksDesc.findIndex(w => w.isActive);
    const windowWeeks = activeIdx >= 0
      ? finWeeksDesc.slice(activeIdx, activeIdx + 13)
      : finWeeksDesc.slice(0, 13);
    const ids = windowWeeks.map(w => w.id).slice(0, 30);
    return {
      supervisorInitialWeekIds: ids.slice(0, 2),
      supervisorRemainingActiveWeekIds: ids.slice(2)
    };
  }, [appState.weeks, currentUserRole, currentUserFinId]);
  const supervisorInitialWeekIdsKey = supervisorInitialWeekIds.join('|');

  // Reset lazy-load flags and fetched cache when user, role, financiera, or active week window changes
  useEffect(() => {
    setSupMoreActiveLoaded(false);
    setSupMoreActiveLoading(false);
    setSupAllClientsLoaded(false);
    setSupAllClientsLoading(false);
    setFetchedClients({});
  }, [currentUserRole, currentUserId, currentUserFinId]);

  useEffect(() => {
    if (currentUserRole === UserRole.SUPERVISOR) {
      setSupMoreActiveLoaded(false);
    }
  }, [currentUserRole, supervisorInitialWeekIdsKey]);

  // 2. Dynamic, Role-based Resource Listeners (Keyed by primitives so login metadata updates never re-subscribe!)
  useEffect(() => {
    if (!currentUserRole) {
      setOwnSupClients(null);
      setFinStreamClients([]);
      setFetchedClients({});
      setSupInitialLoading(false);
      setAppState(p => ({
        ...p,
        clients: [],
        visits: [],
        qrBatches: []
      }));
      return;
    }

    let unsubs: (() => void)[] = [];
    const oneYearAgo = Date.now() - (365 * 24 * 60 * 60 * 1000);

    if (currentUserRole === UserRole.SUPERVISOR) {
      // Wait for weeks list so we subscribe directly to ONLY the first 2 weeks (current + previous)!
      if (!coreReady.weeks) {
        setSupInitialLoading(true);
      } else if (supervisorInitialWeekIds.length > 0) {
        setSupInitialLoading(true);
        const initialWindowQuery = query(
          collection(db, 'clients'),
          where('weekId', 'in', supervisorInitialWeekIds)
        );
        unsubs.push(onSnapshot(initialWindowQuery, (snap) => {
          const docs = snap.docs
            .map(d => ({ id: d.id, ...d.data() } as Client))
            .filter(c => !currentUserFinId || !c.financieraId || c.financieraId === currentUserFinId);
          setOwnSupClients(docs);
          setSupInitialLoading(false);
        }, (err) => {
          console.error("Error listening to initial active clients:", err);
          setSupInitialLoading(false);
        }));
      } else {
        // Fallback when financiera has 0 configured weeks
        setSupInitialLoading(true);
        const ownFallbackQuery = query(
          collection(db, 'clients'),
          where('supervisorId', '==', currentUserId)
        );
        unsubs.push(onSnapshot(ownFallbackQuery, (snap) => {
          setOwnSupClients(snap.docs.map(d => ({ id: d.id, ...d.data() } as Client)));
          setSupInitialLoading(false);
          setSupMoreActiveLoaded(true);
          setSupAllClientsLoaded(true);
        }, (err) => {
          console.error("Error listening to supervisor clients:", err);
          setSupInitialLoading(false);
        }));
      }

      setFinStreamClients([]);

      if (currentUserFinId) {
        // Stream QR batches corresponding to their company (single-field auto-index; sort client-side and avoid arbitrary limit dropping new batches)
        const qrQuery = query(
          collection(db, 'qr_batches'),
          where('financieraId', '==', currentUserFinId)
        );
        unsubs.push(onSnapshot(qrQuery, (snap) => {
          const batches = snap.docs
            .map(d => ({ ...(d.data() as QRCodeBatch), id: d.id } as QRCodeBatch))
            .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          setAppState(p => ({
            ...p,
            qrBatches: batches
          }));
        }, (err) => console.error("Error listening to supervisor qr_batches:", err)));
      }

      // Stream visits registered by this specific supervisor (single-field auto-index)
      const visitsQuery = query(
        collection(db, 'visits'),
        where('supervisorId', '==', currentUserId)
      );
      unsubs.push(onSnapshot(visitsQuery, (snap) => {
        setAppState(p => ({
          ...p,
          visits: snap.docs.map(d => ({ id: d.id, ...d.data() } as Visit))
        }));
      }, (err) => console.error("Error listening to supervisor visits:", err)));

    } else {
      setOwnSupClients(null);
      setFinStreamClients([]);
      setSupInitialLoading(false);

      // Admins and viewers stream global data with limits
      const clientsQuery = query(
        collection(db, 'clients'),
        orderBy('registeredAt', 'desc'),
        limit(3000)
      );
      unsubs.push(onSnapshot(clientsQuery, (snap) => {
        setAppState(p => ({
          ...p,
          clients: snap.docs.map(d => ({ id: d.id, ...d.data() } as Client))
        }));
      }, (err) => console.error("Error listening to global clients:", err)));

      const visitsQuery = query(
        collection(db, 'visits'),
        where('timestamp', '>=', oneYearAgo),
        orderBy('timestamp', 'desc'),
        limit(2500)
      );
      unsubs.push(onSnapshot(visitsQuery, (snap) => {
        setAppState(p => ({
          ...p,
          visits: snap.docs.map(d => ({ id: d.id, ...d.data() } as Visit))
        }));
      }, (err) => console.error("Error listening to global visits:", err)));

      const qrQuery = query(
        collection(db, 'qr_batches'),
        orderBy('createdAt', 'desc'),
        limit(500)
      );
      unsubs.push(onSnapshot(qrQuery, (snap) => {
        setAppState(p => ({
          ...p,
          qrBatches: snap.docs.map(d => ({ id: d.id, ...d.data() } as QRCodeBatch))
        }));
      }, (err) => console.error("Error listening to global qr_batches:", err)));
    }

    return () => unsubs.forEach(f => f());
  }, [currentUserRole, currentUserId, currentUserFinId, coreReady.weeks, supervisorInitialWeekIdsKey]);

  // On-demand loader for remaining active weeks (weeks 3-13) via "Cargar más"
  const loadMoreActiveWeeks = useCallback(async (): Promise<void> => {
    if (currentUserRole !== UserRole.SUPERVISOR || !currentUserId) return;
    if (supMoreActiveLoaded || supMoreActiveLoading || supervisorRemainingActiveWeekIds.length === 0) {
      setSupMoreActiveLoaded(true);
      return;
    }
    setSupMoreActiveLoading(true);
    try {
      const snap = await getDocs(query(
        collection(db, 'clients'),
        where('weekId', 'in', supervisorRemainingActiveWeekIds)
      ));
      const docs = snap.docs
        .map(d => ({ id: d.id, ...d.data() } as Client))
        .filter(c => !currentUserFinId || !c.financieraId || c.financieraId === currentUserFinId);
      if (docs.length > 0) {
        setFetchedClients(prev => {
          const next = { ...prev };
          for (const c of docs) {
            next[c.id] = c;
          }
          return next;
        });
      }
      setSupMoreActiveLoaded(true);
    } catch (err) {
      console.error("Error loading remaining active weeks:", err);
      throw err;
    } finally {
      setSupMoreActiveLoading(false);
    }
  }, [currentUserRole, currentUserId, currentUserFinId, supMoreActiveLoaded, supMoreActiveLoading, supervisorRemainingActiveWeekIds]);

  // On-demand loader for Supervisor tabs: Inactivos, Archivados, Todos (single-field auto-index)
  const loadAllSupervisorClients = useCallback(async (force = false): Promise<void> => {
    if (currentUserRole !== UserRole.SUPERVISOR || !currentUserId) return;
    if ((supAllClientsLoaded && !force) || supAllClientsLoading) return;
    setSupAllClientsLoading(true);
    try {
      const snap = await getDocs(query(
        collection(db, 'clients'),
        where('supervisorId', '==', currentUserId)
      ));
      const allDocs = snap.docs.map(d => ({ id: d.id, ...d.data() } as Client));
      setFetchedClients(prev => {
        const next: Record<string, Client> = {};
        if (force) {
          // Drop stale entries belonging to this supervisor that were deleted or reassigned
          (Object.values(prev) as Client[]).forEach(c => {
            if (c.supervisorId !== currentUserId) next[c.id] = c;
          });
        } else {
          Object.assign(next, prev);
        }
        for (const c of allDocs) {
          next[c.id] = c;
        }
        return next;
      });
      setSupMoreActiveLoaded(true);
      setSupAllClientsLoaded(true);
    } catch (err) {
      console.error("Error loading all supervisor clients:", err);
      throw err;
    } finally {
      setSupAllClientsLoading(false);
    }
  }, [currentUserRole, currentUserId, supAllClientsLoaded, supAllClientsLoading]);

  // Merge live snapshots + on-demand fetched clients so snapshots NEVER wipe global search hits
  const mergedClients = useMemo(() => {
    const byId = new Map<string, Client>();
    if (currentUserRole === UserRole.SUPERVISOR) {
      for (const c of finStreamClients) byId.set(c.id, c);
      if (ownSupClients) {
        for (const c of ownSupClients) byId.set(c.id, c);
      }
    } else {
      for (const c of appState.clients) byId.set(c.id, c);
    }
    (Object.values(fetchedClients) as Client[]).forEach(c => {
      if (!byId.has(c.id)) {
        byId.set(c.id, c);
      }
    });
    return Array.from(byId.values());
  }, [currentUserRole, ownSupClients, finStreamClients, appState.clients, fetchedClients]);

  const supervisorSessionTimeoutMs = Math.max(
    1,
    Number(appState.settings?.supervisorSessionTimeoutMinutes ?? 60) || 60
  ) * 60_000;

  // Restore supervisor session on reload if inactivity window has not expired
  useEffect(() => {
    if (sessionRestoreAttemptedRef.current) return;
    if (!coreReady.settings || !coreReady.supervisors) return;
    sessionRestoreAttemptedRef.current = true;

    if (currentUser) return;
    const saved = readSupervisorSession();
    if (!saved) return;

    const now = Date.now();
    if (now - saved.lastActivityAt > supervisorSessionTimeoutMs) {
      clearSupervisorSession();
      return;
    }

    const sup = appState.supervisors.find(s => s.id === saved.supervisorId);
    if (!sup) {
      clearSupervisorSession();
      return;
    }

    lastActivityWriteRef.current = now;
    writeSupervisorSession(sup.id, now);
    setCurrentUser({ role: UserRole.SUPERVISOR, data: sup, name: sup.name });
  }, [coreReady.settings, coreReady.supervisors, appState.supervisors, supervisorSessionTimeoutMs, currentUser]);

  // Track supervisor activity & auto-expire session after inactivity timeout
  useEffect(() => {
    if (currentUserRole !== UserRole.SUPERVISOR || !currentUserId) return;

    const expireIfNeeded = (): boolean => {
      const saved = readSupervisorSession();
      if (!saved || saved.supervisorId !== currentUserId) {
        return false;
      }
      if (Date.now() - saved.lastActivityAt > supervisorSessionTimeoutMs) {
        clearSupervisorSession();
        setCurrentUser(null);
        return true;
      }
      return false;
    };

    const recordActivity = () => {
      if (expireIfNeeded()) return;
      const now = Date.now();
      if (now - lastActivityWriteRef.current >= 15_000) {
        lastActivityWriteRef.current = now;
        writeSupervisorSession(currentUserId, now);
      }
    };

    const handleVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible') {
        expireIfNeeded();
      }
    };

    // Ensure session exists for active supervisor
    if (!readSupervisorSession()) {
      const now = Date.now();
      lastActivityWriteRef.current = now;
      writeSupervisorSession(currentUserId, now);
    }

    const activityEvents: Array<keyof WindowEventMap> = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
    activityEvents.forEach(evt => window.addEventListener(evt, recordActivity, { passive: true, capture: true }));
    window.addEventListener('focus', handleVisibilityOrFocus);
    document.addEventListener('visibilitychange', handleVisibilityOrFocus);

    const checkInterval = window.setInterval(expireIfNeeded, 30_000);

    return () => {
      activityEvents.forEach(evt => window.removeEventListener(evt, recordActivity, { capture: true } as EventListenerOptions));
      window.removeEventListener('focus', handleVisibilityOrFocus);
      document.removeEventListener('visibilitychange', handleVisibilityOrFocus);
      window.clearInterval(checkInterval);
    };
  }, [currentUserRole, currentUserId, supervisorSessionTimeoutMs]);

  // Solo quitamos el loading cuando Ajustes y Semanas (y Supervisores si hay sesión guardada) hayan respondido (o timeout de 5s)
  useEffect(() => {
      const waitForSupervisors = hasSavedSupSessionRef.current ? coreReady.supervisors : true;
      if (coreReady.settings && coreReady.weeks && waitForSupervisors) {
          setLoading(false);
      }
      const timeout = setTimeout(() => setLoading(false), 5000);
      return () => clearTimeout(timeout);
  }, [coreReady.settings, coreReady.weeks, coreReady.supervisors]);

  // Sync currentUser data with appState (for permission updates) for both SUPERVISOR and VIEWER
  useEffect(() => {
      if (currentUser?.role === UserRole.SUPERVISOR && currentUser.data) {
          const updatedSup = appState.supervisors.find(s => s.id === (currentUser.data as Supervisor).id);
          if (updatedSup) {
              const prevSup = currentUser.data as Supervisor;
              const permissionsChanged =
                  updatedSup.name !== prevSup.name ||
                  updatedSup.pin !== prevSup.pin ||
                  updatedSup.financieraId !== prevSup.financieraId ||
                  updatedSup.canEditClients !== prevSup.canEditClients ||
                  updatedSup.canArchiveClients !== prevSup.canArchiveClients ||
                  updatedSup.canEditPhotos !== prevSup.canEditPhotos ||
                  updatedSup.birthDay !== prevSup.birthDay ||
                  updatedSup.birthMonth !== prevSup.birthMonth;
              if (permissionsChanged) {
                  setCurrentUser(prev => prev ? { ...prev, data: updatedSup, name: updatedSup.name } : null);
              }
          } else if (coreReady.supervisors) {
              // Supervisor was deleted
              clearSupervisorSession();
              setCurrentUser(null);
          }
      } else if (currentUser?.role === UserRole.VIEWER && currentUser.data) {
          const updatedUser = appState.systemUsers.find(u => u.id === (currentUser.data as SystemUser).id);
          if (updatedUser) {
              const prevUser = currentUser.data as SystemUser;
              const changed =
                  updatedUser.name !== prevUser.name ||
                  updatedUser.pin !== prevUser.pin ||
                  updatedUser.role !== prevUser.role ||
                  updatedUser.canCreateSupervisors !== prevUser.canCreateSupervisors ||
                  updatedUser.canManageWeeks !== prevUser.canManageWeeks ||
                  JSON.stringify(updatedUser.assignedSupervisorIds || []) !== JSON.stringify(prevUser.assignedSupervisorIds || []) ||
                  JSON.stringify(updatedUser.assignedFinancieraIds || []) !== JSON.stringify(prevUser.assignedFinancieraIds || []);
              if (changed) {
                  setCurrentUser(prev => prev ? { ...prev, role: updatedUser.role, data: updatedUser, name: updatedUser.name } : null);
              }
          }
      }
  }, [appState.supervisors, appState.systemUsers, currentUser, coreReady.supervisors]);

  // Auto-rotación de ciclos por financiera (solo ejecuta el ADMIN para evitar carreras entre dispositivos)
  const isAdvancingCycleRef = useRef(false);
  useEffect(() => {
      if (currentUserRole !== UserRole.ADMIN) return;
      if (appState.weeks.length === 0 || appState.financieras.length === 0 || isAdvancingCycleRef.current) return;

      const now = Date.now();

      const autoAdvanceCycles = async () => {
          isAdvancingCycleRef.current = true;
          try {
              for (const fin of appState.financieras) {
                  const finWeeks = appState.weeks.filter(w => w.financieraId === fin.id);
                  const activeWeek = finWeeks.find(w => w.isActive);

                  if (!activeWeek) continue;

                  // Día configurado de inicio/apertura de nuevo ciclo (0=Dom, ..., 4=Jue, 5=Vie, 6=Sáb). Default: 6 (Sábado)
                  const cycleStartDay = typeof fin.cycleStartDay === 'number' ? fin.cycleStartDay : 6;
                  const daysBeforeSaturday = (6 - cycleStartDay + 7) % 7;

                  // Compute next cycle start directly from activeWeek.startDate + 7 calendar days (avoids -1 day drift from endDate - 1000ms)
                  const nextStartDate = new Date(activeWeek.startDate);
                  nextStartDate.setDate(nextStartDate.getDate() + 7);
                  nextStartDate.setHours(0, 0, 0, 0);

                  // Fecha/hora de corte a partir de la cual debe abrirse el nuevo ciclo
                  const cutoffDate = new Date(nextStartDate);
                  cutoffDate.setDate(cutoffDate.getDate() - daysBeforeSaturday);
                  cutoffDate.setHours(0, 0, 0, 0);

                  // Si ya alcanzamos o pasamos la fecha de corte para abrir el nuevo ciclo
                  if (now >= cutoffDate.getTime()) {
                      const nextEndDate = new Date(nextStartDate);
                      nextEndDate.setDate(nextStartDate.getDate() + 6);
                      nextEndDate.setHours(23, 59, 59, 999);

                      const id = `W-${nextStartDate.getTime()}-${fin.id}`;
                      const name = `SEMANA DEL ${nextStartDate.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).toUpperCase()} AL ${nextEndDate.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).toUpperCase()}`;

                      // Atomic batch: deactivate old active weeks AND activate/create new week together
                      const batch = writeBatch(db);
                      const existingWeek = finWeeks.find(w => w.id === id || w.startDate === nextStartDate.getTime());
                      const targetId = existingWeek ? existingWeek.id : id;
                      const allActive = finWeeks.filter(w => w.isActive);
                      for (const w of allActive) {
                          if (w.id !== targetId) {
                              batch.update(doc(db, 'weeks', w.id), { isActive: false });
                          }
                      }
                      if (existingWeek) {
                          batch.update(doc(db, 'weeks', existingWeek.id), { isActive: true });
                      } else {
                          batch.set(doc(db, 'weeks', id), {
                              id,
                              name,
                              startDate: nextStartDate.getTime(),
                              endDate: nextEndDate.getTime(),
                              isActive: true,
                              createdAt: Date.now(),
                              financieraId: fin.id
                          });
                      }
                      await batch.commit();
                  }
              }
          } catch (error) {
              console.error("Error auto-rotando ciclo de semanas:", error);
          } finally {
              isAdvancingCycleRef.current = false;
          }
      };

      autoAdvanceCycles();
  }, [appState.weeks, appState.financieras, currentUserRole]);

  const forceRefresh = () => {
      if(confirm("¿Forzar actualización de datos?")) {
          window.location.reload();
      }
  };

  const handleLogin = async (pin: string): Promise<boolean> => {
    if (pin === ADMIN_PIN) { setCurrentUser({ role: UserRole.ADMIN, name: SUPER_ADMIN_NAME }); return true; }
    
    // First, check local loaded state
    let sys = appState.systemUsers.find(u => u.pin === pin);
    let sup = appState.supervisors.find(s => s.pin === pin);
    
    // In case local cache is delayed, check database directly in real-time
    if (!sys && !sup) {
      try {
        const sysQuery = query(collection(db, 'system_users'), where('pin', '==', pin), limit(1));
        const sysSnap = await getDocs(sysQuery);
        if (!sysSnap.empty) {
          const docData = sysSnap.docs[0];
          sys = { id: docData.id, ...docData.data() } as SystemUser;
        } else {
          const supQuery = query(collection(db, 'supervisors'), where('pin', '==', pin), limit(1));
          const supSnap = await getDocs(supQuery);
          if (!supSnap.empty) {
            const docData = supSnap.docs[0];
            sup = { id: docData.id, ...docData.data() } as Supervisor;
          }
        }
      } catch (err) {
        console.error("Direct PIN database check failed:", err);
      }
    }
    
    if (sys) { 
      setCurrentUser({ role: sys.role || UserRole.VIEWER, data: sys, name: sys.name }); 
      return true; 
    }
    if (sup) {
      const now = Date.now();
      lastActivityWriteRef.current = now;
      writeSupervisorSession(sup.id, now);
      setCurrentUser({ role: UserRole.SUPERVISOR, data: sup, name: sup.name });
      try {
        const meta = await getDeviceMetadata();
        const existingHistory = Array.isArray(sup.loginHistory) ? sup.loginHistory : [];
        // Cap loginHistory at 20 entries to prevent unbounded 1 MiB document growth & startup bloat
        const cappedHistory = [...existingHistory.slice(-19), meta];
        await updateDoc(doc(db, 'supervisors', sup.id), {
          lastLoginMetadata: meta,
          loginHistory: cappedHistory
        });
      } catch (e) {
        console.warn("Could not persist login metadata:", e);
      }
      return true;
    } 
    return false;
  };

  // Funciones de Negocio
  const registerClient = async (qrId: string, data: Partial<Client>, isRenewal?: boolean, skipVisit?: boolean, originalClientId?: string) => {
    if (currentUser?.role !== UserRole.SUPERVISOR) {
      throw new Error("Solo una supervisora puede registrar clientes.");
    }
    const cleanQrId = (qrId || '').trim().toUpperCase();
    if (!cleanQrId) {
      throw new Error("El código QR es inválido.");
    }
    const supervisor = currentUser.data as Supervisor;
    const finId = supervisor.financieraId || '';
    const currentWeek = appState.weeks.find(w => w.isActive && w.financieraId === finId);
    if (!currentWeek) {
      throw new Error("No hay una semana activa para esta financiera.");
    }
    const meta = await getDeviceMetadata();
    const clientPayload = cleanUndefined({ 
      ...data, 
      id: cleanQrId, 
      supervisorId: supervisor.id, 
      registeredBySupervisorId: supervisor.id,
      financieraId: finId,
      registeredAt: Date.now(),
      weekId: currentWeek.id,
      isRenewal: !!isRenewal,
      nameNormalized: normalizePersonName(data.name),
      searchTokens: buildSearchTokens({
        id: cleanQrId,
        name: data.name,
        cellphone: data.cellphone,
        address: data.address,
        avalName: data.avalName,
        avales: data.avales
      })
    });

    // Guard against silently overwriting an existing client (race / double submit / foreign QR)
    const clientRef = doc(db, 'clients', cleanQrId);
    await runTransaction(db, async (tx) => {
      const existingSnap = await tx.get(clientRef);
      if (existingSnap.exists()) {
        throw new Error(`El código QR ${cleanQrId} ya está registrado en la base de datos.`);
      }
      tx.set(clientRef, clientPayload);
    });

    setFetchedClients(prev => ({ ...prev, [cleanQrId]: clientPayload as Client }));

    if (isRenewal && originalClientId && originalClientId !== cleanQrId) {
      const cleanOldId = originalClientId.trim().toUpperCase();
      // Query previous visits and migrate atomically with old client deletion (propagate errors!)
      const visitsQuery = query(collection(db, 'visits'), where('clientId', '==', cleanOldId));
      const visitsSnap = await getDocs(visitsQuery);
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = visitsSnap.docs.map(visitDoc => (batch) => {
        batch.update(visitDoc.ref, { clientId: cleanQrId, financieraId: finId });
      });
      ops.push((batch) => batch.delete(doc(db, 'clients', cleanOldId)));
      await commitBatchOperations(ops);

      setFetchedClients(prev => {
        if (!(cleanOldId in prev)) return prev;
        const next = { ...prev };
        delete next[cleanOldId];
        return next;
      });
    }

    if (!skipVisit) {
      await addDoc(collection(db, 'visits'), { 
        clientId: cleanQrId, 
        supervisorId: supervisor.id, 
        financieraId: finId,
        weekId: currentWeek.id, 
        timestamp: Date.now(), 
        latitude: data.latitude ?? 0, 
        longitude: data.longitude ?? 0, 
        deviceMetadata: meta,
        isRenewal: !!isRenewal 
      });
    }
  };
  const recordVisit = async (qrId: string, lat: number, lng: number) => {
    if (currentUser?.role !== UserRole.SUPERVISOR) throw new Error("Cerrado");
    const cleanQrId = (qrId || '').trim().toUpperCase();
    const supervisor = currentUser.data as Supervisor;
    const finId = supervisor.financieraId || '';
    const currentWeek = appState.weeks.find(w => w.isActive && w.financieraId === finId);
    if (!currentWeek) throw new Error("Cerrado");
    const meta = await getDeviceMetadata();
    await addDoc(collection(db, 'visits'), { clientId: cleanQrId, supervisorId: supervisor.id, financieraId: finId, weekId: currentWeek.id, timestamp: Date.now(), latitude: lat, longitude: lng, deviceMetadata: meta });
  };
  const updateAvalVisit = async (clientId: string, url: string, lat: number, lng: number, index: number = 0, guarantees?: Guarantee[], photoUrl?: string, isComplete?: boolean) => {
      if (!currentUser?.role) throw new Error("Sesión no iniciada");
      const cleanId = clientId.trim().toUpperCase();
      const clientRef = doc(db, 'clients', cleanId);
      let updatedClientSnapshot: Client | null = null;

      await runTransaction(db, async (tx) => {
          const snap = await tx.get(clientRef);
          if (!snap.exists()) {
              throw new Error(`No se encontró el cliente ${cleanId} en la base de datos.`);
          }
          const clientDoc = { id: snap.id, ...snap.data() } as Client;
          const existingAvales = Array.isArray(clientDoc.avales) ? [...clientDoc.avales] : [];

          while (existingAvales.length <= index) {
              const isPrimary = existingAvales.length === 0;
              existingAvales.push({
                  name: (isPrimary && clientDoc.avalName) ? clientDoc.avalName : '',
                  address: (isPrimary && clientDoc.avalAddress) ? clientDoc.avalAddress : '',
                  cellphone: (isPrimary && clientDoc.avalCellphone) ? clientDoc.avalCellphone : '',
                  facadeUrl: (isPrimary && clientDoc.avalFacadeUrl) ? clientDoc.avalFacadeUrl : '',
                  photoUrl: (isPrimary && clientDoc.avalPhotoUrl) ? clientDoc.avalPhotoUrl : '',
                  latitude: (isPrimary && clientDoc.avalLatitude) ? clientDoc.avalLatitude : 0,
                  longitude: (isPrimary && clientDoc.avalLongitude) ? clientDoc.avalLongitude : 0,
                  visitTimestamp: (isPrimary && clientDoc.avalVisitTimestamp) ? clientDoc.avalVisitTimestamp : undefined,
                  guarantees: []
              });
          }

          const prevAval = existingAvales[index];
          const nextFacade = url || prevAval.facadeUrl || (index === 0 ? clientDoc.avalFacadeUrl : '') || '';
          const nextPhoto = photoUrl || prevAval.photoUrl || (index === 0 ? clientDoc.avalPhotoUrl : '') || '';
          const nowTs = Date.now();

          existingAvales[index] = cleanUndefined({
              ...prevAval,
              facadeUrl: nextFacade,
              photoUrl: nextPhoto,
              latitude: lat || prevAval.latitude || 0,
              longitude: lng || prevAval.longitude || 0,
              visitTimestamp: isComplete ? nowTs : prevAval.visitTimestamp,
              guarantees: guarantees !== undefined ? guarantees : (prevAval.guarantees || [])
          });

          const updatePayload: Record<string, any> = cleanUndefined({
              avales: existingAvales,
              ...(index === 0 ? {
                  avalFacadeUrl: nextFacade,
                  avalPhotoUrl: nextPhoto,
                  avalLatitude: lat || clientDoc.avalLatitude || existingAvales[0].latitude || 0,
                  avalLongitude: lng || clientDoc.avalLongitude || existingAvales[0].longitude || 0,
                  ...(isComplete ? { avalVisitTimestamp: nowTs } : {})
              } : {})
          });

          tx.update(clientRef, updatePayload);
          updatedClientSnapshot = { ...clientDoc, ...updatePayload };
      });

      if (updatedClientSnapshot) {
          setFetchedClients(prev => ({ ...prev, [cleanId]: updatedClientSnapshot! }));
      }
  };
  const createNextWeek = async (financieraId: string) => {
      if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
        throw new Error("Sin permiso para administrar semanas.");
      }
      const activeWeeks = appState.weeks.filter(w => w.isActive && w.financieraId === financieraId);
      const lastWeek = appState.weeks
          .filter(w => w.financieraId === financieraId)
          .sort((a, b) => b.startDate - a.startDate)[0] || null;

      let nextStartDate: Date;
      if (lastWeek) {
          nextStartDate = new Date(lastWeek.startDate);
          nextStartDate.setDate(nextStartDate.getDate() + 7);
          nextStartDate.setHours(0, 0, 0, 0);
      } else {
          const now = new Date();
          const diff = (now.getDay() + 1) % 7;
          nextStartDate = new Date(now);
          nextStartDate.setDate(now.getDate() - diff);
          nextStartDate.setHours(0, 0, 0, 0);
      }

      const nextEndDate = new Date(nextStartDate);
      nextEndDate.setDate(nextStartDate.getDate() + 6);
      nextEndDate.setHours(23, 59, 59, 999);

      const id = `W-${nextStartDate.getTime()}-${financieraId}`;
      const existing = appState.weeks.find(w => w.id === id);
      const name = `SEMANA DEL ${nextStartDate.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).toUpperCase()} AL ${nextEndDate.toLocaleDateString('es-MX', { day: 'numeric', month: 'short' }).toUpperCase()}`;

      const batch = writeBatch(db);
      for (const d of activeWeeks) {
        if (d.id !== id) batch.update(doc(db, 'weeks', d.id), { isActive: false });
      }
      if (existing) {
        batch.update(doc(db, 'weeks', existing.id), { isActive: true });
      } else {
        batch.set(doc(db, 'weeks', id), { 
            id, 
            name, 
            startDate: nextStartDate.getTime(), 
            endDate: nextEndDate.getTime(),
            isActive: true, 
            createdAt: Date.now(),
            financieraId
        });
      }
      await batch.commit();
  };
  const addManualWeek = async (name: string, startDateTs: number, financieraId: string) => {
      if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
        throw new Error("Sin permiso para administrar semanas.");
      }
      const startDate = new Date(startDateTs);
      startDate.setHours(0, 0, 0, 0);
      const endDate = new Date(startDate);
      endDate.setDate(startDate.getDate() + 6);
      endDate.setHours(23, 59, 59, 999);
      const id = `W-${startDate.getTime()}-${Date.now()}-${financieraId}`;
      const batch = writeBatch(db);
      const activeWeeks = appState.weeks.filter(w => w.isActive && w.financieraId === financieraId);
      for (const d of activeWeeks) batch.update(doc(db, 'weeks', d.id), { isActive: false });
      batch.set(doc(db, 'weeks', id), { id, name: name.trim().toUpperCase(), startDate: startDate.getTime(), endDate: endDate.getTime(), isActive: true, createdAt: Date.now(), financieraId });
      await batch.commit();
  };
  const deleteWeek = async (weekId: string) => { await deleteDoc(doc(db, 'weeks', weekId)); };
  const closeCurrentWeek = async (financieraId: string) => { 
      const activeWeeks = appState.weeks.filter(w => w.isActive && w.financieraId === financieraId);
      const batch = writeBatch(db);
      for (const d of activeWeeks) batch.update(doc(db, 'weeks', d.id), { isActive: false });
      await batch.commit();
  };
  const reopenWeek = async (weekId: string, financieraId: string) => {
      const activeWeeks = appState.weeks.filter(w => w.isActive && w.financieraId === financieraId);
      const batch = writeBatch(db);
      for (const d of activeWeeks) {
        if (d.id !== weekId) batch.update(doc(db, 'weeks', d.id), { isActive: false });
      }
      batch.update(doc(db, 'weeks', weekId), { isActive: true });
      await batch.commit();
  };
  const addSupervisor = async (name: string, pin: string, canEditClients: boolean, canArchiveClients: boolean, canEditPhotos: boolean, financieraId: string, birthDay?: number, birthMonth?: number) => { 
    const docRef = await addDoc(collection(db, 'supervisors'), { name, pin, canEditClients, canArchiveClients, canEditPhotos, financieraId, birthDay: birthDay || null, birthMonth: birthMonth || null, createdAt: Date.now(), loginHistory: [] }); 
    if (currentUser?.role === UserRole.VIEWER) {
      const sysUser = currentUser.data as SystemUser;
      // Use arrayUnion to avoid race condition; only add to explicit supervisor list if viewer already uses supervisor-scoped assignment
      if (Array.isArray(sysUser.assignedSupervisorIds) && sysUser.assignedSupervisorIds.length > 0) {
        await updateDoc(doc(db, 'system_users', sysUser.id), {
          assignedSupervisorIds: arrayUnion(docRef.id)
        });
      }
    }
  };
  const updateSupervisor = async (id: string, name: string, pin: string, canEditClients: boolean, canArchiveClients: boolean, canEditPhotos: boolean, financieraId: string, birthDay?: number, birthMonth?: number) => { await updateDoc(doc(db, 'supervisors', id), { name, pin, canEditClients, canArchiveClients, canEditPhotos, financieraId, birthDay: birthDay || null, birthMonth: birthMonth || null }); };
  const updateSupervisorSelf = async (id: string, data: Partial<Supervisor>) => { await updateDoc(doc(db, 'supervisors', id), data); };
  const batchUpdateSupervisors = async (ids: string[], data: Partial<Supervisor>) => {
    const ops = ids.map(id => (batch: ReturnType<typeof writeBatch>) => {
      batch.update(doc(db, 'supervisors', id), data);
    });
    await commitBatchOperations(ops);
  };
  const deleteSupervisor = async (id: string) => { 
    const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [
      batch => batch.delete(doc(db, 'supervisors', id))
    ];
    for (const user of appState.systemUsers) {
      if (user.assignedSupervisorIds.includes(id)) {
        ops.push(batch => batch.update(doc(db, 'system_users', user.id), {
          assignedSupervisorIds: user.assignedSupervisorIds.filter(sid => sid !== id)
        }));
      }
    }
    await commitBatchOperations(ops);
  };
  const updateSettings = async (
    prefixOrSettings: string | Partial<SystemSettings>, 
    seq?: string, 
    appName?: string, 
    rules?: any, 
    vName?: string, 
    vColor?: string, 
    logoUrl?: string, 
    designVersion?: 'v1' | 'v2', 
    logoGifUrl?: string, 
    footerLogoUrl?: string, 
    footerInfoHtml?: string, 
    birthdayPetUrl?: string, 
    birthdayDurationSeconds?: number,
    avalRouteBgUrl?: string,
    supervisorSessionTimeoutMinutes?: number
  ) => { 
    if (typeof prefixOrSettings === 'object') {
      await setDoc(doc(db, 'settings', 'global'), prefixOrSettings, { merge: true });
      return;
    }

    const payload: Record<string, any> = { 
      qrPrefix: prefixOrSettings, 
      nextSequence: seq, 
      appName, 
      registrationRules: rules, 
      versionName: vName || `v${VERSION}`, 
      versionColor: vColor
    };
    if (designVersion !== undefined) payload.adminDesignVersion = designVersion;
    if (logoUrl !== undefined) payload.logoUrl = logoUrl;
    if (logoGifUrl !== undefined) payload.logoGifUrl = logoGifUrl;
    if (footerLogoUrl !== undefined) payload.footerLogoUrl = footerLogoUrl;
    if (footerInfoHtml !== undefined) payload.footerInfoHtml = footerInfoHtml;
    if (birthdayPetUrl !== undefined) payload.birthdayPetUrl = birthdayPetUrl;
    if (birthdayDurationSeconds !== undefined) payload.birthdayDurationSeconds = birthdayDurationSeconds;
    if (avalRouteBgUrl !== undefined) payload.avalRouteBgUrl = avalRouteBgUrl;
    if (supervisorSessionTimeoutMinutes !== undefined) {
      payload.supervisorSessionTimeoutMinutes = Math.max(1, Math.min(1440, Math.round(supervisorSessionTimeoutMinutes)));
    }

    await setDoc(doc(db, 'settings', 'global'), payload, { merge: true }); 
  };

  const triggerForceUpdate = async (versionName?: string) => {
    await setDoc(doc(db, 'settings', 'global'), {
      forceUpdateTimestamp: Date.now(),
      forceUpdateVersionName: versionName || appState.settings?.versionName || `v${VERSION}`
    }, { merge: true });
  };
  const generateQRCodes = async (count: number, prefix: string, financieraId: string, startSequence?: string) => {
    if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
      throw new Error("Sin permiso para generar códigos QR.");
    }
    const safeCount = Math.floor(Number(count));
    if (!Number.isInteger(safeCount) || safeCount < 1 || safeCount > 5000) {
      throw new Error("La cantidad de códigos debe ser un entero entre 1 y 5000.");
    }
    const cleanPrefix = (prefix || '').trim().toUpperCase();
    if (!cleanPrefix) {
      throw new Error("El prefijo QR no puede estar vacío.");
    }
    if (startSequence !== undefined && startSequence.trim() !== '' && !/^\d+$/.test(startSequence.trim())) {
      throw new Error(`El número inicial "${startSequence}" debe contener solo dígitos.`);
    }

    // Collect existing codes for THIS financiera + latest batch sequence (by createdAt, NOT historical max outlier)
    const existingCodesSet = new Set<string>();
    const prefixLower = cleanPrefix.toLowerCase();
    const finBatchesSorted = appState.qrBatches
      .filter(b => b.financieraId === financieraId && Array.isArray(b.codes))
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    let latestBatchMaxNum = -1;
    let latestBatchPad = 0;
    for (const b of finBatchesSorted) {
      let foundMatchingInBatch = false;
      for (const rawCode of b.codes) {
        if (typeof rawCode !== 'string') continue;
        const trimmed = rawCode.trim();
        existingCodesSet.add(trimmed.toUpperCase());
        if (latestBatchMaxNum === -1 || !foundMatchingInBatch) {
          // Only inspect the most recent batch that contains this prefix
          if (!trimmed.toLowerCase().startsWith(prefixLower)) continue;
          const suffix = trimmed.slice(cleanPrefix.length);
          if (/^\d+$/.test(suffix)) {
            const n = parseInt(suffix, 10);
            if (Number.isSafeInteger(n) && n > latestBatchMaxNum) {
              latestBatchMaxNum = n;
              latestBatchPad = suffix.length;
              foundMatchingInBatch = true;
            }
          }
        }
      }
      if (latestBatchMaxNum >= 0) break;
    }
    // Still collect remaining codes for exact-collision protection
    for (const b of finBatchesSorted) {
      for (const rawCode of b.codes) {
        if (typeof rawCode === 'string') existingCodesSet.add(rawCode.trim().toUpperCase());
      }
    }

    const finRef = financieraId ? doc(db, 'financieras', financieraId) : null;
    const settingsRef = doc(db, 'settings', 'global');
    const batchId = `B-${Date.now()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
    const batchRef = doc(db, 'qr_batches', batchId);

    await runTransaction(db, async (tx) => {
      let currentSeqStr = '';
      if (startSequence && startSequence.trim() !== '') {
        currentSeqStr = startSequence.trim();
      } else if (finRef) {
        const finSnap = await tx.get(finRef);
        const finData = finSnap.exists() ? (finSnap.data() as Financiera) : undefined;
        const samePrefix = !finData?.qrPrefix || finData.qrPrefix.toUpperCase() === cleanPrefix;
        if (samePrefix && finData?.qrNextSequence && /^\d+$/.test(finData.qrNextSequence.trim())) {
          currentSeqStr = finData.qrNextSequence.trim();
        } else if (latestBatchMaxNum >= 0) {
          currentSeqStr = String(latestBatchMaxNum + 1).padStart(latestBatchPad || 1, '0');
        } else {
          const settingsSnap = await tx.get(settingsRef);
          currentSeqStr = String(
            (settingsSnap.exists() ? settingsSnap.data()?.nextSequence : appState.settings.nextSequence) ?? '1'
          ).trim();
        }
      } else {
        const settingsSnap = await tx.get(settingsRef);
        currentSeqStr = String(
          (settingsSnap.exists() ? settingsSnap.data()?.nextSequence : appState.settings.nextSequence) ?? ''
        ).trim();
      }

      if (!/^\d+$/.test(currentSeqStr)) {
        throw new Error(`La secuencia actual "${currentSeqStr}" no es numérica válida.`);
      }

      const currentSeqNum = parseInt(currentSeqStr, 10);
      const totalLength = currentSeqStr.length;

      if (!Number.isSafeInteger(currentSeqNum) || currentSeqNum < 0) {
        throw new Error("La secuencia numérica está fuera de rango.");
      }

      const codes: string[] = [];
      let firstCollision: string | null = null;
      for (let i = 0; i < safeCount; i++) {
        const code = `${cleanPrefix}${(currentSeqNum + i).toString().padStart(totalLength, '0')}`;
        if (!firstCollision && existingCodesSet.has(code.toUpperCase())) {
          firstCollision = code;
        }
        codes.push(code);
      }
      if (firstCollision) {
        throw new Error(`El código ${firstCollision} ya existe en un lote previo de esta financiera. Ajusta el número inicial para evitar duplicados.`);
      }

      const newNextStr = (currentSeqNum + safeCount).toString().padStart(totalLength, '0');

      tx.set(batchRef, { id: batchId, codes, createdAt: Date.now(), financieraId });
      if (finRef) {
        tx.update(finRef, { qrPrefix: cleanPrefix, qrNextSequence: newNextStr });
      } else {
        tx.set(settingsRef, { nextSequence: newNextStr }, { merge: true });
      }
    });
  };
  const addSystemUser = async (name: string, pin: string, ids: string[], canCreateSupervisors: boolean, canManageWeeks: boolean, assignedFinancieraIds: string[], role: UserRole) => { 
    await addDoc(collection(db, 'system_users'), { 
      name, 
      pin, 
      assignedSupervisorIds: ids, 
      createdAt: Date.now(), 
      canCreateSupervisors, 
      canManageWeeks,
      assignedFinancieraIds,
      role 
    }); 
  };
  const updateSystemUser = async (id: string, name: string, pin: string, ids: string[], canCreateSupervisors: boolean, canManageWeeks: boolean, assignedFinancieraIds: string[], role: UserRole) => { 
    await updateDoc(doc(db, 'system_users', id), { 
      name, 
      pin, 
      assignedSupervisorIds: ids, 
      canCreateSupervisors, 
      canManageWeeks,
      assignedFinancieraIds,
      role 
    }); 
  };
  const deleteSystemUser = async (id: string) => { await deleteDoc(doc(db, 'system_users', id)); };

  const deleteClient = async (clientId: string) => {
    if (currentUser?.role === UserRole.ADMIN) {
      const visitsSnap = await getDocs(query(collection(db, 'visits'), where('clientId', '==', clientId)));
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [
        batch => batch.delete(doc(db, 'clients', clientId)),
        ...visitsSnap.docs.map(d => (batch: ReturnType<typeof writeBatch>) => batch.delete(d.ref))
      ];
      await commitBatchOperations(ops);
      setFetchedClients(prev => {
        if (!(clientId in prev)) return prev;
        const next = { ...prev };
        delete next[clientId];
        return next;
      });
    }
  };

  const mergeClients = async (sourceOldClientId: string, targetNewClientId: string, suppressAlert = false) => {
    if (currentUser?.role !== UserRole.ADMIN) {
      throw new Error("Solo el administrador principal puede unificar clientes.");
    }
    const oldId = (sourceOldClientId || '').trim().toUpperCase();
    const newId = (targetNewClientId || '').trim().toUpperCase();
    if (!oldId || !newId || oldId === newId) {
      throw new Error("IDs inválidos para unificar.");
    }
    try {
      const oldDocRef = doc(db, 'clients', oldId);
      const newDocRef = doc(db, 'clients', newId);
      const [oldSnap, newSnap] = await Promise.all([getDoc(oldDocRef), getDoc(newDocRef)]);

      if (!oldSnap.exists()) {
        throw new Error(`El cliente origen ${oldId} no existe.`);
      }
      if (!newSnap.exists()) {
        throw new Error(`El cliente destino ${newId} no existe. Se abortó la unificación para no perder datos.`);
      }

      const oldData = oldSnap.data() as Client;
      const newData = newSnap.data() as Client;

      // 1. Re-link visits from old client to new client (only after verifying both docs exist!)
      const visitsQuery = query(collection(db, 'visits'), where('clientId', '==', oldId));
      const visitsSnap = await getDocs(visitsQuery);
      if (!visitsSnap.empty) {
        const ops = visitsSnap.docs.map(visitDoc => (batch: ReturnType<typeof writeBatch>) => {
          batch.update(visitDoc.ref, { clientId: newId, financieraId: newData.financieraId || oldData.financieraId || '' });
        });
        await commitBatchOperations(ops);
      }

      // 2. Inherit all missing fields from old client without overwriting destination data
      const updates: Record<string, any> = {
        isRenewal: true
      };
      if (!newData.clientPhotoUrl && oldData.clientPhotoUrl) updates.clientPhotoUrl = oldData.clientPhotoUrl;
      if (!newData.facadeUrl && oldData.facadeUrl) updates.facadeUrl = oldData.facadeUrl;
      if (!newData.address && oldData.address) updates.address = oldData.address;
      if (!newData.cellphone && oldData.cellphone) updates.cellphone = oldData.cellphone;
      if ((!newData.creditAmount || newData.creditAmount <= 0) && oldData.creditAmount) updates.creditAmount = oldData.creditAmount;
      if ((!newData.guarantees || newData.guarantees.length === 0) && oldData.guarantees && oldData.guarantees.length > 0) {
        updates.guarantees = oldData.guarantees;
      }
      if (!newData.avalName && oldData.avalName) updates.avalName = oldData.avalName;
      if (!newData.avalAddress && oldData.avalAddress) updates.avalAddress = oldData.avalAddress;
      if (!newData.avalCellphone && oldData.avalCellphone) updates.avalCellphone = oldData.avalCellphone;
      if (!newData.avalPhotoUrl && oldData.avalPhotoUrl) updates.avalPhotoUrl = oldData.avalPhotoUrl;
      if (!newData.avalFacadeUrl && oldData.avalFacadeUrl) updates.avalFacadeUrl = oldData.avalFacadeUrl;
      if (!newData.avalLatitude && oldData.avalLatitude) updates.avalLatitude = oldData.avalLatitude;
      if (!newData.avalLongitude && oldData.avalLongitude) updates.avalLongitude = oldData.avalLongitude;
      if (!newData.avalVisitTimestamp && oldData.avalVisitTimestamp) updates.avalVisitTimestamp = oldData.avalVisitTimestamp;
      if ((!newData.avales || newData.avales.length === 0) && oldData.avales && oldData.avales.length > 0) {
        updates.avales = oldData.avales;
      }
      if (!newData.comments && oldData.comments) updates.comments = oldData.comments;

      const mergedForTokens = {
        id: newId,
        name: newData.name,
        cellphone: updates.cellphone ?? newData.cellphone,
        address: updates.address ?? newData.address,
        avalName: updates.avalName ?? newData.avalName,
        avales: updates.avales ?? newData.avales
      };
      updates.nameNormalized = normalizePersonName(mergedForTokens.name);
      updates.searchTokens = buildSearchTokens(mergedForTokens);

      await updateDoc(newDocRef, cleanUndefined(updates));

      // 3. Delete old client record only after destination update succeeded
      await deleteDoc(oldDocRef);

      // 4. Update local state & fetched cache unconditionally for target
      setFetchedClients(prev => {
        const next = { ...prev };
        delete next[oldId];
        if (next[newId]) {
          next[newId] = { ...next[newId], ...updates };
        }
        return next;
      });
      setAppState(prev => ({
        ...prev,
        clients: prev.clients.filter(c => c.id !== oldId).map(c => c.id === newId ? { ...c, ...updates } : c),
        visits: prev.visits.map(v => v.clientId === oldId ? { ...v, clientId: newId } : v)
      }));

      if (!suppressAlert) {
        alert("¡Clientes unificados exitosamente! Se transfirió todo el historial de visitas al nuevo QR.");
      }
    } catch (e: any) {
      console.error("Error merging clients:", e);
      if (!suppressAlert) {
        alert("Error al unificar clientes: " + (e?.message || e));
      }
      throw e;
    }
  };
  
  const fetchClientById = useCallback(async (clientId: string): Promise<Client | null> => {
    const cleanId = clientId.trim().toUpperCase();
    if (!cleanId) return null;
    try {
      const snap = await getDoc(doc(db, 'clients', cleanId));
      if (snap.exists()) {
        const clientData = { id: snap.id, ...snap.data() } as Client;
        setFetchedClients(prev => ({ ...prev, [clientData.id]: clientData }));
        return clientData;
      }
    } catch (error) {
      console.error("Error fetching client:", error);
    }
    return null;
  }, []);

  const searchClientsByName = useCallback(async (rawQuery: string, scopedFinancieraId?: string): Promise<Client[]> => {
    const trimmed = rawQuery.trim();
    if (!trimmed) return [];

    const upper = trimmed.toUpperCase();
    const norm = normalizePersonName(trimmed);
    const words = norm.split(/\s+/).filter(w => w.length >= 2);
    const digitsOnly = trimmed.replace(/\D/g, '');
    const isPhoneLike = digitsOnly.length >= 8 && digitsOnly.length <= 12;
    const isSingleTokenId = !/\s/.test(trimmed);

    const tasks: Promise<Client[]>[] = [];

    // 1. Exact QR ID lookup (if no whitespace)
    if (isSingleTokenId) {
      tasks.push(
        getDoc(doc(db, 'clients', upper))
          .then(snap => snap.exists() ? [{ id: snap.id, ...snap.data() } as Client] : [])
      );
    }

    // 2. Prefix match on name (matches all existing unmigrated documents, single-field auto-index)
    tasks.push(
      getDocs(query(
        collection(db, 'clients'),
        where('name', '>=', upper),
        where('name', '<=', upper + '\uf8ff'),
        limit(120)
      ))
        .then(snap => snap.docs.map(d => ({ id: d.id, ...d.data() } as Client)))
    );

    // 3. Accent-free prefix match on name (in case query differs from stored accented chars)
    if (norm && norm !== upper) {
      tasks.push(
        getDocs(query(
          collection(db, 'clients'),
          where('name', '>=', norm),
          where('name', '<=', norm + '\uf8ff'),
          limit(120)
        ))
          .then(snap => snap.docs.map(d => ({ id: d.id, ...d.data() } as Client)))
      );
    }

    // 4. Token search (finds surnames / middle names / avales / address / accent-insensitive)
    if (words.length > 0) {
      const longestWord = [...words].sort((a, b) => b.length - a.length)[0];
      tasks.push(
        getDocs(query(
          collection(db, 'clients'),
          where('searchTokens', 'array-contains', longestWord),
          limit(120)
        ))
          .then(snap => snap.docs.map(d => ({ id: d.id, ...d.data() } as Client)))
      );
    }

    // 5. Exact phone lookup when query looks like a phone number
    if (isPhoneLike) {
      tasks.push(
        getDocs(query(
          collection(db, 'clients'),
          where('cellphone', '==', digitsOnly),
          limit(50)
        ))
          .then(snap => snap.docs.map(d => ({ id: d.id, ...d.data() } as Client)))
      );
    }

    const settled = await Promise.allSettled(tasks);
    const fulfilledBatches = settled
      .filter((r): r is PromiseFulfilledResult<Client[]> => r.status === 'fulfilled')
      .map(r => r.value);
    if (fulfilledBatches.length === 0) {
      const firstErr = (settled[0] as PromiseRejectedResult)?.reason;
      console.error("Error searching clients by name:", firstErr);
      throw firstErr || new Error("No se pudo consultar el servidor.");
    }

    const uniqueById = new Map<string, Client>();
    for (const batch of fulfilledBatches) {
      for (const c of batch) {
        if (scopedFinancieraId && c.financieraId !== scopedFinancieraId) continue;
        uniqueById.set(c.id, c);
      }
    }
    // Refine multi-word matches across client name, address, and avales
    const results = Array.from(uniqueById.values()).filter(c => {
      if (c.id.toUpperCase() === upper) return true;
      if (isPhoneLike && (c.cellphone || '').replace(/\D/g, '').includes(digitsOnly)) return true;
      if (words.length <= 1) return true;
      const haystack = [
        c.name,
        c.address,
        c.avalName,
        ...(Array.isArray(c.avales) ? c.avales.map(a => a?.name) : [])
      ].filter(Boolean).map(normalizePersonName).join(' ');
      return words.every(w => haystack.includes(w));
    });

    if (results.length > 0) {
      setFetchedClients(prev => {
        const next = { ...prev };
        for (const res of results) {
          next[res.id] = res;
        }
        return next;
      });
    }
    return results;
  }, []);

  const addFinanciera = async (name: string, minGuarantees?: number, requireClientPhoto?: boolean, requireFacade?: boolean, logoUrl?: string, guarantorRules?: GuarantorRange[], logoGifUrl?: string, requireGuaranteesForAval?: boolean, minGuaranteesForAval?: number, requireGuarantorPhoto?: boolean, requireGuarantorFacade?: boolean, maxClientActiveLoans?: number, maxAvalRegistrations?: number, maxClientAsAval?: number, birthdayPetUrl?: string, cycleStartDay?: number) => { 
    await addDoc(collection(db, 'financieras'), { 
      name: name.toUpperCase(), 
      createdAt: Date.now(), 
      minGuarantees, 
      requireClientPhoto, 
      requireFacade, 
      logoUrl, 
      guarantorRules, 
      logoGifUrl: logoGifUrl || '', 
      requireGuaranteesForAval: !!requireGuaranteesForAval, 
      minGuaranteesForAval: minGuaranteesForAval || 0, 
      requireGuarantorPhoto: !!requireGuarantorPhoto,
      requireGuarantorFacade: requireGuarantorFacade !== false, // Defaults to true
      maxClientActiveLoans: maxClientActiveLoans ?? 1, // Defaults to 1
      maxAvalRegistrations: maxAvalRegistrations ?? 2, // Defaults to 2
      maxClientAsAval: maxClientAsAval ?? 2, // Defaults to 2
      birthdayPetUrl: birthdayPetUrl || '',
      cycleStartDay: typeof cycleStartDay === 'number' ? cycleStartDay : 6
    }); 
  };
  
  const updateFinanciera = async (id: string, name: string, minGuarantees?: number, requireClientPhoto?: boolean, requireFacade?: boolean, logoUrl?: string, guarantorRules?: GuarantorRange[], logoGifUrl?: string, requireGuaranteesForAval?: boolean, minGuaranteesForAval?: number, requireGuarantorPhoto?: boolean, requireGuarantorFacade?: boolean, maxClientActiveLoans?: number, maxAvalRegistrations?: number, maxClientAsAval?: number, birthdayPetUrl?: string, cycleStartDay?: number) => { 
    const payload: Record<string, any> = { name: name.trim().toUpperCase() };
    if (minGuarantees !== undefined) payload.minGuarantees = minGuarantees;
    if (requireClientPhoto !== undefined) payload.requireClientPhoto = requireClientPhoto;
    if (requireFacade !== undefined) payload.requireFacade = requireFacade;
    if (logoUrl !== undefined) payload.logoUrl = logoUrl;
    if (guarantorRules !== undefined) payload.guarantorRules = guarantorRules;
    if (logoGifUrl !== undefined) payload.logoGifUrl = logoGifUrl;
    if (requireGuaranteesForAval !== undefined) payload.requireGuaranteesForAval = !!requireGuaranteesForAval;
    if (minGuaranteesForAval !== undefined) payload.minGuaranteesForAval = minGuaranteesForAval;
    if (requireGuarantorPhoto !== undefined) payload.requireGuarantorPhoto = !!requireGuarantorPhoto;
    if (requireGuarantorFacade !== undefined) payload.requireGuarantorFacade = requireGuarantorFacade;
    if (maxClientActiveLoans !== undefined) payload.maxClientActiveLoans = maxClientActiveLoans;
    if (maxAvalRegistrations !== undefined) payload.maxAvalRegistrations = maxAvalRegistrations;
    if (maxClientAsAval !== undefined) payload.maxClientAsAval = maxClientAsAval;
    if (birthdayPetUrl !== undefined) payload.birthdayPetUrl = birthdayPetUrl;
    if (cycleStartDay !== undefined) payload.cycleStartDay = cycleStartDay;
    await updateDoc(doc(db, 'financieras', id), cleanUndefined(payload)); 
  };
  const deleteFinanciera = async (id: string) => { await deleteDoc(doc(db, 'financieras', id)); };
  
  const addApiKey = async (name: string, permissions: ApiPermission[], assignedFinancieraIds: string[]) => {
      const key = 'sv_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
      await addDoc(collection(db, 'api_keys'), {
          name,
          key,
          permissions,
          assignedFinancieraIds,
          active: true,
          createdAt: Date.now()
      });
  };
  const updateApiKey = async (id: string, active: boolean, permissions: ApiPermission[], assignedFinancieraIds: string[]) => {
      await updateDoc(doc(db, 'api_keys', id), { active, permissions, assignedFinancieraIds });
  };
  const deleteApiKey = async (id: string) => { await deleteDoc(doc(db, 'api_keys', id)); };

  const deleteQRBatch = async (batchId: string) => { 
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      const directRef = doc(db, 'qr_batches', batchId);
      const directSnap = await getDoc(directRef);
      if (directSnap.exists()) {
        ops.push(batch => batch.delete(directRef));
      } else {
        const q = query(collection(db, 'qr_batches'), where('id', '==', batchId));
        const snapshot = await getDocs(q);
        snapshot.docs.forEach(d => ops.push(batch => batch.delete(d.ref)));
      }
      if (ops.length > 0) await commitBatchOperations(ops);
  };

  const migrateWeeksToLaFortuna = async () => {
    if (currentUser?.role !== UserRole.ADMIN) return;
    
    // 1. Find "La Fortuna" financiera
    let fortuna = appState.financieras.find(f => f.name.toUpperCase() === "LA FORTUNA");
    let fortunaId = fortuna?.id;

    if (!fortuna) {
      // Create it if it doesn't exist
      const docRef = await addDoc(collection(db, 'financieras'), { 
        name: "LA FORTUNA", 
        createdAt: Date.now(), 
        minGuarantees: 0, 
        requireClientPhoto: false, 
        requireFacade: false 
      });
      fortunaId = docRef.id;
      alert("Se creó la financiera 'LA FORTUNA' ya que no existía.");
    }

    if (!fortunaId) return;

    try {
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      appState.weeks.forEach(week => {
        if (!week.financieraId) {
          ops.push(batch => batch.update(doc(db, 'weeks', week.id), { financieraId: fortunaId }));
        }
      });

      if (ops.length > 0) {
        await commitBatchOperations(ops);
        alert(`Se migraron ${ops.length} semanas a 'LA FORTUNA'.`);
      } else {
        alert("No hay semanas sin financiera asignada.");
      }
    } catch (error) {
      console.error("Error migrating weeks:", error);
      alert("Hubo un error al migrar las semanas.");
    }
  };

  const updateClient = async (clientId: string, data: Partial<Client>) => {
    const cleanId = clientId.trim().toUpperCase();
    if (currentUser?.role === UserRole.SUPERVISOR) {
        const sup = currentUser.data as Supervisor;
        const keys = Object.keys(data);
        const isArchiveToggleOnly =
            keys.includes('isArchived') &&
            keys.every(k => k === 'isArchived' || (data.isArchived === false && (k === 'weekId' || k === 'reactivatedAt' || k === 'reactivatedWeekId')));
        const PHOTO_KEYS = new Set(['facadeUrl', 'clientPhotoUrl', 'avalFacadeUrl', 'avalPhotoUrl', 'avales']);
        const isPhotoUpdateOnly = keys.length > 0 && keys.every(k => PHOTO_KEYS.has(k));
        const allowed = isArchiveToggleOnly
            ? Boolean(sup.canArchiveClients || sup.canEditClients)
            : isPhotoUpdateOnly
              ? Boolean(sup.canEditPhotos || sup.canEditClients)
              : Boolean(sup.canEditClients);
        if (!allowed) {
            throw new Error("No tienes permiso para realizar esta acción sobre el cliente.");
        }
        // When unarchiving, enforce the supervisor financiera's actual active week
        if (isArchiveToggleOnly && data.isArchived === false && data.weekId) {
            const activeWeek = appState.weeks.find(w => w.isActive && w.financieraId === (sup.financieraId || ''));
            if (!activeWeek || data.weekId !== activeWeek.id) {
                throw new Error("Solo se puede reactivar en la semana activa actual de tu financiera.");
            }
        }
    } else if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
        throw new Error("No tienes permiso para editar clientes.");
    }
    try {
      const clientRef = doc(db, 'clients', cleanId);
      let existing = mergedClients.find(c => c.id === cleanId);
      const needsTokens = data.name !== undefined || data.cellphone !== undefined || data.address !== undefined || data.avalName !== undefined || data.avales !== undefined;
      if (needsTokens && !existing) {
        const snap = await getDoc(clientRef);
        if (snap.exists()) existing = { id: snap.id, ...snap.data() } as Client;
      }
      const enriched: Record<string, any> = { ...data };
      if (needsTokens) {
        const mergedForTokens = {
          id: cleanId,
          name: data.name ?? existing?.name,
          cellphone: data.cellphone ?? existing?.cellphone,
          address: data.address ?? existing?.address,
          avalName: data.avalName ?? existing?.avalName,
          avales: data.avales ?? existing?.avales
        };
        enriched.nameNormalized = normalizePersonName(mergedForTokens.name);
        enriched.searchTokens = buildSearchTokens(mergedForTokens);
      }
      const sanitized = cleanUndefined(enriched);
      await updateDoc(clientRef, sanitized);
      setFetchedClients(prev => {
        if (!prev[cleanId]) return prev;
        return { ...prev, [cleanId]: applyPatchToLocalClient(prev[cleanId], sanitized) };
      });
    } catch (error) {
      console.error("Error al actualizar cliente en Firestore:", error);
      alert("Hubo un error al actualizar los datos en la base de datos.");
      throw error;
    }
  };

  const moveClientsToWeek = async (clientIds: string[], targetWeekId: string) => {
    if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
      throw new Error("Sin permiso para mover clientes de semana.");
    }
    const targetWeek = appState.weeks.find(w => w.id === targetWeekId);
    if (!targetWeek) throw new Error("La semana destino no existe.");

    // Prevent mixing clients from different financieras into one week
    for (const id of clientIds) {
      const c = mergedClients.find(x => x.id === id);
      if (c?.financieraId && targetWeek.financieraId && c.financieraId !== targetWeek.financieraId) {
        throw new Error(`El cliente ${c.name} pertenece a otra financiera distinta a la semana destino.`);
      }
    }

    try {
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      clientIds.forEach(id => {
        const c = mergedClients.find(x => x.id === id);
        ops.push(batch => {
          batch.update(doc(db, 'clients', id), cleanUndefined({ 
              weekId: targetWeekId,
              movedFromWeekId: c?.weekId || undefined
          }));
        });
      });

      await commitBatchOperations(ops);
      setFetchedClients(prev => {
        const next = { ...prev };
        let changed = false;
        clientIds.forEach(id => {
          if (next[id]) {
            next[id] = { ...next[id], weekId: targetWeekId, movedFromWeekId: next[id].weekId };
            changed = true;
          }
        });
        return changed ? next : prev;
      });
    } catch (error) {
      console.error("Error moving clients to week:", error);
      alert("Hubo un error al mover los clientes.");
      throw error;
    }
  };

  const moveClientsToFinanciera = async (clientIds: string[], targetFinancieraId: string) => {
    if (currentUser?.role !== UserRole.ADMIN) {
      throw new Error("Solo el administrador puede cambiar financiera.");
    }
    const targetActiveWeek = appState.weeks
      .filter(w => w.isActive && w.financieraId === targetFinancieraId)
      .sort((a, b) => b.startDate - a.startDate)[0];
    try {
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      clientIds.forEach(id => {
        const payload: Record<string, any> = { financieraId: targetFinancieraId };
        if (targetActiveWeek) payload.weekId = targetActiveWeek.id;
        ops.push(batch => batch.update(doc(db, 'clients', id), payload));
      });
      const visitRefsToMove = new Map<string, ReturnType<typeof doc>>();
      for (let i = 0; i < clientIds.length; i += 30) {
        const chunk = clientIds.slice(i, i + 30);
        const snap = await getDocs(query(collection(db, 'visits'), where('clientId', 'in', chunk)));
        snap.docs.forEach(d => visitRefsToMove.set(d.id, d.ref));
      }
      visitRefsToMove.forEach(ref => {
        ops.push(batch => batch.update(ref, { financieraId: targetFinancieraId }));
      });
      await commitBatchOperations(ops);
      setFetchedClients(prev => {
        const next = { ...prev };
        let changed = false;
        clientIds.forEach(id => {
          if (next[id]) {
            next[id] = {
              ...next[id],
              financieraId: targetFinancieraId,
              ...(targetActiveWeek ? { weekId: targetActiveWeek.id } : {})
            };
            changed = true;
          }
        });
        return changed ? next : prev;
      });
    } catch (error) {
      console.error("Error moving clients to financiera:", error);
      alert("Hubo un error al mover los clientes de financiera.");
      throw error;
    }
  };

  const moveClientsToSupervisor = async (clientIds: string[], targetSupervisorId: string) => {
    if (currentUser?.role !== UserRole.ADMIN && currentUser?.role !== UserRole.VIEWER) {
      throw new Error("Sin permiso para reasignar supervisora.");
    }
    const targetSupervisor = appState.supervisors.find(s => s.id === targetSupervisorId);
    if (!targetSupervisor) throw new Error("La supervisora destino no existe.");
    const targetFinId = targetSupervisor.financieraId;
    const targetActiveWeek = targetFinId
      ? appState.weeks.filter(w => w.isActive && w.financieraId === targetFinId).sort((a, b) => b.startDate - a.startDate)[0]
      : undefined;

    try {
      const ops: ((batch: ReturnType<typeof writeBatch>) => void)[] = [];
      clientIds.forEach(id => {
        const client = mergedClients.find(c => c.id === id);
        const changingFinanciera = Boolean(targetFinId && client?.financieraId && client.financieraId !== targetFinId);
        const updateData: Record<string, any> = {
          supervisorId: targetSupervisorId,
          ...(client?.supervisorId && client.supervisorId !== targetSupervisorId ? { previousSupervisorId: client.supervisorId } : {})
        };
        if (client && !client.registeredBySupervisorId) {
          updateData.registeredBySupervisorId = client.supervisorId;
        }
        if (targetFinId) {
          updateData.financieraId = targetFinId;
          // Ensure client weekId belongs to destination financiera so the new supervisor sees the client immediately
          if (changingFinanciera && targetActiveWeek) {
            updateData.weekId = targetActiveWeek.id;
            updateData.movedFromWeekId = client?.weekId || undefined;
          }
        }
        ops.push(batch => batch.update(doc(db, 'clients', id), cleanUndefined(updateData)));
      });

      const visitUpdatePayload: Record<string, any> = { supervisorId: targetSupervisorId };
      if (targetFinId) {
        visitUpdatePayload.financieraId = targetFinId;
      }
      const visitRefsToMove = new Map<string, ReturnType<typeof doc>>();
      for (let i = 0; i < clientIds.length; i += 30) {
        const chunk = clientIds.slice(i, i + 30);
        const snap = await getDocs(query(collection(db, 'visits'), where('clientId', 'in', chunk)));
        snap.docs.forEach(d => visitRefsToMove.set(d.id, d.ref));
      }
      visitRefsToMove.forEach(ref => {
        ops.push(batch => batch.update(ref, visitUpdatePayload));
      });

      await commitBatchOperations(ops);
      setFetchedClients(prev => {
        const next = { ...prev };
        let changed = false;
        clientIds.forEach(id => {
          if (next[id]) {
            const changingFin = Boolean(targetFinId && next[id].financieraId && next[id].financieraId !== targetFinId);
            next[id] = {
              ...next[id],
              supervisorId: targetSupervisorId,
              registeredBySupervisorId: next[id].registeredBySupervisorId || next[id].supervisorId,
              ...(targetFinId ? { financieraId: targetFinId } : {}),
              ...(changingFin && targetActiveWeek ? { weekId: targetActiveWeek.id, movedFromWeekId: next[id].weekId } : {})
            };
            changed = true;
          }
        });
        return changed ? next : prev;
      });
    } catch (error) {
      console.error("Error moving clients to supervisor:", error);
      alert("Hubo un error al reasignar la supervisora.");
      throw error;
    }
  };

  const validQRs = useMemo(() => {
    const codes = new Set<string>();
    for (const b of appState.qrBatches) {
      if (Array.isArray(b.codes)) {
        for (const code of b.codes) {
          if (code) codes.add(code.trim().toUpperCase());
        }
      }
    }
    return codes;
  }, [appState.qrBatches]);

  const dashboardData = useMemo(() => {
    const baseState: AppState = { ...appState, clients: mergedClients };
    if (currentUser?.role !== UserRole.VIEWER) return baseState;

    const user = currentUser.data as SystemUser;
    const assignedSupIds = user.assignedSupervisorIds || [];
    const assignedFinIds = user.assignedFinancieraIds || [];
    const hasAssignedSups = assignedSupIds.length > 0;
    const assignedSupSet = new Set(assignedSupIds);
    const assignedFinSet = new Set(assignedFinIds);
    const supFinMap = new Map<string, string>();
    for (const s of appState.supervisors) {
      if (s.financieraId) supFinMap.set(s.id, s.financieraId);
    }

    const scopedFinSet = new Set<string>(assignedFinIds);
    if (hasAssignedSups) {
      appState.supervisors.forEach(s => {
        if (assignedSupSet.has(s.id) && s.financieraId) scopedFinSet.add(s.financieraId);
      });
    }

    return {
      ...baseState,
      financieras: appState.financieras.filter(f => {
        if (hasAssignedSups) {
          return appState.supervisors.some(s => s.financieraId === f.id && assignedSupSet.has(s.id));
        }
        return assignedFinSet.has(f.id);
      }),
      supervisors: appState.supervisors.filter(s => {
        if (hasAssignedSups) return assignedSupSet.has(s.id);
        return assignedFinSet.has(s.financieraId || '');
      }),
      clients: mergedClients.filter(c => {
        if (hasAssignedSups) return assignedSupSet.has(c.supervisorId);
        return assignedFinSet.has(c.financieraId || '');
      }),
      visits: appState.visits.filter(v => {
        if (hasAssignedSups) return assignedSupSet.has(v.supervisorId);
        return assignedFinSet.has(v.financieraId || supFinMap.get(v.supervisorId) || '');
      }),
      qrBatches: appState.qrBatches.filter(b => scopedFinSet.has(b.financieraId || '')),
      weeks: appState.weeks.filter(w => scopedFinSet.has(w.financieraId || ''))
    };
  }, [appState, mergedClients, currentUser]);

  const supervisorAllWeeks = useMemo(() => {
    if (currentUserRole !== UserRole.SUPERVISOR) return [];
    return appState.weeks.filter(w => w.financieraId === currentUserFinId);
  }, [appState.weeks, currentUserRole, currentUserFinId]);

  const supervisorActiveWeek = useMemo(() => {
    if (currentUserRole !== UserRole.SUPERVISOR) return undefined;
    return supervisorAllWeeks
      .filter(w => w.isActive)
      .sort((a, b) => b.startDate - a.startDate)[0];
  }, [supervisorAllWeeks, currentUserRole]);

  const assignedFinancieraNames = currentUser?.role === UserRole.VIEWER 
    ? appState.financieras
        .filter(f => ((currentUser.data as SystemUser).assignedFinancieraIds || []).includes(f.id))
        .map(f => f.name)
        .join(", ")
    : "";

  const userActiveWeek = currentUser?.role === UserRole.SUPERVISOR 
    ? appState.weeks.find(w => w.isActive && w.financieraId === ((currentUser.data as Supervisor).financieraId || ''))
    : dashboardData.weeks.find(w => w.isActive);

  if (loading) return (
    <div className="h-screen flex flex-col items-center justify-center bg-white p-6 text-center">
        <Loader2 className="w-12 h-12 text-indigo-600 animate-spin mb-4" />
        <h2 className="text-xl font-black text-slate-800 uppercase tracking-tight">Sincronizando Clientes</h2>
        <p className="text-slate-400 font-bold uppercase text-[10px] tracking-widest mt-2 max-w-xs">
            Estamos conectando a la base de datos central. Espera un momento...
        </p>
        <button onClick={() => window.location.reload()} className="mt-8 flex items-center gap-2 text-indigo-600 font-black uppercase text-[10px] border border-indigo-100 px-4 py-2 rounded-full">
            <RotateCcw className="w-3 h-3" /> Reintentar Conexión
        </button>
    </div>
  );

  return (
    <>
      <div className="text-white flex items-center justify-center gap-4 text-[9px] py-1 font-black z-[100] fixed top-0 w-full uppercase tracking-widest shadow-md" style={{ backgroundColor: appState.settings.versionColor }}>
         <span>{appState.settings.versionName || 'SISTEMA'} • {userActiveWeek?.name || 'SISTEMA CERRADO'}</span>
         <button onClick={forceRefresh} className="p-1 hover:bg-white/20 rounded transition-colors" title="Refrescar Datos">
            <RefreshCw className="w-2.5 h-2.5" />
         </button>
      </div>
      <div className="pt-6 h-full">
        {!currentUser ? (
          <div className="h-full bg-slate-100 flex flex-col items-center justify-center p-4 relative overflow-hidden">
            <div className="absolute top-8 flex items-center justify-center text-[10px] font-black text-slate-400 uppercase tracking-widest bg-slate-200/50 px-3 py-1 rounded-full border border-slate-200/20 backdrop-blur-sm">
              Compilación: v{VERSION}
            </div>
            <PinPad 
              onSuccess={handleLogin} 
              title={appState.settings.appName} 
              logoUrl={appState.settings.logoUrl} 
              logoGifUrl={appState.settings.logoGifUrl} 
            />
            
            {/* Footer Logo */}
            {appState.settings.footerLogoUrl && (
              <div className="absolute bottom-2 flex flex-col items-center gap-2">
                <button 
                  onClick={() => setShowFooterModal(true)}
                  className="transition-transform active:scale-95 grayscale hover:grayscale-0 opacity-40 hover:opacity-100 duration-300"
                >
                  <img src={appState.settings.footerLogoUrl} alt="Footer Logo" className="h-4 md:h-5 object-contain" />
                </button>
              </div>
            )}

            {/* Footer Modal */}
            {showFooterModal && (
              <div className="fixed inset-0 z-[200] flex items-center justify-center bg-black/60 backdrop-blur-sm p-6 animate-in fade-in duration-300">
                <div onClick={(e) => e.stopPropagation()} className="bg-white rounded-[2.5rem] shadow-2xl w-full max-w-md overflow-hidden animate-in zoom-in-95 duration-300 border border-slate-100 italic">
                  <div className="p-5 border-b border-slate-100 flex justify-end items-center bg-slate-50/50">
                    <button onClick={() => setShowFooterModal(false)} className="p-2 hover:bg-slate-200 rounded-full transition-colors">
                      <X className="w-5 h-5 text-slate-500" />
                    </button>
                  </div>
                  <div className="p-10 max-h-[70vh] overflow-y-auto custom-scrollbar">
                    <div 
                      className="text-slate-600 font-medium leading-relaxed"
                      dangerouslySetInnerHTML={{ __html: appState.settings.footerInfoHtml || '' }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        ) : (
          <Layout 
            userRole={currentUser.role === UserRole.VIEWER ? 'VISOR' : currentUser.role} 
            userName={currentUser.name} 
            appName={appState.settings.appName} 
            onLogout={() => {
              clearSupervisorSession();
              setCurrentUser(null);
            }}
            onRefresh={forceRefresh}
            assignedFinancieraNames={assignedFinancieraNames}
            appLogo={appState.settings.logoUrl}
          >
            <Suspense fallback={
              <div className="h-full flex flex-col items-center justify-center p-10 text-center">
                <Loader2 className="w-10 h-10 text-indigo-600 animate-spin mb-3" />
                <p className="text-[10px] font-black uppercase tracking-widest text-slate-400">Cargando módulo...</p>
              </div>
            }>
            {(currentUser.role === UserRole.ADMIN || currentUser.role === UserRole.VIEWER) ? (
              <AdminPanel 
                data={dashboardData} 
                isSuperAdmin={currentUser.role === UserRole.ADMIN} 
                isViewer={currentUser.role === UserRole.VIEWER}
                viewerCanCreateSups={currentUser.role === UserRole.VIEWER ? (currentUser.data as SystemUser).canCreateSupervisors : false}
                viewerCanManageWeeks={currentUser.role === UserRole.VIEWER ? (currentUser.data as SystemUser).canManageWeeks : false}
                onAddSupervisor={addSupervisor} 
                onUpdateSupervisor={updateSupervisor} 
                onGenerateQR={generateQRCodes} 
                onDeleteSupervisor={deleteSupervisor} 
                onUpdateSettings={updateSettings} 
                onAddSystemUser={addSystemUser} 
                onUpdateSystemUser={updateSystemUser} 
                onDeleteSystemUser={deleteSystemUser} 
                onAddFinanciera={addFinanciera}
                onUpdateFinanciera={updateFinanciera}
                onDeleteFinanciera={deleteFinanciera}
                onDeleteQRBatch={deleteQRBatch}
                onBatchUpdateSupervisors={batchUpdateSupervisors}
                onUpdateClient={updateClient} 
                onDeleteClient={deleteClient}
                onFetchClient={fetchClientById}
                onSearchClientsByName={searchClientsByName}
                fullSupervisorsList={appState.supervisors} 
                onCreateWeek={createNextWeek} 
                onCloseWeek={closeCurrentWeek} 
                onReopenWeek={reopenWeek}
                onAddManualWeek={addManualWeek}
                onDeleteWeek={deleteWeek}
                onMoveClientsToWeek={moveClientsToWeek}
                onMoveClientsToFinanciera={moveClientsToFinanciera}
                onMoveClientsToSupervisor={moveClientsToSupervisor}
                onMigrateWeeksToLaFortuna={migrateWeeksToLaFortuna}
                onAddApiKey={addApiKey}
                onUpdateApiKey={updateApiKey}
                onDeleteApiKey={deleteApiKey}
                onMergeClients={mergeClients}
                onTriggerForceUpdate={triggerForceUpdate}
              />
            ) : <SupervisorPanel 
                  supervisor={currentUser.data as Supervisor} 
                  clients={mergedClients} 
                  visits={appState.visits} 
                  onRegisterClient={registerClient} 
                  onRecordVisit={recordVisit} 
                  onUpdateAvalVisit={updateAvalVisit} 
                  onUpdateClient={updateClient}
                  onDeleteClient={deleteClient}
                  onFetchClient={fetchClientById}
                  onSearchClientsByName={searchClientsByName}
                  onLoadAllSupervisorClients={loadAllSupervisorClients}
                  onLoadMoreActiveWeeks={loadMoreActiveWeeks}
                  remainingActiveWeeksCount={supervisorRemainingActiveWeekIds.length}
                  moreActiveWeeksLoaded={supMoreActiveLoaded}
                  isLoadingMoreActiveWeeks={supMoreActiveLoading}
                  isInitialLoadingClients={supInitialLoading}
                  isLoadingAllClients={supAllClientsLoading}
                  allClientsLoaded={supAllClientsLoaded}
                  validQRs={validQRs} 
                  settings={appState.settings} 
                  currentWeek={supervisorActiveWeek} 
                  allWeeks={supervisorAllWeeks} 
                  allSupervisors={appState.supervisors}
                  financieras={appState.financieras}
                  onUpdateSupervisorSelf={updateSupervisorSelf}
                />}
            </Suspense>
          </Layout>
        )}

        {/* MODAL GLOBAL DE ACTUALIZACIÓN REQUERIDA (OBLIGATORIA) */}
        {isForceUpdateRequired && (
          <div className="fixed inset-0 z-[999999] flex items-center justify-center bg-slate-950/85 backdrop-blur-md p-4 animate-in fade-in duration-300">
            <div className="bg-white rounded-[2.5rem] p-8 max-w-md w-full shadow-2xl border border-slate-100 flex flex-col items-center text-center gap-6 animate-in zoom-in-95 duration-300">
              
              {/* Icono de actualización de buen tamaño y animado al centro */}
              <div className="relative my-2">
                <div className="w-28 h-28 rounded-full bg-indigo-50 border-4 border-indigo-100 flex items-center justify-center shadow-inner relative">
                  <div className="absolute inset-0 rounded-full bg-indigo-500/10 animate-ping" />
                  <RefreshCw className="w-14 h-14 text-indigo-600 animate-spin [animation-duration:8s]" />
                </div>
              </div>

              <div className="space-y-2">
                <span className="px-3 py-1 bg-indigo-100 text-indigo-800 text-[10px] font-black uppercase rounded-full tracking-wider border border-indigo-200">
                  Nueva Versión v{VERSION}
                </span>
                <h2 className="text-2xl font-black text-slate-900 uppercase tracking-tight">
                  Actualización Requerida
                </h2>
              </div>

              <button
                disabled={isUpdatingApp}
                onClick={handleAcknowledgeForceUpdate}
                className="w-full py-5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white rounded-2xl font-black uppercase text-xs tracking-widest shadow-xl shadow-indigo-200 flex items-center justify-center gap-3 transition-all cursor-pointer disabled:opacity-50"
              >
                {isUpdatingApp ? (
                  <>
                    <Loader2 className="w-5 h-5 animate-spin" />
                    Actualizando...
                  </>
                ) : (
                  <>
                    <RefreshCw className="w-5 h-5" />
                    Actualizar la Aplicación
                  </>
                )}
              </button>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
export default App;