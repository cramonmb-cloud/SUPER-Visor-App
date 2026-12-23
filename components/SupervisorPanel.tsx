import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Supervisor, Client, Visit, Guarantee, SystemSettings, WorkWeek, Financiera, GuarantorRange, Guarantor } from '../types';
import { Scan, MapPin, Camera, Check, X, Loader2, RefreshCw, UploadCloud, Map as MapIcon, User, Clock, CheckCircle, CheckCircle2, Home, Plus, Archive, Trash2, Lock, Smartphone, DollarSign, UserCheck, Users, QrCode, ChevronDown, ChevronUp, Calendar, Hash, Phone, History, Navigation, Package, Pencil, AlertTriangle, MessageSquare, Save, Search, ShieldCheck, ShieldAlert, Monitor, Image as LucideImage, Eye, UserMinus, Maximize2 } from 'lucide-react';
import { storage, db } from '../services/firebase';
import { ref, uploadBytes, getDownloadURL } from 'firebase/storage';
import { query, collection, where, getDocs, limit, deleteField } from 'firebase/firestore';
import { CachedImage } from './CachedImage';
import { checkClientCompleteness, countEffectiveGuarantees, normalizeGuarantees } from '../utils/clientUtils';
import { removeAccents, normalizePersonName, buildWeeksIndex, getClientLoanCycle, getClientLoanCycleIndexed, getWeekEnd, ClientLoanCycle } from '../constants';
import jsQR from 'jsqr';


interface SupervisorPanelProps {
    supervisor: Supervisor;
    clients: Client[];
    visits: Visit[];
    onRegisterClient: (qrId: string, data: Partial<Client>, isRenewal?: boolean, skipVisit?: boolean, originalClientId?: string) => Promise<void>;
    onRecordVisit: (qrId: string, lat: number, lng: number) => Promise<void>;
    onUpdateAvalVisit: (clientId: string, facadeUrl: string, lat: number, lng: number, index?: number, guarantees?: Guarantee[], photoUrl?: string, isComplete?: boolean) => Promise<void>;
    onUpdateClient: (clientId: string, data: Partial<Client>) => Promise<void>;
    onDeleteClient: (clientId: string) => Promise<void>;
    onFetchClient: (clientId: string) => Promise<Client | null>;
    onSearchClientsByName?: (query: string, financieraId?: string) => Promise<Client[]>;
    onLoadAllSupervisorClients?: (force?: boolean) => Promise<void>;
    onLoadMoreActiveWeeks?: () => Promise<void>;
    remainingActiveWeeksCount?: number;
    moreActiveWeeksLoaded?: boolean;
    isLoadingMoreActiveWeeks?: boolean;
    isInitialLoadingClients?: boolean;
    isLoadingAllClients?: boolean;
    allClientsLoaded?: boolean;
    validQRs: Set<string>;
    settings: SystemSettings;
    currentWeek?: WorkWeek;
    allWeeks: WorkWeek[];
    allSupervisors: Supervisor[];
    financieras: Financiera[];
    onUpdateSupervisorSelf?: (id: string, data: Partial<Supervisor>) => Promise<void>;
}

const compressImage = (file: File): Promise<File> => {
    return new Promise((resolve, reject) => {
        const objectUrl = URL.createObjectURL(file);
        const img = new Image();
        img.onload = () => {
            try {
                const maxSide = 1024;
                let width = img.width;
                let height = img.height;
                if (width > maxSide || height > maxSide) {
                    const ratio = Math.min(maxSide / width, maxSide / height);
                    width = Math.max(1, Math.round(width * ratio));
                    height = Math.max(1, Math.round(height * ratio));
                }
                const elem = document.createElement('canvas');
                elem.width = width;
                elem.height = height;
                const ctx = elem.getContext('2d');
                if (!ctx) {
                    URL.revokeObjectURL(objectUrl);
                    reject(new Error('No se pudo procesar la imagen en este dispositivo.'));
                    return;
                }
                ctx.drawImage(img, 0, 0, width, height);
                elem.toBlob((blob) => {
                    URL.revokeObjectURL(objectUrl);
                    if (!blob) { reject(new Error('La imagen resultante está vacía.')); return; }
                    const newFile = new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg', lastModified: Date.now() });
                    resolve(newFile);
                }, 'image/jpeg', 0.72);
            } catch (err) {
                URL.revokeObjectURL(objectUrl);
                reject(err);
            }
        };
        img.onerror = (error) => {
            URL.revokeObjectURL(objectUrl);
            reject(error);
        };
        img.src = objectUrl;
    });
};

export const SupervisorPanel: React.FC<SupervisorPanelProps> = ({
    supervisor, clients, visits, onRegisterClient, onRecordVisit, onUpdateAvalVisit, onUpdateClient, onDeleteClient, onFetchClient, onSearchClientsByName, onLoadAllSupervisorClients, onLoadMoreActiveWeeks, remainingActiveWeeksCount = 0, moreActiveWeeksLoaded = true, isLoadingMoreActiveWeeks = false, isInitialLoadingClients = false, isLoadingAllClients = false, allClientsLoaded = true, validQRs, settings, currentWeek, allWeeks = [], allSupervisors = [], financieras = [], onUpdateSupervisorSelf
}) => {
    const [view, setView] = useState<'list' | 'scan' | 'aval_visit'>('list');
    const [targetAvalClient, setTargetAvalClient] = useState<Client | null>(null);
    const [selectedClientHistory, setSelectedClientHistory] = useState<Client | null>(null);
    const [editingClient, setEditingClient] = useState<Client | null>(null); // State for editing
    const [deletingClient, setDeletingClient] = useState<Client | null>(null); // State for deleting confirmation
    const [scannedCode, setScannedCode] = useState<string>('');
    const [scanStatus, setScanStatus] = useState<'idle' | 'scanning' | 'processing' | 'found_new' | 'recording_visit' | 'visit_success' | 'invalid' | 'error'>('idle');
    const [cameraError, setCameraError] = useState<string>('');
    const [isUploading, setIsUploading] = useState(false);
    const [expandedHistWeek, setExpandedHistWeek] = useState<string | null>(null);
    const [showCommentsModal, setShowCommentsModal] = useState<Client | null>(null); // NEW: Modal for comments
    const [isRenewalMode, setIsRenewalMode] = useState(false); // NEW: Renewal mode
    const [renewalSourceClientId, setRenewalSourceClientId] = useState<string | null>(null); // NEW: Original Client ID for renewal
    const [clientSearchQuery, setClientSearchQuery] = useState(''); // NEW: Search query for renewal
    const [portfolioSearch, setPortfolioSearch] = useState(''); // Search bar on main supervisor list view
    const [scanMode, setScanMode] = useState<'visit' | 'search'>('visit');
    const scanModeRef = useRef<'visit' | 'search'>('visit');
    scanModeRef.current = scanMode;
    const [isSearchingServer, setIsSearchingServer] = useState(false);
    const [isSearchingRenewal, setIsSearchingRenewal] = useState(false);
    const [serverSearchStatus, setServerSearchStatus] = useState<string | null>(null);
    const [renewalSearchStatus, setRenewalSearchStatus] = useState<string | null>(null);
    const [invalidReason, setInvalidReason] = useState<'foreign_owner' | 'unauthorized' | null>(null);
    const [invalidOwnerName, setInvalidOwnerName] = useState<string | null>(null);
    const autoSearchedSupTermRef = useRef<string>('');
    const autoSearchedRenewalTermRef = useRef<string>('');
    const searchReqIdRef = useRef<number>(0);
    const renewalSearchReqIdRef = useRef<number>(0);
    const isSubmittingRef = useRef<boolean>(false);
    const scanAttemptIdRef = useRef<number>(0);
    const avalVisitInitKeyRef = useRef<string>('');
    const activeTabRef = useRef<'ACTIVE' | 'INACTIVE' | 'ARCHIVED' | 'ALL'>('ACTIVE');
    const [coincidenceClient, setCoincidenceClient] = useState<Client | null>(null); // NEW: Coincidence check state
    const [coincidenceAval, setCoincidenceAval] = useState<{ client: Client, count: number, isAlreadyClient: boolean, limit: number } | null>(null); // NEW: Coincidence check for aval
    const [ignoredNames, setIgnoredNames] = useState<string[]>([]); // NEW: Track ignored names to avoid re-triggering modal
    const [ignoredAvalNames, setIgnoredAvalNames] = useState<string[]>([]); // NEW: Track ignored aval names
    const [fullPhotoUrl, setFullPhotoUrl] = useState<string | null>(null); // NEW: Full screen photo view
    const [registrationError, setRegistrationError] = useState<{ title: string, message: string } | null>(null); // NEW: Registration error modal
    const [showManualInput, setShowManualInput] = useState(false); // NEW: Manual QR entry
    const [manualCodeInput, setManualCodeInput] = useState(''); // NEW: Manual QR entry value
    const [showCycleModal, setShowCycleModal] = useState(false); // NEW: Welcome modal for new cycle
    const [hasCheckedCycle, setHasCheckedCycle] = useState(false); // NEW: Avoid showing welcome modal multiple times
    const [dataLoaded, setDataLoaded] = useState(false); // NEW: Delay welcome modal check until data is synced

    // NEW: State for existing client as guarantor
    const [aval1IsClient, setAval1IsClient] = useState(false);
    const [aval2IsClient, setAval2IsClient] = useState(false);
    const [aval1Search, setAval1Search] = useState('');
    const [aval2Search, setAval2Search] = useState('');
    const [aval1SelectedClient, setAval1SelectedClient] = useState<Client | null>(null);
    const [aval2SelectedClient, setAval2SelectedClient] = useState<Client | null>(null);
    const [confirmedHomonymName, setConfirmedHomonymName] = useState<string | null>(null);
    const [clientActivityFilter, setClientActivityFilter] = useState<'ACTIVE' | 'INACTIVE' | 'ARCHIVED' | 'ALL'>('ACTIVE');
    const [tabLoadError, setTabLoadError] = useState<string | null>(null);

    const handleSelectActivityTab = useCallback(async (tab: 'ACTIVE' | 'INACTIVE' | 'ARCHIVED' | 'ALL') => {
        activeTabRef.current = tab;
        setClientActivityFilter(tab);
        setTabLoadError(null);
        if (tab !== 'ACTIVE' && onLoadAllSupervisorClients && !allClientsLoaded) {
            try {
                await onLoadAllSupervisorClients();
            } catch {
                if (activeTabRef.current === tab) {
                    setTabLoadError('No se pudo consultar la base de datos. Reintenta.');
                }
            }
        }
    }, [onLoadAllSupervisorClients, allClientsLoaded]);

    // Forms state
    const [clientName, setClientName] = useState('');
    const [showClientSuggestions, setShowClientSuggestions] = useState(false);
    const [showAvalSuggestions, setShowAvalSuggestions] = useState(false);
    const [fullScreenCoincidences, setFullScreenCoincidences] = useState<'client' | 'aval' | null>(null);
    const [clientAddress, setClientAddress] = useState('');
    const [creditAmount, setCreditAmount] = useState('');
    const [cellphone, setCellphone] = useState('');
    const [clientComments, setClientComments] = useState(''); // NEW: State for comments

    const [avalName, setAvalName] = useState('');
    const [avalAddress, setAvalAddress] = useState('');
    const [avalCellphone, setAvalCellphone] = useState('');

    const clientSuggestions = useMemo(() => {
        const norm = removeAccents(clientName.trim().replace(/\s+/g, ' ').toUpperCase());
        if (!norm || norm.length < 2 || isRenewalMode) return [];

        return clients
            .filter(c => {
                if (c.isArchived) return false;
                const normName = removeAccents((c.name || '').trim().replace(/\s+/g, ' ').toUpperCase());
                return normName.includes(norm);
            })
            .slice(0, 30)
            .map(c => {
                const supName = allSupervisors.find(s => s.id === c.supervisorId)?.name || supervisor.name || 'S/S';
                return {
                    ...c,
                    supervisorName: supName
                };
            });
    }, [clientName, clients, isRenewalMode, allSupervisors, supervisor]);

    const weeksIndex = useMemo(() => buildWeeksIndex(allWeeks), [allWeeks]);

    const financierasById = useMemo(() => {
        const map = new Map<string, Financiera>();
        for (const f of financieras) map.set(f.id, f);
        return map;
    }, [financieras]);

    const supervisorsById = useMemo(() => {
        const map = new Map<string, Supervisor>();
        for (const s of allSupervisors) map.set(s.id, s);
        return map;
    }, [allSupervisors]);

    const visitedInCurrentWeekSet = useMemo(() => {
        const set = new Set<string>();
        if (!currentWeek?.id) return set;
        for (const v of visits) {
            if (v.weekId === currentWeek.id) set.add(v.clientId);
        }
        return set;
    }, [visits, currentWeek?.id]);

    const { supClientsByNormName, supAvalPhotosByNormName } = useMemo(() => {
        const byName = new Map<string, Client>();
        const photos = new Map<string, { facadeUrl: string; photoUrl: string }>();
        for (const c of clients) {
            if (c.isArchived) continue;
            const cNorm = normalizePersonName(c.name);
            if (cNorm && !byName.has(cNorm)) byName.set(cNorm, c);
            if (Array.isArray(c.avales)) {
                for (const a of c.avales) {
                    const aNorm = normalizePersonName(a?.name);
                    if (!aNorm) continue;
                    const prev = photos.get(aNorm);
                    if (!prev) {
                        if (a.facadeUrl || a.photoUrl) {
                            photos.set(aNorm, { facadeUrl: a.facadeUrl || '', photoUrl: a.photoUrl || '' });
                        }
                    } else {
                        if (!prev.facadeUrl && a.facadeUrl) prev.facadeUrl = a.facadeUrl;
                        if (!prev.photoUrl && a.photoUrl) prev.photoUrl = a.photoUrl;
                    }
                }
            }
            if (c.avalName && (c.avalFacadeUrl || c.avalPhotoUrl)) {
                const aNorm = normalizePersonName(c.avalName);
                if (aNorm) {
                    const prev = photos.get(aNorm);
                    if (!prev) {
                        photos.set(aNorm, { facadeUrl: c.avalFacadeUrl || '', photoUrl: c.avalPhotoUrl || '' });
                    } else {
                        if (!prev.facadeUrl && c.avalFacadeUrl) prev.facadeUrl = c.avalFacadeUrl;
                        if (!prev.photoUrl && c.avalPhotoUrl) prev.photoUrl = c.avalPhotoUrl;
                    }
                }
            }
        }
        return { supClientsByNormName: byName, supAvalPhotosByNormName: photos };
    }, [clients]);

    const resolveAvalPhotos = useCallback((avalName?: string, currentFacade?: string, currentPhoto?: string) => {
        if (!avalName) return { facadeUrl: currentFacade || '', photoUrl: currentPhoto || '' };
        const norm = normalizePersonName(avalName);
        if (!norm) return { facadeUrl: currentFacade || '', photoUrl: currentPhoto || '' };

        let facade = currentFacade || '';
        let photo = currentPhoto || '';
        if (facade && photo) return { facadeUrl: facade, photoUrl: photo };

        const clientMatch = supClientsByNormName.get(norm);
        if (clientMatch) {
            if (!photo && clientMatch.clientPhotoUrl) photo = clientMatch.clientPhotoUrl;
            if (!facade && clientMatch.facadeUrl) facade = clientMatch.facadeUrl;
        }
        if (facade && photo) return { facadeUrl: facade, photoUrl: photo };

        const avalMatch = supAvalPhotosByNormName.get(norm);
        if (avalMatch) {
            if (!photo && avalMatch.photoUrl) photo = avalMatch.photoUrl;
            if (!facade && avalMatch.facadeUrl) facade = avalMatch.facadeUrl;
        }

        return { facadeUrl: facade, photoUrl: photo };
    }, [supClientsByNormName, supAvalPhotosByNormName]);

    // Helper to resolve contact information (address, cellphone) for an aval candidate without erroneously copying the client's home address
    const resolveAvalContact = useCallback((targetName: string): { address: string; cellphone: string } => {
        const norm = removeAccents((targetName || '').trim().toUpperCase());
        if (!norm) return { address: '', cellphone: '' };

        let foundAddress = '';
        let foundCellphone = '';

        // Priority 1: Check across all clients where this person is registered as an aval (avales array)
        for (const cl of clients) {
            if (cl.isArchived) continue;
            if (cl.avales && cl.avales.length > 0) {
                const match = cl.avales.find(a => a.name && removeAccents(a.name.trim().toUpperCase()) === norm);
                if (match) {
                    if (!foundAddress && match.address) foundAddress = match.address;
                    if (!foundCellphone && match.cellphone) foundCellphone = match.cellphone;
                }
            }
            if (cl.avalName && removeAccents(cl.avalName.trim().toUpperCase()) === norm) {
                const legacyAddr = cl.avalAddress || cl.avales?.[0]?.address || '';
                const legacyPhone = cl.avalCellphone || cl.avales?.[0]?.cellphone || '';
                if (!foundAddress && legacyAddr) foundAddress = legacyAddr;
                if (!foundCellphone && legacyPhone) foundCellphone = legacyPhone;
            }
            if (foundAddress && foundCellphone) return { address: foundAddress, cellphone: foundCellphone };
        }

        // Priority 2: Check if this person is registered as a Client themselves (only in that case can we use their address)
        for (const cl of clients) {
            if (cl.isArchived) continue;
            if (cl.name && removeAccents(cl.name.trim().toUpperCase()) === norm) {
                if (!foundAddress && cl.address) foundAddress = cl.address;
                if (!foundCellphone && cl.cellphone) foundCellphone = cl.cellphone;
            }
            if (foundAddress && foundCellphone) return { address: foundAddress, cellphone: foundCellphone };
        }

        return { address: foundAddress, cellphone: foundCellphone };
    }, [clients]);

    // Helper to extract specific aval data from a client record, strictly distinguishing between aval records and client record
    const resolveAvalDataFromClient = useCallback((targetClient: Client, targetAvalName: string): { address: string; cellphone: string; facadeUrl?: string; photoUrl?: string } => {
        const normTarget = removeAccents((targetAvalName || '').trim().toUpperCase());
        if (!normTarget || !targetClient) return { address: '', cellphone: '' };

        // 1. Check in targetClient.avales array
        if (targetClient.avales && targetClient.avales.length > 0) {
            const foundInArray = targetClient.avales.find(a => a.name && removeAccents(a.name.trim().toUpperCase()) === normTarget);
            if (foundInArray) {
                return {
                    address: foundInArray.address || '',
                    cellphone: foundInArray.cellphone || '',
                    facadeUrl: foundInArray.facadeUrl,
                    photoUrl: foundInArray.photoUrl
                };
            }
        }

        // 2. Check legacy avalName
        if (targetClient.avalName && removeAccents(targetClient.avalName.trim().toUpperCase()) === normTarget) {
            return {
                address: targetClient.avalAddress || targetClient.avales?.[0]?.address || '',
                cellphone: targetClient.avalCellphone || targetClient.avales?.[0]?.cellphone || '',
                facadeUrl: targetClient.avalFacadeUrl || targetClient.avales?.[0]?.facadeUrl,
                photoUrl: targetClient.avalPhotoUrl || targetClient.avales?.[0]?.photoUrl
            };
        }

        // 3. ONLY if targetClient IS this person (is client themselves)
        if (targetClient.name && removeAccents(targetClient.name.trim().toUpperCase()) === normTarget) {
            return {
                address: targetClient.address || '',
                cellphone: targetClient.cellphone || '',
                facadeUrl: targetClient.facadeUrl,
                photoUrl: targetClient.clientPhotoUrl
            };
        }

        // Fallback: if targetClient has avalAddress (legacy single aval), return avalAddress, NEVER client's personal address!
        return {
            address: targetClient.avalAddress || targetClient.avales?.[0]?.address || '',
            cellphone: targetClient.avalCellphone || targetClient.avales?.[0]?.cellphone || '',
            facadeUrl: targetClient.avalFacadeUrl || targetClient.avales?.[0]?.facadeUrl,
            photoUrl: targetClient.avalPhotoUrl || targetClient.avales?.[0]?.photoUrl
        };
    }, []);

    const avalSuggestions = useMemo(() => {
        const norm = removeAccents(avalName.trim().toUpperCase());
        if (!norm || norm.length < 2) return [];

        const normCurrentClient = removeAccents((clientName || '').trim().toUpperCase());

        const candidateMap = new Map<string, {
            id: string;
            name: string;
            address: string;
            cellphone: string;
            facadeUrl?: string;
            photoUrl?: string;
            guarantees?: (string | Guarantee)[];
            supervisorName: string;
            sourceClient: Client;
        }>();

        clients.forEach(cl => {
            if (cl.isArchived) return;
            const supName = allSupervisors.find(s => s.id === cl.supervisorId)?.name || supervisor.name || 'S/S';

            // 1. Check cl.avales array (modern multi-aval structure first)
            if (cl.avales && cl.avales.length > 0) {
                cl.avales.forEach((a, idx) => {
                    if (a.name) {
                        const normA = removeAccents(a.name.trim().toUpperCase());
                        // Never suggest the current client being registered as their own aval
                        if (normCurrentClient && normA === normCurrentClient) return;

                        if (normA.includes(norm)) {
                            if (!candidateMap.has(normA)) {
                                candidateMap.set(normA, {
                                    id: `aval-${cl.id}-${idx}`,
                                    name: a.name.trim().toUpperCase(),
                                    address: a.address || '',
                                    cellphone: a.cellphone || '',
                                    facadeUrl: a.facadeUrl || '',
                                    photoUrl: a.photoUrl || '',
                                    guarantees: a.guarantees || [],
                                    supervisorName: supName,
                                    sourceClient: cl
                                });
                            } else {
                                const existing = candidateMap.get(normA)!;
                                if (!existing.address && a.address) existing.address = a.address;
                                if (!existing.cellphone && a.cellphone) existing.cellphone = a.cellphone;
                                if (!existing.facadeUrl && a.facadeUrl) existing.facadeUrl = a.facadeUrl;
                                if (!existing.photoUrl && a.photoUrl) existing.photoUrl = a.photoUrl;
                                if ((!existing.guarantees || existing.guarantees.length === 0) && a.guarantees && a.guarantees.length > 0) {
                                    existing.guarantees = a.guarantees;
                                }
                            }
                        }
                    }
                });
            }

            // 2. Check legacy avalName
            if (cl.avalName) {
                const normAval = removeAccents(cl.avalName.trim().toUpperCase());
                // Never suggest the current client being registered as their own aval
                if (normCurrentClient && normAval === normCurrentClient) return;

                if (normAval.includes(norm)) {
                    const avalAddr = cl.avalAddress || cl.avales?.[0]?.address || '';
                    const avalPhone = cl.avalCellphone || cl.avales?.[0]?.cellphone || '';
                    const avalFacade = cl.avalFacadeUrl || cl.avales?.[0]?.facadeUrl || '';
                    const avalPhoto = cl.avalPhotoUrl || cl.avales?.[0]?.photoUrl || '';

                    if (!candidateMap.has(normAval)) {
                        candidateMap.set(normAval, {
                            id: `legacy-${cl.id}`,
                            name: cl.avalName.trim().toUpperCase(),
                            address: avalAddr,
                            cellphone: avalPhone,
                            facadeUrl: avalFacade,
                            photoUrl: avalPhoto,
                            guarantees: [],
                            supervisorName: supName,
                            sourceClient: cl
                        });
                    } else {
                        const existing = candidateMap.get(normAval)!;
                        if (!existing.address && avalAddr) existing.address = avalAddr;
                        if (!existing.cellphone && avalPhone) existing.cellphone = avalPhone;
                        if (!existing.facadeUrl && avalFacade) existing.facadeUrl = avalFacade;
                        if (!existing.photoUrl && avalPhoto) existing.photoUrl = avalPhoto;
                    }
                }
            }

            // 3. Check client themselves as an aval candidate (only if other clients, never the current one)
            if (cl.name) {
                const normClientName = removeAccents(cl.name.trim().toUpperCase());
                if (normCurrentClient && normClientName === normCurrentClient) return;

                if (normClientName.includes(norm)) {
                    if (!candidateMap.has(normClientName)) {
                        candidateMap.set(normClientName, {
                            id: `client-${cl.id}`,
                            name: cl.name.trim().toUpperCase(),
                            address: cl.address || '',
                            cellphone: cl.cellphone || '',
                            facadeUrl: cl.facadeUrl || '',
                            photoUrl: cl.clientPhotoUrl || '',
                            guarantees: cl.guarantees || [],
                            supervisorName: supName,
                            sourceClient: cl
                        });
                    } else {
                        const existing = candidateMap.get(normClientName)!;
                        if (!existing.address && cl.address) existing.address = cl.address;
                        if (!existing.cellphone && cl.cellphone) existing.cellphone = cl.cellphone;
                        if (!existing.facadeUrl && cl.facadeUrl) existing.facadeUrl = cl.facadeUrl;
                        if (!existing.photoUrl && cl.clientPhotoUrl) existing.photoUrl = cl.clientPhotoUrl;
                    }
                }
            }
        });

        return Array.from(candidateMap.values()).slice(0, 30);
    }, [avalName, clientName, clients, allSupervisors, supervisor]);

    const [aval2Name, setAval2Name] = useState('');
    const [aval2Address, setAval2Address] = useState('');
    const [aval2Cellphone, setAval2Cellphone] = useState('');

    const [aval3Name, setAval3Name] = useState('');
    const [aval3Address, setAval3Address] = useState('');
    const [aval3Cellphone, setAval3Cellphone] = useState('');

    const [facadeFile, setFacadeFile] = useState<File | null>(null);
    const [facadePreview, setFacadePreview] = useState<string | null>(null);
    const [confirmCardQrMatches, setConfirmCardQrMatches] = useState(false);
    const [avalGuarantees, setAvalGuarantees] = useState<Guarantee[]>([]);
    const [newAvalGuarantee, setNewAvalGuarantee] = useState('');
    const [aval1Guarantees, setAval1Guarantees] = useState<string[]>([]);
    const [newAval1Guarantee, setNewAval1Guarantee] = useState('');
    const [aval2Guarantees, setAval2Guarantees] = useState<string[]>([]);
    const [newAval2Guarantee, setNewAval2Guarantee] = useState('');
    const [aval3Guarantees, setAval3Guarantees] = useState<string[]>([]);
    const [newAval3Guarantee, setNewAval3Guarantee] = useState('');

    const mergeUniqueGuarantees = (existing: string[], input: string): string[] => {
        const incoming = normalizeGuarantees([{ description: input }]).map(g => g.description);
        if (incoming.length === 0) return existing;
        const seen = new Set(existing.map(g => g.trim().toUpperCase()));
        const next = [...existing];
        for (const item of incoming) {
            if (!seen.has(item)) {
                seen.add(item);
                next.push(item);
            }
        }
        return next;
    };

    const handleAddAval1Guarantee = () => {
        if (newAval1Guarantee.trim()) {
            setAval1Guarantees(prev => mergeUniqueGuarantees(prev, newAval1Guarantee));
            setNewAval1Guarantee('');
        }
    };
    const handleAddAval2Guarantee = () => {
        if (newAval2Guarantee.trim()) {
            setAval2Guarantees(prev => mergeUniqueGuarantees(prev, newAval2Guarantee));
            setNewAval2Guarantee('');
        }
    };
    const handleAddAval3Guarantee = () => {
        if (newAval3Guarantee.trim()) {
            setAval3Guarantees(prev => mergeUniqueGuarantees(prev, newAval3Guarantee));
            setNewAval3Guarantee('');
        }
    };
    const [clientPhotoFile, setClientPhotoFile] = useState<File | null>(null);
    const [clientPhotoPreview, setClientPhotoPreview] = useState<string | null>(null);
    const [avalFacadeFile, setAvalFacadeFile] = useState<File | null>(null);
    const [avalFacadePreview, setAvalFacadePreview] = useState<string | null>(null);
    const [avalPhotoFile, setAvalPhotoFile] = useState<File | null>(null);
    const [avalPhotoPreview, setAvalPhotoPreview] = useState<string | null>(null);

    const [aval2FacadeFile, setAval2FacadeFile] = useState<File | null>(null);
    const [aval2FacadePreview, setAval2FacadePreview] = useState<string | null>(null);
    const [aval2PhotoFile, setAval2PhotoFile] = useState<File | null>(null);
    const [aval2PhotoPreview, setAval2PhotoPreview] = useState<string | null>(null);

    const [aval3FacadeFile, setAval3FacadeFile] = useState<File | null>(null);
    const [aval3FacadePreview, setAval3FacadePreview] = useState<string | null>(null);
    const [aval3PhotoFile, setAval3PhotoFile] = useState<File | null>(null);
    const [aval3PhotoPreview, setAval3PhotoPreview] = useState<string | null>(null);

    const [selectedAvalIndex, setSelectedAvalIndex] = useState<number>(0);
    const [guarantees, setGuarantees] = useState<string[]>([]);
    const [newGuarantee, setNewGuarantee] = useState('');
    const [showCompletedFacade, setShowCompletedFacade] = useState(false);
    const [showCompletedAvalPhoto, setShowCompletedAvalPhoto] = useState(false);
    const [showCompletedGuarantees, setShowCompletedGuarantees] = useState(false);
    const [onlyShowPending, setOnlyShowPending] = useState(false);
    const [forceShowAvalInputs, setForceShowAvalInputs] = useState(false);

    // Determine minGuarantees: Prefer financiera-specific setting, fallback to global
    const supervisorFinanciera = financieras.find(f => f.id === supervisor.financieraId);
    const minGuarantees = supervisorFinanciera?.minGuarantees ??
        settings.registrationRules?.minGuarantees ??
        (settings.registrationRules?.requireGuarantee ? 1 : 0);
    const requireClientPhoto = supervisorFinanciera?.requireClientPhoto ?? false;
    const requireFacade = supervisorFinanciera?.requireFacade ?? settings.registrationRules?.requireFacade ?? true;
    const requireGuarantorPhoto = supervisorFinanciera?.requireGuarantorPhoto ?? false;
    const requireGuarantorFacade = supervisorFinanciera?.requireGuarantorFacade ?? true;
    const maxClientActiveLoans = supervisorFinanciera?.maxClientActiveLoans ?? 1;
    const maxAvalRegistrations = supervisorFinanciera?.maxAvalRegistrations ?? 2;
    const maxClientAsAval = supervisorFinanciera?.maxClientAsAval ?? 2;

    // NEW: Calculate required avales based on credit amount
    const amountNum = Number(creditAmount);
    let requiredAvales = 1;
    if (supervisorFinanciera?.guarantorRules && supervisorFinanciera.guarantorRules.length > 0) {
        const match = supervisorFinanciera.guarantorRules.find(r => amountNum >= r.minAmount && amountNum <= r.maxAmount);
        if (match) requiredAvales = match.requiredGuarantors;
        else {
            // If amount exceeds all ranges, take the rule with the highest minAmount
            const sortedRules = [...supervisorFinanciera.guarantorRules].sort((a, b) => b.minAmount - a.minAmount);
            if (amountNum > sortedRules[0].maxAmount) {
                requiredAvales = sortedRules[0].requiredGuarantors;
            }
        }
    }

    const getClientFormProgress = () => {
        let total = 4; // Name, Address, Amount, Cellphone
        let filled = 0;
        if (clientName.trim()) filled++;
        if (clientAddress.trim()) filled++;
        if (Number(creditAmount) > 0) filled++;
        if (cellphone.trim().length >= 10) filled++;

        // Guarantees
        if (minGuarantees > 0) {
            total += 1;
            const currentTotal = countEffectiveGuarantees(guarantees) + (newGuarantee.trim() ? countEffectiveGuarantees([newGuarantee.trim()]) : 0);
            if (currentTotal >= minGuarantees) filled++;
        }

        // Photos
        if (requireFacade) {
            total++;
            if (facadeFile || facadePreview) filled++;
        }
        if (requireClientPhoto) {
            total++;
            if (clientPhotoFile || clientPhotoPreview) filled++;
        }

        return total > 0 ? Math.round((filled / total) * 100) : 0;
    };

    const getAvalFormProgress = () => {
        let total = 0;
        let filled = 0;
        const minGAval = supervisorFinanciera?.minGuaranteesForAval ?? (supervisorFinanciera?.requireGuaranteesForAval ? 1 : 0);

        // Aval 1
        total += 3;
        if (avalName.trim()) filled++;
        if (avalAddress.trim()) filled++;
        if (avalCellphone.trim().length >= 10) filled++;
        if (minGAval > 0) {
            total += 1;
            const curAval1G = countEffectiveGuarantees(aval1Guarantees) + (newAval1Guarantee.trim() ? countEffectiveGuarantees([newAval1Guarantee.trim()]) : 0);
            if (curAval1G >= minGAval) filled++;
        }

        if (requireGuarantorFacade) {
            total++;
            if (avalFacadeFile || avalFacadePreview || (aval1IsClient && aval1SelectedClient?.facadeUrl)) filled++;
        }
        if (requireGuarantorPhoto) {
            total++;
            if (avalPhotoFile || avalPhotoPreview || (aval1IsClient && aval1SelectedClient?.clientPhotoUrl)) filled++;
        }

        // Aval 2
        if (requiredAvales >= 2) {
            total += 3;
            if (aval2Name.trim()) filled++;
            if (aval2Address.trim()) filled++;
            if (aval2Cellphone.trim().length >= 10) filled++;
            if (minGAval > 0) {
                total += 1;
                const curAval2G = countEffectiveGuarantees(aval2Guarantees) + (newAval2Guarantee.trim() ? countEffectiveGuarantees([newAval2Guarantee.trim()]) : 0);
                if (curAval2G >= minGAval) filled++;
            }

            if (requireGuarantorFacade) {
                total++;
                if (aval2FacadeFile || aval2FacadePreview || (aval2IsClient && aval2SelectedClient?.facadeUrl)) filled++;
            }
            if (requireGuarantorPhoto) {
                total++;
                if (aval2PhotoFile || aval2PhotoPreview || (aval2IsClient && aval2SelectedClient?.clientPhotoUrl)) filled++;
            }
        }

        // Aval 3
        if (requiredAvales >= 3) {
            total += 3;
            if (aval3Name.trim()) filled++;
            if (aval3Address.trim()) filled++;
            if (aval3Cellphone.trim().length >= 10) filled++;
            if (minGAval > 0) {
                total += 1;
                const curAval3G = countEffectiveGuarantees(aval3Guarantees) + (newAval3Guarantee.trim() ? countEffectiveGuarantees([newAval3Guarantee.trim()]) : 0);
                if (curAval3G >= minGAval) filled++;
            }

            if (requireGuarantorFacade) {
                total++;
                if (aval3FacadeFile || aval3FacadePreview) filled++;
            }
            if (requireGuarantorPhoto) {
                total++;
                if (aval3PhotoFile || aval3PhotoPreview) filled++;
            }
        }

        return total > 0 ? Math.round((filled / total) * 100) : 0;
    };

    const getClientDetailProgress = (client: any) => {
        let total = 4;
        let filled = 0;
        if (client.name?.trim()) filled++;
        if (client.address?.trim()) filled++;
        if (Number(client.creditAmount) > 0) filled++;
        if (client.cellphone?.trim().length >= 10) filled++;

        const clientFin = financieras.find(f => f.id === client.financieraId) || supervisorFinanciera;
        const minG = clientFin?.minGuarantees ?? settings.registrationRules?.minGuarantees ?? (settings.registrationRules?.requireGuarantee ? 1 : 0);
        if (minG > 0) {
            total += 1;
            if (countEffectiveGuarantees(client.guarantees) >= minG) filled++;
        }

        const reqFacade = clientFin?.requireFacade ?? requireFacade;
        if (reqFacade) {
            total++;
            if (client.facadeUrl) filled++;
        }
        const reqClientPhoto = clientFin?.requireClientPhoto ?? requireClientPhoto;
        if (reqClientPhoto) {
            total++;
            if (client.clientPhotoUrl) filled++;
        }

        return total > 0 ? Math.round((filled / total) * 100) : 0;
    };

    const getAvalDetailProgress = (client: any) => {
        let total = 0;
        let filled = 0;

        const clientFin = financieras.find(f => f.id === client.financieraId) || supervisorFinanciera;
        const minGAval = clientFin?.minGuaranteesForAval ?? (clientFin?.requireGuaranteesForAval ? 1 : 0);
        const reqGuarantorFacade = clientFin?.requireGuarantorFacade ?? requireGuarantorFacade;
        const reqGuarantorPhoto = clientFin?.requireGuarantorPhoto ?? requireGuarantorPhoto;

        const list = client.avales && client.avales.length > 0
            ? client.avales
            : [{
                name: client.avalName,
                address: client.avalAddress,
                cellphone: client.avalCellphone,
                facadeUrl: client.avalFacadeUrl,
                photoUrl: client.avalPhotoUrl,
                guarantees: []
            }];

        // Determine required avales based on client creditAmount
        const amt = Number(client.creditAmount || 0);
        let reqAvals = 1;
        if (clientFin?.guarantorRules && clientFin.guarantorRules.length > 0) {
            const match = clientFin.guarantorRules.find(r => amt >= r.minAmount && amt <= r.maxAmount);
            if (match) reqAvals = match.requiredGuarantors;
            else {
                const sortedRules = [...clientFin.guarantorRules].sort((a, b) => b.minAmount - a.minAmount);
                if (amt > sortedRules[0].maxAmount) {
                    reqAvals = sortedRules[0].requiredGuarantors;
                }
            }
        }

        list.slice(0, reqAvals).forEach((av: any, idx: number) => {
            total += 3;
            if (av.name?.trim()) filled++;
            if (av.address?.trim()) filled++;
            if (av.cellphone?.trim().length >= 10) filled++;
            if (minGAval > 0) {
                total += 1;
                if (countEffectiveGuarantees(av.guarantees) >= minGAval) filled++;
            }

            // Fachada requerida para CADA aval
            if (reqGuarantorFacade) {
                total++;
                const resolved = resolveAvalPhotos(av.name, (idx === 0 ? (av.facadeUrl || client.avalFacadeUrl) : av.facadeUrl), (idx === 0 ? (av.photoUrl || client.avalPhotoUrl) : av.photoUrl));
                const facade = resolved.facadeUrl;
                if (facade) filled++;
            }
            if (reqGuarantorPhoto) {
                total++;
                const resolved = resolveAvalPhotos(av.name, (idx === 0 ? (av.facadeUrl || client.avalFacadeUrl) : av.facadeUrl), (idx === 0 ? (av.photoUrl || client.avalPhotoUrl) : av.photoUrl));
                const photo = resolved.photoUrl;
                if (photo) filled++;
            }
        });

        // If list length is less than required, add the missing ones to the total
        if (list.length < reqAvals) {
            total += (reqAvals - list.length) * (3 + (minGAval > 0 ? 1 : 0) + (reqGuarantorFacade ? 1 : 0) + (reqGuarantorPhoto ? 1 : 0));
        }

        return total > 0 ? Math.round((filled / total) * 100) : 0;
    };

    const getProgressStyles = (pct: number) => {
        if (pct < 20) {
            return {
                pill: "bg-red-50 border-red-100/50 text-red-700",
                barBg: "bg-red-100/60",
                barFill: "bg-red-500"
            };
        } else if (pct < 100) {
            return {
                pill: "bg-blue-50 border-blue-100/50 text-blue-700",
                barBg: "bg-blue-100/60",
                barFill: "bg-blue-600"
            };
        } else {
            return {
                pill: "bg-emerald-50 border-emerald-100/50 text-emerald-700",
                barBg: "bg-emerald-100/60",
                barFill: "bg-emerald-600"
            };
        }
    };

    const videoRef = useRef<HTMLVideoElement>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const animationFrameRef = useRef<number>(0);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const clientPhotoInputRef = useRef<HTMLInputElement>(null);
    const guarantorPhotoInputRef = useRef<HTMLInputElement>(null);
    const guarantorFacadeInputRef = useRef<HTMLInputElement>(null);
    const guarantor2PhotoInputRef = useRef<HTMLInputElement>(null);
    const guarantor2FacadeInputRef = useRef<HTMLInputElement>(null);
    const guarantor3PhotoInputRef = useRef<HTMLInputElement>(null);
    const guarantor3FacadeInputRef = useRef<HTMLInputElement>(null);

    // Grouping logic for clients (memoized + indexed O(C) instead of O(C*W log W))
    const supervisorClients = useMemo(
        () => clients.filter(c => c.supervisorId === supervisor.id && !c.isArchived),
        [clients, supervisor.id]
    );

    const archivedSupervisorClients = useMemo(
        () => clients
            .filter(c => c.supervisorId === supervisor.id && !!c.isArchived)
            .sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0)),
        [clients, supervisor.id]
    );

    // Clients from the same financiera for renewal search
    const financieraClients = useMemo(() => clients.filter(c =>
        c.financieraId === supervisor.financieraId &&
        !c.isArchived
    ), [clients, supervisor.financieraId]);

    const financieraGuarantorCandidates = useMemo(() => {
        const candidateMap = new Map<string, { name: string; address: string; cellphone: string; facadeUrl?: string; photoUrl?: string }>();

        // 1. Process avales from modern avales[] array first (most accurate for guarantors)
        financieraClients.forEach(c => {
            if (c.avales && Array.isArray(c.avales)) {
                c.avales.forEach(av => {
                    if (!av.name) return;
                    const normalized = removeAccents(av.name.trim().toUpperCase());
                    if (!normalized) return;
                    if (!candidateMap.has(normalized)) {
                        candidateMap.set(normalized, {
                            name: av.name.trim().toUpperCase(),
                            address: av.address || '',
                            cellphone: av.cellphone || '',
                            facadeUrl: av.facadeUrl,
                            photoUrl: av.photoUrl
                        });
                    } else {
                        const item = candidateMap.get(normalized)!;
                        if (!item.address && av.address) item.address = av.address;
                        if (!item.cellphone && av.cellphone) item.cellphone = av.cellphone;
                        if (!item.facadeUrl && av.facadeUrl) item.facadeUrl = av.facadeUrl;
                        if (!item.photoUrl && av.photoUrl) item.photoUrl = av.photoUrl;
                    }
                });
            }

            // 2. Process legacy avalName
            if (c.avalName) {
                const normalized = removeAccents(c.avalName.trim().toUpperCase());
                if (normalized) {
                    const avalAddr = c.avalAddress || c.avales?.[0]?.address || '';
                    const avalPhone = c.avalCellphone || c.avales?.[0]?.cellphone || '';
                    const avalFacade = c.avalFacadeUrl || c.avales?.[0]?.facadeUrl;
                    const avalPhoto = c.avalPhotoUrl || c.avales?.[0]?.photoUrl;

                    if (!candidateMap.has(normalized)) {
                        candidateMap.set(normalized, {
                            name: c.avalName.trim().toUpperCase(),
                            address: avalAddr,
                            cellphone: avalPhone,
                            facadeUrl: avalFacade,
                            photoUrl: avalPhoto
                        });
                    } else {
                        const item = candidateMap.get(normalized)!;
                        if (!item.address && avalAddr) item.address = avalAddr;
                        if (!item.cellphone && avalPhone) item.cellphone = avalPhone;
                        if (!item.facadeUrl && avalFacade) item.facadeUrl = avalFacade;
                        if (!item.photoUrl && avalPhoto) item.photoUrl = avalPhoto;
                    }
                }
            }
        });

        // 3. Process clients themselves as candidates (e.g. if a client acts as an aval elsewhere)
        financieraClients.forEach(c => {
            const normalized = removeAccents((c.name || '').trim().toUpperCase());
            if (!normalized) return;
            if (!candidateMap.has(normalized)) {
                candidateMap.set(normalized, {
                    name: c.name.trim().toUpperCase(),
                    address: c.address || '',
                    cellphone: c.cellphone || '',
                    facadeUrl: c.facadeUrl,
                    photoUrl: c.clientPhotoUrl
                });
            } else {
                const item = candidateMap.get(normalized)!;
                if (!item.address && c.address) item.address = c.address;
                if (!item.cellphone && c.cellphone) item.cellphone = c.cellphone;
                if (!item.facadeUrl && c.facadeUrl) item.facadeUrl = c.facadeUrl;
                if (!item.photoUrl && c.clientPhotoUrl) item.photoUrl = c.clientPhotoUrl;
            }
        });

        return Array.from(candidateMap.values());
    }, [financieraClients]);

    const { activeSupervisorClientsCount, inactiveSupervisorClientsCount, clientCycleById } = useMemo(() => {
        const cycleMap = new Map<string, ClientLoanCycle>();
        const nowTs = Date.now();
        let activeCount = 0;
        for (const c of supervisorClients) {
            const cycle = getClientLoanCycleIndexed(c, weeksIndex, nowTs);
            cycleMap.set(c.id, cycle);
            if (cycle.isActive) activeCount++;
        }
        return {
            activeSupervisorClientsCount: activeCount,
            inactiveSupervisorClientsCount: supervisorClients.length - activeCount,
            clientCycleById: cycleMap
        };
    }, [supervisorClients, weeksIndex]);

    const filteredSupervisorClients = useMemo(() => {
        if (clientActivityFilter === 'ARCHIVED') return [];
        return supervisorClients.filter(c => {
            if (clientActivityFilter === 'ALL') return true;
            const cycle = clientCycleById.get(c.id) || getClientLoanCycleIndexed(c, weeksIndex);
            return clientActivityFilter === 'ACTIVE' ? cycle.isActive : !cycle.isActive;
        });
    }, [supervisorClients, clientActivityFilter, clientCycleById, weeksIndex]);

    // Direct search across ALL loaded supervisor clients (and matching financiera clients, including archived hits)
    const portfolioSearchResults = useMemo(() => {
        const raw = portfolioSearch.trim();
        if (raw.length < 2) return [];
        const norm = normalizePersonName(raw);
        const upper = raw.toUpperCase();
        const digits = raw.replace(/\D/g, '');
        const matchFields = (c: Client) => {
            if (norm && normalizePersonName(c.name).includes(norm)) return true;
            if (c.id.toUpperCase().includes(upper)) return true;
            if (c.address && norm && normalizePersonName(c.address).includes(norm)) return true;
            if (digits.length >= 4 && c.cellphone && c.cellphone.replace(/\D/g, '').includes(digits)) return true;
            return false;
        };
        if (clientActivityFilter === 'ARCHIVED') {
            return archivedSupervisorClients.filter(matchFields);
        }
        const ownActiveHits = supervisorClients.filter(matchFields).sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0));
        const seen = new Set(ownActiveHits.map(c => c.id));
        const ownArchivedHits = archivedSupervisorClients.filter(c => !seen.has(c.id) && matchFields(c));
        ownArchivedHits.forEach(c => seen.add(c.id));
        const otherHits = financieraClients.filter(c => !seen.has(c.id) && matchFields(c)).slice(0, 15);
        return [...ownActiveHits, ...ownArchivedHits, ...otherHits];
    }, [portfolioSearch, clientActivityFilter, archivedSupervisorClients, supervisorClients, financieraClients]);

    const handleServerPortfolioSearch = useCallback(async () => {
        const term = portfolioSearch.trim();
        if (!onSearchClientsByName || term.length < 3) return;
        const reqId = ++searchReqIdRef.current;
        autoSearchedSupTermRef.current = term.toUpperCase();
        setIsSearchingServer(true);
        setServerSearchStatus(null);
        try {
            const found = await onSearchClientsByName(term, supervisor.financieraId);
            if (searchReqIdRef.current !== reqId) return;
            if (found.length === 0) {
                setServerSearchStatus('No se encontraron coincidencias en el servidor.');
            } else if (clientActivityFilter === 'ARCHIVED') {
                const archivedCount = found.filter(c => c.isArchived && c.supervisorId === supervisor.id).length;
                setServerSearchStatus(
                    archivedCount > 0
                        ? `${archivedCount} archivado(s) encontrado(s).`
                        : `${found.length} coincidencia(s) en el servidor (cambia a Activos o Todos para verlos).`
                );
            } else {
                setServerSearchStatus(`${found.length} coincidencia(s) cargada(s) desde el servidor.`);
            }
        } catch {
            if (searchReqIdRef.current !== reqId) return;
            autoSearchedSupTermRef.current = '';
            setServerSearchStatus('Error al consultar el servidor. Reintenta.');
        } finally {
            if (searchReqIdRef.current === reqId) setIsSearchingServer(false);
        }
    }, [portfolioSearch, onSearchClientsByName, supervisor.financieraId, supervisor.id, clientActivityFilter]);

    // Auto-search Firestore when local portfolio search finds 0 matches
    useEffect(() => {
        const term = portfolioSearch.trim();
        if (!term || term.length < 3) {
            autoSearchedSupTermRef.current = '';
            searchReqIdRef.current++;
            setServerSearchStatus(null);
            return;
        }
        if (!onSearchClientsByName || portfolioSearchResults.length > 0) return;
        const termKey = term.toUpperCase();
        if (autoSearchedSupTermRef.current === termKey) return;

        const timer = setTimeout(() => {
            const reqId = ++searchReqIdRef.current;
            autoSearchedSupTermRef.current = termKey;
            setIsSearchingServer(true);
            setServerSearchStatus(null);
            onSearchClientsByName(term, supervisor.financieraId)
                .then((found) => {
                    if (searchReqIdRef.current !== reqId) return;
                    if (found.length === 0) {
                        setServerSearchStatus('No se encontraron coincidencias en el servidor.');
                    } else if (activeTabRef.current === 'ARCHIVED') {
                        const archivedCount = found.filter(c => c.isArchived && c.supervisorId === supervisor.id).length;
                        setServerSearchStatus(
                            archivedCount > 0
                                ? `${archivedCount} archivado(s) encontrado(s).`
                                : `${found.length} coincidencia(s) en el servidor (cambia a Activos o Todos para verlos).`
                        );
                    } else {
                        setServerSearchStatus(`${found.length} coincidencia(s) cargada(s) desde el servidor.`);
                    }
                })
                .catch(() => {
                    if (searchReqIdRef.current !== reqId) return;
                    autoSearchedSupTermRef.current = '';
                    setServerSearchStatus('Error al consultar el servidor.');
                })
                .finally(() => {
                    if (searchReqIdRef.current === reqId) setIsSearchingServer(false);
                });
        }, 400);

        return () => clearTimeout(timer);
    }, [portfolioSearch, portfolioSearchResults.length, onSearchClientsByName, supervisor.financieraId, supervisor.id]);

    // Auto-search Firestore in renewal mode when local matches are 0
    const renewalLocalMatchesCount = useMemo(() => {
        if (!isRenewalMode) return 0;
        const raw = clientSearchQuery.trim();
        if (raw.length <= 2) return 0;
        const normQ = normalizePersonName(raw);
        const upperQ = raw.toUpperCase();
        const digitsQ = raw.replace(/\D/g, '');
        return financieraClients.filter(c =>
            normalizePersonName(c.name).includes(normQ) ||
            c.id.toUpperCase().includes(upperQ) ||
            (digitsQ.length >= 4 && (c.cellphone || '').replace(/\D/g, '').includes(digitsQ))
        ).length;
    }, [isRenewalMode, clientSearchQuery, financieraClients]);

    useEffect(() => {
        if (!isRenewalMode) {
            autoSearchedRenewalTermRef.current = '';
            renewalSearchReqIdRef.current++;
            return;
        }
        const term = clientSearchQuery.trim();
        if (term.length <= 2) {
            autoSearchedRenewalTermRef.current = '';
            renewalSearchReqIdRef.current++;
            return;
        }
        if (!onSearchClientsByName || renewalLocalMatchesCount > 0) return;
        const termKey = term.toUpperCase();
        if (autoSearchedRenewalTermRef.current === termKey) return;

        const timer = setTimeout(() => {
            const reqId = ++renewalSearchReqIdRef.current;
            autoSearchedRenewalTermRef.current = termKey;
            setIsSearchingRenewal(true);
            setRenewalSearchStatus(null);
            onSearchClientsByName(term, supervisor.financieraId)
                .then((found) => {
                    if (renewalSearchReqIdRef.current !== reqId) return;
                    if (found.length === 0) {
                        setRenewalSearchStatus('Sin coincidencias en el servidor.');
                    }
                })
                .catch(() => {
                    if (renewalSearchReqIdRef.current !== reqId) return;
                    autoSearchedRenewalTermRef.current = '';
                    setRenewalSearchStatus('Error al consultar el servidor.');
                })
                .finally(() => {
                    if (renewalSearchReqIdRef.current === reqId) setIsSearchingRenewal(false);
                });
        }, 400);

        return () => clearTimeout(timer);
    }, [isRenewalMode, clientSearchQuery, renewalLocalMatchesCount, onSearchClientsByName, supervisor.financieraId]);

    const { currentWeekClients, pastWeeksGrouped, otherClients } = useMemo(() => {
        const current: Client[] = [];
        const groupedMap = new Map<string, Client[]>();
        const others: Client[] = [];
        const currentWeekEnd = currentWeek ? getWeekEnd(currentWeek) : 0;

        for (const c of filteredSupervisorClients) {
            if (currentWeek) {
                const inCurrent = c.weekId
                    ? c.weekId === currentWeek.id
                    : (c.registeredAt >= currentWeek.startDate && c.registeredAt <= currentWeekEnd);
                if (inCurrent) {
                    current.push(c);
                    continue;
                }
            }
            let matchedWeekId: string | null = null;
            if (c.weekId && weeksIndex.byId.has(c.weekId)) {
                matchedWeekId = c.weekId;
            } else {
                for (let i = allWeeks.length - 1; i >= 0; i--) {
                    const w = allWeeks[i];
                    if (w.id === currentWeek?.id) continue;
                    if (c.registeredAt >= w.startDate && c.registeredAt <= getWeekEnd(w)) {
                        matchedWeekId = w.id;
                        break;
                    }
                }
            }
            if (matchedWeekId && matchedWeekId !== currentWeek?.id) {
                const list = groupedMap.get(matchedWeekId);
                if (list) list.push(c);
                else groupedMap.set(matchedWeekId, [c]);
            } else {
                others.push(c);
            }
        }

        current.sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0));
        others.sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0));
        const past = allWeeks
            .filter(w => w.id !== currentWeek?.id && groupedMap.has(w.id))
            .map(week => ({
                week,
                clients: (groupedMap.get(week.id) || []).sort((a, b) => (b.registeredAt || 0) - (a.registeredAt || 0))
            }))
            .sort((a, b) => b.week.startDate - a.week.startDate);

        return { currentWeekClients: current, pastWeeksGrouped: past, otherClients: others };
    }, [filteredSupervisorClients, currentWeek, allWeeks, weeksIndex]);

    const getCurrentLocation = (allowFallback = false): Promise<{ lat: number, lng: number, gpsPending?: boolean }> => {
        return new Promise((resolve, reject) => {
            if (!navigator.geolocation) {
                if (allowFallback) resolve({ lat: 0, lng: 0, gpsPending: true });
                else reject(new Error("No GPS"));
                return;
            }
            navigator.geolocation.getCurrentPosition(
                (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
                () => {
                    navigator.geolocation.getCurrentPosition(
                        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
                        (err2) => {
                            if (allowFallback) resolve({ lat: 0, lng: 0, gpsPending: true });
                            else reject(err2);
                        },
                        { enableHighAccuracy: false, timeout: 6000, maximumAge: 60000 }
                    );
                },
                { enableHighAccuracy: true, timeout: 8000, maximumAge: 15000 }
            );
        });
    };

    const scannerActiveRef = useRef(false);
    const lastQrScanTsRef = useRef(0);

    const startScanning = useCallback(() => {
        if (!currentWeek && scanModeRef.current !== 'search') return;
        scannerActiveRef.current = true;
        setCameraError('');
        setScanStatus('scanning');
        navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } })
            .then((stream) => {
                if (!scannerActiveRef.current || !videoRef.current) {
                    stream.getTracks().forEach(t => t.stop());
                    return;
                }
                videoRef.current.srcObject = stream;
                videoRef.current.setAttribute("playsinline", "true");
                videoRef.current.play().catch(() => {});
                animationFrameRef.current = requestAnimationFrame(tick);
            }).catch(() => {
                if (!scannerActiveRef.current) return;
                setCameraError("Error cámara");
                setScanStatus('error');
            });
    }, [currentWeek, scanMode]);

    const tick = () => {
        if (!scannerActiveRef.current || !videoRef.current || !canvasRef.current) return;
        const now = performance.now();
        // Throttle QR decoding to ~8 fps and downscale to <=640px wide for smooth low-end Android performance
        if (now - lastQrScanTsRef.current >= 120 && videoRef.current.readyState === videoRef.current.HAVE_ENOUGH_DATA) {
            lastQrScanTsRef.current = now;
            const canvas = canvasRef.current;
            const video = videoRef.current;
            const vw = video.videoWidth;
            const vh = video.videoHeight;
            if (vw > 0 && vh > 0) {
                const scale = vw > 640 ? 640 / vw : 1;
                canvas.width = Math.round(vw * scale);
                canvas.height = Math.round(vh * scale);
                const ctx = canvas.getContext('2d', { willReadFrequently: true });
                if (ctx) {
                    try {
                        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
                        const code = jsQR(imageData.data, imageData.width, imageData.height);
                        if (code?.data) { handleScanSuccess(code.data); return; }
                    } catch (err) {
                        console.error("Error al procesar cuadro de video QR:", err);
                    }
                }
            }
        }
        animationFrameRef.current = requestAnimationFrame(tick);
    };

    const stopScanning = useCallback(() => {
        scannerActiveRef.current = false;
        if (videoRef.current?.srcObject) {
            (videoRef.current.srcObject as MediaStream).getTracks().forEach(t => t.stop());
            videoRef.current.srcObject = null;
        }
        if (animationFrameRef.current) {
            cancelAnimationFrame(animationFrameRef.current);
            animationFrameRef.current = null;
        }
    }, []);

    useEffect(() => {
        // Only start camera when actually scanning/idle (never wipe found_new / processing / invalid forms on week updates!)
        if (view === 'scan' && (scanStatus === 'idle' || scanStatus === 'scanning')) {
            startScanning();
        } else {
            stopScanning();
        }
        return () => stopScanning();
    }, [view, scanStatus, startScanning, stopScanning]);

    useEffect(() => {
        if (view !== 'aval_visit' || !targetAvalClient) {
            avalVisitInitKeyRef.current = '';
            return;
        }
        // Initialize ONLY once per opened aval visit so live Firestore snapshots NEVER wipe in-progress photos/guarantees
        const initKey = `${view}:${targetAvalClient.id}:${selectedAvalIndex}`;
        if (avalVisitInitKeyRef.current === initKey) return;
        avalVisitInitKeyRef.current = initKey;

        setShowCompletedFacade(false);
        setShowCompletedAvalPhoto(false);
        setShowCompletedGuarantees(false);
        setForceShowAvalInputs(false);

        const curAval = (targetAvalClient.avales && targetAvalClient.avales[selectedAvalIndex])
            ? targetAvalClient.avales[selectedAvalIndex]
            : (selectedAvalIndex === 0 ? {
                name: targetAvalClient.avalName,
                address: targetAvalClient.avalAddress,
                cellphone: targetAvalClient.avalCellphone,
                facadeUrl: targetAvalClient.avalFacadeUrl,
                photoUrl: targetAvalClient.avalPhotoUrl,
                guarantees: targetAvalClient.avales?.[0]?.guarantees || []
            } : null);

        const rawGuarantees = curAval?.guarantees || (selectedAvalIndex === 0 ? (targetAvalClient.avales?.[0]?.guarantees || []) : []) || [];
        const initialGuarantees: Guarantee[] = rawGuarantees.map((g: any) => typeof g === 'string' ? { description: g } : g);
        setAvalGuarantees(initialGuarantees);

        const resolved = resolveAvalPhotos(
            curAval?.name || (selectedAvalIndex === 0 ? targetAvalClient.avalName : ''),
            curAval?.facadeUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalFacadeUrl : ''),
            curAval?.photoUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalPhotoUrl : '')
        );

        const initialFacade = curAval?.facadeUrl || resolved.facadeUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalFacadeUrl : '') || null;
        const initialPhoto = curAval?.photoUrl || resolved.photoUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalPhotoUrl : '') || null;

        setFacadePreview(initialFacade);
        setAvalFacadePreview(initialFacade);
        setAvalPhotoPreview(initialPhoto);
        setFacadeFile(null);
        setAvalPhotoFile(null);
    }, [view, targetAvalClient, selectedAvalIndex, resolveAvalPhotos]);

    const handleScanSuccess = async (code: string) => {
        const attemptId = ++scanAttemptIdRef.current;
        let safetyTimeout: ReturnType<typeof setTimeout> | undefined;
        try {
            stopScanning();
            const normalizedCode = code.trim().toUpperCase();
            setScannedCode(normalizedCode);
            setInvalidReason(null);
            setInvalidOwnerName(null);

            // Search mode: find an existing client by QR without recording a visit
            if (scanModeRef.current === 'search') {
                setScanStatus('processing');
                let found = clients.find(c => c.id.toUpperCase() === normalizedCode) || null;
                if (!found) {
                    found = await onFetchClient(normalizedCode);
                }
                if (scanAttemptIdRef.current !== attemptId) return;
                setPortfolioSearch(normalizedCode);
                setScanMode('visit');
                scanModeRef.current = 'visit';
                setShowManualInput(false);
                setManualCodeInput('');
                setScanStatus('idle');
                setView('list');

                if (found) {
                    setServerSearchStatus(`Cliente encontrado por QR: ${found.name}`);
                    setSelectedClientHistory(found);
                } else {
                    setServerSearchStatus(`No se encontró ningún cliente con el QR ${normalizedCode}.`);
                }
                return;
            }

            setScanStatus('processing');

            safetyTimeout = setTimeout(() => {
                if (scanAttemptIdRef.current !== attemptId) return;
                scanAttemptIdRef.current++;
                setScanStatus(prev => prev === 'processing' ? 'error' : prev);
            }, 12000);

            let existing = clients.find(c => c.id.toUpperCase() === normalizedCode);
            if (!existing) {
                existing = await onFetchClient(normalizedCode) || undefined;
            }
            if (scanAttemptIdRef.current !== attemptId) return;

            if (safetyTimeout) clearTimeout(safetyTimeout);

            if (existing) {
                if (existing.supervisorId !== supervisor.id) {
                    const ownerSup = allSupervisors.find(s => s.id === existing?.supervisorId);
                    const firstName = ownerSup?.name ? ownerSup.name.split('-')[0].trim().split(' ')[0] : 'otro supervisor';
                    setInvalidReason('foreign_owner');
                    setInvalidOwnerName(firstName);
                    setConfirmCardQrMatches(false);
                    setScanStatus('invalid');
                    return;
                }
                handleRecordVisit(existing);
            } else {
                let isAuthorized = validQRs.has(normalizedCode);

                if (!isAuthorized) {
                    try {
                        const q = query(collection(db, 'qr_batches'), where('codes', 'array-contains', normalizedCode), limit(1));
                        const snap = await getDocs(q);
                        isAuthorized = !snap.empty;
                    } catch (err) {
                        console.error("Direct Firestore QR check failed:", err);
                    }
                    if (scanAttemptIdRef.current !== attemptId) return;
                }

                if (!isAuthorized) {
                    setInvalidReason('unauthorized');
                    setInvalidOwnerName(null);
                    setConfirmCardQrMatches(false);
                    setScanStatus('invalid');
                    return;
                }
                setScanStatus('found_new');
            }
        } catch (error) {
            if (safetyTimeout) clearTimeout(safetyTimeout);
            if (scanAttemptIdRef.current !== attemptId) return;
            scanModeRef.current = 'visit';
            setScanMode('visit');
            console.error("Scan Error:", error);
            setScanStatus('error');
        }
    };

    const handleRecordVisit = async (client: Client) => {
        setScanStatus('recording_visit');
        try {
            const loc = await getCurrentLocation();
            await onRecordVisit(client.id, loc.lat, loc.lng);
            setScanStatus('visit_success');
        } catch { setScanStatus('error'); }
    };

    const handleRegister = async () => {
        if (isSubmittingRef.current) return;
        if (!currentWeek) {
            alert("No hay una semana activa abierta para tu financiera. No es posible guardar el registro en este momento.");
            return;
        }
        if (!clientName || clientName.trim() === '') {
            alert("Por favor ingrese el nombre del cliente."); return;
        }

        // Final check for aval limits using normalized names (collapses double spaces)
        const getAvalLimitInfo = (name: string, targetClientName?: string) => {
            if (!name) return { ok: true, limit: 2, count: 0 };
            const norm = normalizePersonName(name);
            const normTargetClient = targetClientName ? normalizePersonName(targetClientName) : '';

            // Check if this person is currently an ACTIVE client
            const isAlreadyClient = clients.some(cl => 
                !cl.isArchived && 
                normalizePersonName(cl.name) === norm &&
                getClientLoanCycle(cl, allWeeks).isActive
            );
            const limit = isAlreadyClient ? maxClientAsAval : maxAvalRegistrations;

            let count = 0;
            clients.forEach(cl => {
                if (cl.isArchived) return;
                const cycle = getClientLoanCycle(cl, allWeeks);
                if (!cycle.isActive) return;

                const normClName = normalizePersonName(cl.name);
                if (isRenewalMode && normTargetClient && normClName === normTargetClient) {
                    return;
                }

                const isAval = normalizePersonName(cl.avalName) === norm ||
                    cl.avales?.some(a => normalizePersonName(a.name) === norm);
                if (isAval) count++;
            });
            return { ok: count < limit, limit, count };
        };

        const normalizedClientTyped = normalizePersonName(clientName);

        // Strict anti-duplicate check: If client exists and user didn't choose Renewal
        if (!isRenewalMode && normalizedClientTyped) {
            const existingClientMatch = clients.find(cl => 
                !cl.isArchived && 
                cl.id !== scannedCode && 
                removeAccents((cl.name || '').trim().replace(/\s+/g, ' ').toUpperCase()) === normalizedClientTyped
            );

            if (existingClientMatch && confirmedHomonymName !== normalizedClientTyped) {
                setCoincidenceClient(existingClientMatch);
                return;
            }
        }

        const checkClientLimit = (name: string) => {
            if (!name) return true;
            const norm = removeAccents(name.trim().replace(/\s+/g, ' ').toUpperCase());
            if (isRenewalMode) return true;

            let clientOccurrenceCount = 0;
            clients.forEach(cl => {
                if (cl.isArchived) return;
                // Only count ACTIVE loans (within 13 weeks)
                const cycle = getClientLoanCycle(cl, allWeeks);
                if (!cycle.isActive) return;

                if (removeAccents((cl.name || '').trim().replace(/\s+/g, ' ').toUpperCase()) === norm) {
                    clientOccurrenceCount++;
                }
            });
            return clientOccurrenceCount < maxClientActiveLoans;
        };

        if (!checkClientLimit(clientName) && confirmedHomonymName !== normalizedClientTyped) {
            const existingClientMatch = clients.find(cl => 
                !cl.isArchived && 
                cl.id !== scannedCode && 
                removeAccents((cl.name || '').trim().replace(/\s+/g, ' ').toUpperCase()) === normalizedClientTyped
            );
            if (existingClientMatch) {
                setCoincidenceClient(existingClientMatch);
                return;
            }
            setRegistrationError({
                title: "Límite de Clientes",
                message: `El cliente ${clientName} ya cuenta con un registro activo. Por reglamento, una persona solo puede estar como CLIENTE ${maxClientActiveLoans} vez/veces.`
            });
            return;
        }

        const aval1Limit = getAvalLimitInfo(avalName, clientName);
        if (!aval1Limit.ok) {
            setRegistrationError({
                title: "Límite Excedido",
                message: `El aval ${avalName} ya cuenta con ${aval1Limit.count} registros previos. Por reglamento de esta financiera, no se permiten más de ${aval1Limit.limit} vinculaciones.`
            });
            return;
        }
        if (requiredAvales >= 2) {
            const aval2Limit = getAvalLimitInfo(aval2Name, clientName);
            if (!aval2Limit.ok) {
                setRegistrationError({
                    title: "Límite Excedido",
                    message: `El aval 2 (${aval2Name}) ya cuenta con ${aval2Limit.count} registros previos. Por reglamento de esta financiera, no se permiten más de ${aval2Limit.limit} vinculaciones.`
                });
                return;
            }
        }
        if (requiredAvales >= 3) {
            const aval3Limit = getAvalLimitInfo(aval3Name, clientName);
            if (!aval3Limit.ok) {
                setRegistrationError({
                    title: "Límite Excedido",
                    message: `El aval 3 (${aval3Name}) ya cuenta con ${aval3Limit.count} registros previos. Por reglamento de esta financiera, no se permiten más de ${aval3Limit.limit} vinculaciones.`
                });
                return;
            }
        }

        setIsUploading(true);
        try {
            const loc = await getCurrentLocation();

            // Upload Facade if provided
            let facadeUrl = isRenewalMode && facadePreview && !facadeFile ? facadePreview : '';
            if (facadeFile) {
                const compressed = await compressImage(facadeFile);
                const facadeRef = ref(storage, `facades/${scannedCode}_${Date.now()}.jpg`);
                const facadeSnapshot = await uploadBytes(facadeRef, compressed);
                facadeUrl = await getDownloadURL(facadeSnapshot.ref);
            }

            // Upload Client Photo if provided
            let clientPhotoUrl = isRenewalMode && clientPhotoPreview && !clientPhotoFile ? clientPhotoPreview : '';
            if (clientPhotoFile) {
                const compressed = await compressImage(clientPhotoFile);
                const clientRef = ref(storage, `clients/${scannedCode}_${Date.now()}.jpg`);
                const clientSnapshot = await uploadBytes(clientRef, compressed);
                clientPhotoUrl = await getDownloadURL(clientSnapshot.ref);
            }

            // Upload Aval 1 Facade if provided
            let avalFacadeUrl = !avalFacadeFile && avalFacadePreview ? avalFacadePreview : '';
            if (avalFacadeFile) {
                const compressed = await compressImage(avalFacadeFile);
                const avalFacadeRef = ref(storage, `aval_facades/${scannedCode}_${Date.now()}.jpg`);
                const avalFacadeSnapshot = await uploadBytes(avalFacadeRef, compressed);
                avalFacadeUrl = await getDownloadURL(avalFacadeSnapshot.ref);
            }

            // Upload Aval 1 Photo if provided
            let avalPhotoUrl = !avalPhotoFile && avalPhotoPreview ? avalPhotoPreview : '';
            if (avalPhotoFile) {
                const compressed = await compressImage(avalPhotoFile);
                const avalPhotoRef = ref(storage, `aval_photos/${scannedCode}_${Date.now()}.jpg`);
                const avalPhotoSnapshot = await uploadBytes(avalPhotoRef, compressed);
                avalPhotoUrl = await getDownloadURL(avalPhotoSnapshot.ref);
            }

            const resolvedAval1 = resolveAvalPhotos(avalName, avalFacadeUrl || avalFacadePreview || '', avalPhotoUrl || avalPhotoPreview || '');
            const finalAval1FacadeUrl = avalFacadeUrl || (aval1IsClient ? (aval1SelectedClient?.facadeUrl || '') : '') || resolvedAval1.facadeUrl || '';
            const finalAval1PhotoUrl = avalPhotoUrl || (aval1IsClient ? (aval1SelectedClient?.clientPhotoUrl || '') : '') || resolvedAval1.photoUrl || '';

            // Upload Aval 2 Photos if provided
            let aval2FacadeUrl = !aval2FacadeFile && aval2FacadePreview ? aval2FacadePreview : '';
            if (aval2FacadeFile) {
                const compressed = await compressImage(aval2FacadeFile);
                const aval2FacadeRef = ref(storage, `aval_facades/${scannedCode}_aval2_${Date.now()}.jpg`);
                const snapshot = await uploadBytes(aval2FacadeRef, compressed);
                aval2FacadeUrl = await getDownloadURL(snapshot.ref);
            }
            let aval2PhotoUrl = !aval2PhotoFile && aval2PhotoPreview ? aval2PhotoPreview : '';
            if (aval2PhotoFile) {
                const compressed = await compressImage(aval2PhotoFile);
                const aval2PhotoRef = ref(storage, `aval_photos/${scannedCode}_aval2_${Date.now()}.jpg`);
                const snapshot = await uploadBytes(aval2PhotoRef, compressed);
                aval2PhotoUrl = await getDownloadURL(snapshot.ref);
            }
            const resolvedAval2 = resolveAvalPhotos(aval2Name, aval2FacadeUrl || aval2FacadePreview || '', aval2PhotoUrl || aval2PhotoPreview || '');
            const finalAval2FacadeUrl = aval2FacadeUrl || (aval2IsClient ? (aval2SelectedClient?.facadeUrl || '') : '') || resolvedAval2.facadeUrl || '';
            const finalAval2PhotoUrl = aval2PhotoUrl || (aval2IsClient ? (aval2SelectedClient?.clientPhotoUrl || '') : '') || resolvedAval2.photoUrl || '';

            // Upload Aval 3 Photos if provided
            let aval3FacadeUrl = !aval3FacadeFile && aval3FacadePreview ? aval3FacadePreview : '';
            if (aval3FacadeFile) {
                const compressed = await compressImage(aval3FacadeFile);
                const aval3FacadeRef = ref(storage, `aval_facades/${scannedCode}_aval3_${Date.now()}.jpg`);
                const snapshot = await uploadBytes(aval3FacadeRef, compressed);
                aval3FacadeUrl = await getDownloadURL(snapshot.ref);
            }
            let aval3PhotoUrl = !aval3PhotoFile && aval3PhotoPreview ? aval3PhotoPreview : '';
            if (aval3PhotoFile) {
                const compressed = await compressImage(aval3PhotoFile);
                const aval3PhotoRef = ref(storage, `aval_photos/${scannedCode}_aval3_${Date.now()}.jpg`);
                const snapshot = await uploadBytes(aval3PhotoRef, compressed);
                aval3PhotoUrl = await getDownloadURL(snapshot.ref);
            }
            const resolvedAval3 = resolveAvalPhotos(aval3Name, aval3FacadeUrl || aval3FacadePreview || '', aval3PhotoUrl || aval3PhotoPreview || '');
            const finalAval3FacadeUrl = aval3FacadeUrl || resolvedAval3.facadeUrl || '';
            const finalAval3PhotoUrl = aval3PhotoUrl || resolvedAval3.photoUrl || '';

            const normalizeGuaranteeList = (list: any[], pending?: string): string[] => {
                const raw: string[] = [];
                if (Array.isArray(list)) {
                    list.forEach(item => {
                        if (!item) return;
                        const desc = typeof item === 'string' ? item : (item?.description || '');
                        if (desc && typeof desc === 'string' && desc.trim()) {
                            raw.push(desc.trim());
                        }
                    });
                }
                if (pending && typeof pending === 'string' && pending.trim()) {
                    raw.push(pending.trim());
                }
                const result: string[] = [];
                raw.forEach(item => {
                    const parts = item.split(/[,;\n]+/).map(s => s.trim().toUpperCase()).filter(s => s.length >= 2);
                    if (parts.length > 1) {
                        parts.forEach(p => {
                            if (p && !result.includes(p)) result.push(p);
                        });
                    } else {
                        const clean = item.trim().toUpperCase();
                        if (clean && !result.includes(clean)) result.push(clean);
                    }
                });
                return result;
            };

            const finalAval1Guarantees = normalizeGuaranteeList(aval1Guarantees, newAval1Guarantee);
            const finalAval2Guarantees = normalizeGuaranteeList(aval2Guarantees, newAval2Guarantee);
            const finalAval3Guarantees = normalizeGuaranteeList(aval3Guarantees, newAval3Guarantee);
            const finalClientGuarantees = normalizeGuaranteeList(guarantees, newGuarantee);

            const cleanGuarantor = (g: any): Guarantor => {
                const clean: any = {
                    name: (g.name || '').toUpperCase().trim(),
                    address: (g.address || '').toUpperCase().trim(),
                    cellphone: (g.cellphone || '').trim(),
                    facadeUrl: g.facadeUrl || '',
                    photoUrl: g.photoUrl || '',
                    guarantees: (g.guarantees || []).map((gt: any) => ({
                        description: typeof gt === 'string' ? gt.toUpperCase().trim() : (gt?.description || '').toUpperCase().trim()
                    })).filter((gt: any) => gt.description.length > 0)
                };
                if (g.latitude !== undefined && g.latitude !== null) clean.latitude = g.latitude;
                if (g.longitude !== undefined && g.longitude !== null) clean.longitude = g.longitude;
                if (g.visitTimestamp !== undefined && g.visitTimestamp !== null) clean.visitTimestamp = g.visitTimestamp;
                return clean;
            };

            const currentAvales: Guarantor[] = [
                cleanGuarantor({
                    name: avalName,
                    address: avalAddress,
                    cellphone: avalCellphone,
                    facadeUrl: finalAval1FacadeUrl,
                    photoUrl: finalAval1PhotoUrl,
                    guarantees: finalAval1Guarantees.map(g => ({ description: g.toUpperCase() }))
                })
            ];
            if (requiredAvales >= 2) {
                currentAvales.push(cleanGuarantor({
                    name: aval2Name,
                    address: aval2Address,
                    cellphone: aval2Cellphone,
                    facadeUrl: finalAval2FacadeUrl,
                    photoUrl: finalAval2PhotoUrl,
                    guarantees: finalAval2Guarantees.map(g => ({ description: g.toUpperCase() }))
                }));
            }
            if (requiredAvales >= 3) {
                currentAvales.push(cleanGuarantor({
                    name: aval3Name,
                    address: aval3Address,
                    cellphone: aval3Cellphone,
                    facadeUrl: finalAval3FacadeUrl,
                    photoUrl: finalAval3PhotoUrl,
                    guarantees: finalAval3Guarantees.map(g => ({ description: g.toUpperCase() }))
                }));
            }

            const clientDataToRegister: Partial<Client> = {
                name: clientName.trim().toUpperCase(),
                address: clientAddress.trim().toUpperCase(),
                creditAmount: Number(creditAmount) || 0,
                cellphone: cellphone.trim(),
                facadeUrl: facadeUrl || '',
                clientPhotoUrl: clientPhotoUrl || '',
                guarantees: finalClientGuarantees.map(g => ({ description: g.trim().toUpperCase() })),
                avalName: avalName.trim().toUpperCase(),
                avalAddress: avalAddress.trim().toUpperCase(),
                avalCellphone: avalCellphone.trim(),
                avalFacadeUrl: finalAval1FacadeUrl || '',
                avalPhotoUrl: finalAval1PhotoUrl || '',
                avales: currentAvales,
                latitude: loc.lat,
                longitude: loc.lng,
                ...(loc.gpsPending ? { gpsPending: true } : {}),
                comments: clientComments.trim().toUpperCase()
            };

            const registeredClientObj: Client = {
                id: scannedCode,
                ...clientDataToRegister,
                supervisorId: supervisor.id,
                financieraId: supervisor.financieraId || ''
            } as Client;

            const completion = checkClientCompleteness(registeredClientObj, supervisorFinanciera, settings);
            const isComplete = completion.isComplete;

            await onRegisterClient(scannedCode, clientDataToRegister, isRenewalMode, false, renewalSourceClientId || undefined);

            const gpsNote = loc.gpsPending ? "\n(Nota: No hubo señal GPS; quedó marcado como GPS pendiente.)" : "";
            if (!isComplete) {
                alert(`Registro guardado como PENDIENTE. Faltan datos obligatorios según la financiera: ${completion.missing.join(', ')}${gpsNote}`);
            } else {
                alert(`Registro completado exitosamente${gpsNote}`);
            }

            exitToList();
        } catch (e) {
            alert("Error de registro: " + (e instanceof Error ? e.message : String(e)));
        } finally {
            isSubmittingRef.current = false;
            setIsUploading(false);
        }
    };

    const handleAvalVisit = async () => {
        if (!targetAvalClient || isSubmittingRef.current) return;

        const finalAvalGuarantees = normalizeGuarantees([
            ...avalGuarantees,
            ...(newAvalGuarantee.trim() ? [newAvalGuarantee.trim()] : [])
        ]);

        const fin = supervisorFinanciera;
        const minG = fin?.minGuaranteesForAval || 0;
        if (fin?.requireGuaranteesForAval && finalAvalGuarantees.length < minG) {
            alert(`Se requieren al menos ${minG} garantías para el aval.`);
            return;
        }

        isSubmittingRef.current = true;
        setIsUploading(true);
        try {
            const loc = await getCurrentLocation(true);

            let facadeUrl = '';
            if (facadeFile) {
                const compressedFacade = await compressImage(facadeFile);
                const facadeRef = ref(storage, `aval_facades/${targetAvalClient.id}_aval${selectedAvalIndex}_${Date.now()}.jpg`);
                const snapshotFacade = await uploadBytes(facadeRef, compressedFacade);
                facadeUrl = await getDownloadURL(snapshotFacade.ref);
            }

            let guarantorPhotoUrl = '';
            if (avalPhotoFile) {
                const compressedPhoto = await compressImage(avalPhotoFile);
                const photoRef = ref(storage, `aval_photos/${targetAvalClient.id}_aval${selectedAvalIndex}_${Date.now()}.jpg`);
                const snapshotPhoto = await uploadBytes(photoRef, compressedPhoto);
                guarantorPhotoUrl = await getDownloadURL(snapshotPhoto.ref);
            }

            const existingAval = targetAvalClient.avales?.[selectedAvalIndex];
            // Never fall back to Aval 1's root facadeUrl/photoUrl when evaluating Aval 2 or Aval 3!
            const effectiveFacadeUrl = facadeUrl || avalFacadePreview || existingAval?.facadeUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalFacadeUrl : '') || '';
            const effectivePhotoUrl = guarantorPhotoUrl || avalPhotoPreview || existingAval?.photoUrl || (selectedAvalIndex === 0 ? targetAvalClient.avalPhotoUrl : '') || '';

            const isAvalComplete =
                (!requireGuarantorFacade || !!effectiveFacadeUrl) &&
                (!requireGuarantorPhoto || !!effectivePhotoUrl);

            await onUpdateAvalVisit(
                targetAvalClient.id,
                facadeUrl || (effectiveFacadeUrl && !existingAval?.facadeUrl ? effectiveFacadeUrl : ''),
                loc.lat,
                loc.lng,
                selectedAvalIndex,
                finalAvalGuarantees,
                guarantorPhotoUrl || (effectivePhotoUrl && !existingAval?.photoUrl ? effectivePhotoUrl : ''),
                isAvalComplete
            );

            const gpsNote = loc.gpsPending ? "\n(Nota: No hubo señal GPS; se guardó sin ubicación.)" : "";
            if (!isAvalComplete) {
                alert(`Visita de aval guardada parcialmente (PENDIENTE). Faltan fotos obligatorias.${gpsNote}`);
            } else {
                alert(`Visita de aval registrada correctamente${gpsNote}`);
            }

            exitToList();
        } catch (e) {
            console.error(e);
            alert("Error al registrar visita de aval: " + (e instanceof Error ? e.message : String(e)));
        } finally {
            isSubmittingRef.current = false;
            setIsUploading(false);
        }
    };

    const handleUpdateClientData = async () => {
        if (!editingClient || isSubmittingRef.current) return;
        if (!clientName.trim()) {
            alert("El nombre del cliente no puede estar vacío.");
            return;
        }
        const parsedCredit = Number(creditAmount);
        if (!Number.isFinite(parsedCredit) || parsedCredit <= 0) {
            alert("El monto del crédito debe ser mayor a 0.");
            return;
        }
        isSubmittingRef.current = true;
        setIsUploading(true);
        try {
            // Optional upload for new photos if they exist
            let facadeUrl = editingClient.facadeUrl || '';
            let clientPhotoUrl = editingClient.clientPhotoUrl || '';
            let avalFacadeUrl = editingClient.avalFacadeUrl || (editingClient.avales?.[0]?.facadeUrl || '');
            let avalPhotoUrl = editingClient.avalPhotoUrl || (editingClient.avales?.[0]?.photoUrl || '');
            let aval2FacadeUrl = editingClient.avales?.[1]?.facadeUrl || '';
            let aval2PhotoUrl = editingClient.avales?.[1]?.photoUrl || '';
            let aval3FacadeUrl = editingClient.avales?.[2]?.facadeUrl || '';
            let aval3PhotoUrl = editingClient.avales?.[2]?.photoUrl || '';

            if (supervisor.canEditPhotos) {
                if (facadeFile) {
                    const compressed = await compressImage(facadeFile);
                    const ref_ = ref(storage, `facades/${editingClient.id}_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    facadeUrl = await getDownloadURL(snap.ref);
                }
                if (clientPhotoFile) {
                    const compressed = await compressImage(clientPhotoFile);
                    const ref_ = ref(storage, `clients/${editingClient.id}_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    clientPhotoUrl = await getDownloadURL(snap.ref);
                }
                if (avalFacadeFile) {
                    const compressed = await compressImage(avalFacadeFile);
                    const ref_ = ref(storage, `aval_facades/${editingClient.id}_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    avalFacadeUrl = await getDownloadURL(snap.ref);
                }
                if (avalPhotoFile) {
                    const compressed = await compressImage(avalPhotoFile);
                    const ref_ = ref(storage, `aval_photos/${editingClient.id}_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    avalPhotoUrl = await getDownloadURL(snap.ref);
                }
                if (aval2FacadeFile) {
                    const compressed = await compressImage(aval2FacadeFile);
                    const ref_ = ref(storage, `aval_facades/${editingClient.id}_aval2_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    aval2FacadeUrl = await getDownloadURL(snap.ref);
                }
                if (aval2PhotoFile) {
                    const compressed = await compressImage(aval2PhotoFile);
                    const ref_ = ref(storage, `aval_photos/${editingClient.id}_aval2_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    aval2PhotoUrl = await getDownloadURL(snap.ref);
                }
                if (aval3FacadeFile) {
                    const compressed = await compressImage(aval3FacadeFile);
                    const ref_ = ref(storage, `aval_facades/${editingClient.id}_aval3_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    aval3FacadeUrl = await getDownloadURL(snap.ref);
                }
                if (aval3PhotoFile) {
                    const compressed = await compressImage(aval3PhotoFile);
                    const ref_ = ref(storage, `aval_photos/${editingClient.id}_aval3_${Date.now()}.jpg`);
                    const snap = await uploadBytes(ref_, compressed);
                    aval3PhotoUrl = await getDownloadURL(snap.ref);
                }
            }

            const normalizeGuaranteeList = (list: any[], pending?: string): string[] => {
                const raw: string[] = [];
                if (Array.isArray(list)) {
                    list.forEach(item => {
                        if (!item) return;
                        const desc = typeof item === 'string' ? item : (item?.description || '');
                        if (desc && typeof desc === 'string' && desc.trim()) {
                            raw.push(desc.trim());
                        }
                    });
                }
                if (pending && typeof pending === 'string' && pending.trim()) {
                    raw.push(pending.trim());
                }
                const result: string[] = [];
                raw.forEach(item => {
                    const parts = item.split(/[,;\n]+/).map(s => s.trim().toUpperCase()).filter(s => s.length >= 2);
                    if (parts.length > 1) {
                        parts.forEach(p => {
                            if (p && !result.includes(p)) result.push(p);
                        });
                    } else {
                        const clean = item.trim().toUpperCase();
                        if (clean && !result.includes(clean)) result.push(clean);
                    }
                });
                return result;
            };

            const finalAval1Guarantees = normalizeGuaranteeList(aval1Guarantees, newAval1Guarantee);
            const finalAval2Guarantees = normalizeGuaranteeList(aval2Guarantees, newAval2Guarantee);
            const finalAval3Guarantees = normalizeGuaranteeList(aval3Guarantees, newAval3Guarantee);
            const finalClientGuarantees = normalizeGuaranteeList(guarantees, newGuarantee);

            const cleanGuarantor = (g: any): Guarantor => {
                const clean: any = {
                    name: (g.name || '').toUpperCase().trim(),
                    address: (g.address || '').toUpperCase().trim(),
                    cellphone: (g.cellphone || '').trim(),
                    facadeUrl: g.facadeUrl || '',
                    photoUrl: g.photoUrl || '',
                    guarantees: (g.guarantees || []).map((gt: any) => ({
                        description: typeof gt === 'string' ? gt.toUpperCase().trim() : (gt?.description || '').toUpperCase().trim()
                    })).filter((gt: any) => gt.description.length > 0)
                };
                if (g.latitude !== undefined && g.latitude !== null) clean.latitude = g.latitude;
                if (g.longitude !== undefined && g.longitude !== null) clean.longitude = g.longitude;
                if (g.visitTimestamp !== undefined && g.visitTimestamp !== null) clean.visitTimestamp = g.visitTimestamp;
                return clean;
            };

            const existingA1Facade = avalFacadeUrl || editingClient.avales?.[0]?.facadeUrl || editingClient.avalFacadeUrl || '';
            const existingA1Photo = avalPhotoUrl || editingClient.avales?.[0]?.photoUrl || editingClient.avalPhotoUrl || '';
            const existingA2Facade = aval2FacadeUrl || editingClient.avales?.[1]?.facadeUrl || '';
            const existingA2Photo = aval2PhotoUrl || editingClient.avales?.[1]?.photoUrl || '';

            const currentAvales: Guarantor[] = [
                cleanGuarantor({
                    name: avalName,
                    address: avalAddress,
                    cellphone: avalCellphone,
                    // Never wipe existing photos when aval1IsClient is toggled without a selected client
                    facadeUrl: (aval1IsClient && aval1SelectedClient?.facadeUrl) ? aval1SelectedClient.facadeUrl : existingA1Facade,
                    photoUrl: (aval1IsClient && aval1SelectedClient?.clientPhotoUrl) ? aval1SelectedClient.clientPhotoUrl : existingA1Photo,
                    latitude: editingClient.avales?.[0]?.latitude || editingClient.avalLatitude,
                    longitude: editingClient.avales?.[0]?.longitude || editingClient.avalLongitude,
                    visitTimestamp: editingClient.avales?.[0]?.visitTimestamp || editingClient.avalVisitTimestamp,
                    guarantees: finalAval1Guarantees.map(g => ({ description: g.toUpperCase() }))
                })
            ];

            if (requiredAvales >= 2 || (editingClient.avales && editingClient.avales.length > 1)) {
                const keepExisting2 = editingClient.avales?.[1];
                if (requiredAvales >= 2 || aval2Name.trim() || keepExisting2?.name) {
                    currentAvales.push(cleanGuarantor({
                        name: aval2Name || keepExisting2?.name || '',
                        address: aval2Address || keepExisting2?.address || '',
                        cellphone: aval2Cellphone || keepExisting2?.cellphone || '',
                        facadeUrl: (aval2IsClient && aval2SelectedClient?.facadeUrl) ? aval2SelectedClient.facadeUrl : existingA2Facade,
                        photoUrl: (aval2IsClient && aval2SelectedClient?.clientPhotoUrl) ? aval2SelectedClient.clientPhotoUrl : existingA2Photo,
                        latitude: keepExisting2?.latitude,
                        longitude: keepExisting2?.longitude,
                        visitTimestamp: keepExisting2?.visitTimestamp,
                        guarantees: finalAval2Guarantees.map(g => ({ description: g.toUpperCase() }))
                    }));
                }
            }
            if (requiredAvales >= 3 || (editingClient.avales && editingClient.avales.length > 2)) {
                const keepExisting3 = editingClient.avales?.[2];
                if (requiredAvales >= 3 || aval3Name.trim() || keepExisting3?.name) {
                    currentAvales.push(cleanGuarantor({
                        name: aval3Name || keepExisting3?.name || '',
                        address: aval3Address || keepExisting3?.address || '',
                        cellphone: aval3Cellphone || keepExisting3?.cellphone || '',
                        facadeUrl: aval3FacadeUrl || keepExisting3?.facadeUrl || '',
                        photoUrl: aval3PhotoUrl || keepExisting3?.photoUrl || '',
                        latitude: keepExisting3?.latitude,
                        longitude: keepExisting3?.longitude,
                        visitTimestamp: keepExisting3?.visitTimestamp,
                        guarantees: finalAval3Guarantees.map(g => ({ description: g.toUpperCase() }))
                    }));
                }
            }
            // Preserve any extra avales beyond index 2 so they are never silently dropped
            if (editingClient.avales && editingClient.avales.length > 3) {
                for (let extraIdx = 3; extraIdx < editingClient.avales.length; extraIdx++) {
                    currentAvales.push(cleanGuarantor(editingClient.avales[extraIdx]));
                }
            }

            const updates: Partial<Client> = {
                name: clientName.trim().toUpperCase(),
                address: clientAddress.trim().toUpperCase(),
                creditAmount: Number(creditAmount) || 0,
                cellphone: cellphone.trim(),
                avalName: avalName.trim().toUpperCase(),
                avalAddress: avalAddress.trim().toUpperCase(),
                avalCellphone: avalCellphone.trim(),
                avales: currentAvales,
                guarantees: finalClientGuarantees.map(g => ({ description: g.trim().toUpperCase() })),
                comments: clientComments.trim().toUpperCase(),
                facadeUrl: facadeUrl || '',
                clientPhotoUrl: clientPhotoUrl || '',
                avalFacadeUrl: currentAvales[0]?.facadeUrl || avalFacadeUrl || '',
                avalPhotoUrl: currentAvales[0]?.photoUrl || avalPhotoUrl || ''
            };

            await onUpdateClient(editingClient.id, updates);

            // Update selectedClientHistory if currently open
            if (selectedClientHistory && selectedClientHistory.id === editingClient.id) {
                setSelectedClientHistory({
                    ...selectedClientHistory,
                    ...updates
                });
            }

            // Check completion status and notify supervisor
            const updatedClientForCheck: Client = {
                ...editingClient,
                ...updates
            } as Client;
            const completion = checkClientCompleteness(updatedClientForCheck, supervisorFinanciera, settings);
            if (completion.isComplete) {
                alert("¡Cliente actualizado con éxito! Su expediente ahora está 100% COMPLETO.");
            } else {
                alert(`Cliente actualizado correctamente. Pendiente por completar: ${completion.missing.join(', ')}`);
            }

            setEditingClient(null);
            resetForm();
        } catch (e) {
            console.error("Error al actualizar cliente:", e);
            alert("Error al actualizar: " + (e instanceof Error ? e.message : String(e)));
        } finally {
            isSubmittingRef.current = false;
            setIsUploading(false);
        }
    };

    const confirmDeleteClient = async (client: Client) => {
        setDeletingClient(client);
    };

    const handleArchiveClient = async () => {
        if (!deletingClient) return;
        try {
            await onUpdateClient(deletingClient.id, { isArchived: true });
            setDeletingClient(null);
        } catch (e) { alert("Error al archivar"); }
    };

    const handleUnarchiveClient = async (client: Client) => {
        const weekLabel = currentWeek?.name || 'semana actual';
        const message = currentWeek
            ? `¿Desarchivar a "${client.name}"?\n\nSe reactivará en el ciclo actual (${weekLabel}).`
            : `¿Desarchivar a "${client.name}"?\n\n(No hay ciclo activo abierto en este momento; volverá a tu lista.)`;
        if (!confirm(message)) return;
        try {
            const payload: Partial<Client> = {
                isArchived: false,
                ...(currentWeek ? { weekId: currentWeek.id, reactivatedAt: Date.now(), reactivatedWeekId: currentWeek.id } : {})
            };
            await onUpdateClient(client.id, payload);
            if (selectedClientHistory?.id === client.id) {
                setSelectedClientHistory({ ...selectedClientHistory, ...payload });
            }
        } catch (e) {
            alert("Error al desarchivar cliente: " + (e instanceof Error ? e.message : String(e)));
        }
    };

    const openEditModal = (client: Client) => {
        // Clear any leftover file selections, renewal state, or client-as-aval flags from prior flows
        setIsRenewalMode(false);
        setRenewalSourceClientId(null);
        setClientSearchQuery('');
        setAval1IsClient(false);
        setAval2IsClient(false);
        setAval1Search('');
        setAval2Search('');
        setAval1SelectedClient(null);
        setAval2SelectedClient(null);
        setFacadeFile(null);
        setClientPhotoFile(null);
        setAvalFacadeFile(null);
        setAvalPhotoFile(null);
        setAval2FacadeFile(null);
        setAval2PhotoFile(null);
        setAval3FacadeFile(null);
        setAval3PhotoFile(null);

        setEditingClient(client);
        setClientName(client.name || '');
        setClientAddress(client.address || '');
        setCreditAmount(client.creditAmount?.toString() || '');
        setCellphone(client.cellphone || '');
        setAvalName(client.avales?.[0]?.name || client.avalName || '');
        setAvalAddress(client.avales?.[0]?.address || client.avalAddress || '');
        setAvalCellphone(client.avales?.[0]?.cellphone || client.avalCellphone || '');

        // Populate multiple avales and their guarantees safely
        if (client.avales && client.avales.length > 0) {
            setAvalName(client.avales[0].name || client.avalName || '');
            setAvalAddress(client.avales[0].address || client.avalAddress || '');
            setAvalCellphone(client.avales[0].cellphone || client.avalCellphone || '');
            const rawA1G = client.avales[0].guarantees || [];
            setAval1Guarantees(rawA1G.map((g: any) => typeof g === 'string' ? g : (g?.description || '')).filter(Boolean));
            if (client.avales.length > 1) {
                setAval2Name(client.avales[1].name || '');
                setAval2Address(client.avales[1].address || '');
                setAval2Cellphone(client.avales[1].cellphone || '');
                const rawA2G = client.avales[1].guarantees || [];
                setAval2Guarantees(rawA2G.map((g: any) => typeof g === 'string' ? g : (g?.description || '')).filter(Boolean));
                if (client.avales.length > 2) {
                    setAval3Name(client.avales[2].name || '');
                    setAval3Address(client.avales[2].address || '');
                    setAval3Cellphone(client.avales[2].cellphone || '');
                    const rawA3G = client.avales[2].guarantees || [];
                    setAval3Guarantees(rawA3G.map((g: any) => typeof g === 'string' ? g : (g?.description || '')).filter(Boolean));
                } else {
                    setAval3Name(''); setAval3Address(''); setAval3Cellphone(''); setAval3Guarantees([]);
                }
            } else {
                setAval2Name(''); setAval2Address(''); setAval2Cellphone(''); setAval2Guarantees([]);
                setAval3Name(''); setAval3Address(''); setAval3Cellphone(''); setAval3Guarantees([]);
            }
        } else {
            setAval1Guarantees([]);
            setAval2Name(''); setAval2Address(''); setAval2Cellphone(''); setAval2Guarantees([]);
            setAval3Name(''); setAval3Address(''); setAval3Cellphone(''); setAval3Guarantees([]);
        }

        // Safe mapping of client guarantees (handles both strings and objects)
        const rawClientG = client.guarantees || [];
        setGuarantees(rawClientG.map((g: any) => typeof g === 'string' ? g : (g?.description || '')).filter(Boolean));
        setNewGuarantee('');
        setNewAval1Guarantee('');
        setNewAval2Guarantee('');
        setNewAval3Guarantee('');
        setClientComments(client.comments || ''); // Set comments

        // Set previews if they exist
        setFacadePreview(client.facadeUrl || null);
        setClientPhotoPreview(client.clientPhotoUrl || null);
        setAvalFacadePreview(client.avalFacadeUrl || (client.avales?.[0]?.facadeUrl || null));
        setAvalPhotoPreview(client.avalPhotoUrl || (client.avales?.[0]?.photoUrl || null));
        setAval2FacadePreview(client.avales?.[1]?.facadeUrl || null);
        setAval2PhotoPreview(client.avales?.[1]?.photoUrl || null);
        setAval3FacadePreview(client.avales?.[2]?.facadeUrl || null);
        setAval3PhotoPreview(client.avales?.[2]?.photoUrl || null);
    };

    const resetForm = () => {
        setClientName(''); setClientAddress(''); setCreditAmount(''); setCellphone('');
        setClientComments(''); // NEW: Reset comments
        setIsRenewalMode(false); setRenewalSourceClientId(null); setClientSearchQuery(''); // NEW: Reset renewal state
        setConfirmedHomonymName(null);
        setAvalName(''); setAvalAddress(''); setAvalCellphone('');
        setAval2Name(''); setAval2Address(''); setAval2Cellphone('');
        setAval3Name(''); setAval3Address(''); setAval3Cellphone('');
        setFacadeFile(null); setFacadePreview(null);
        setClientPhotoFile(null); setClientPhotoPreview(null);
        setAvalFacadeFile(null); setAvalFacadePreview(null);
        setAvalPhotoFile(null); setAvalPhotoPreview(null);
        setAval2FacadeFile(null); setAval2FacadePreview(null);
        setAval2PhotoFile(null); setAval2PhotoPreview(null);
        setAval3FacadeFile(null); setAval3FacadePreview(null);
        setAval3PhotoFile(null); setAval3PhotoPreview(null);
        setGuarantees([]); setAvalGuarantees([]); setScannedCode('');
        setAval1Guarantees([]); setAval2Guarantees([]); setAval3Guarantees([]);
        setNewAval1Guarantee(''); setNewAval2Guarantee(''); setNewAval3Guarantee('');
        setTargetAvalClient(null); setScanStatus('idle');
        setEditingClient(null); setCoincidenceClient(null); setCoincidenceAval(null);
        setIgnoredAvalNames([]);
        setAval1IsClient(false); setAval2IsClient(false);
        setAval1Search(''); setAval2Search('');
        setAval1SelectedClient(null); setAval2SelectedClient(null);
        setNewAvalGuarantee('');
        setShowManualInput(false); setManualCodeInput('');
        setSelectedAvalIndex(0);
        setInvalidReason(null);
        setInvalidOwnerName(null);
        setConfirmCardQrMatches(false);
        avalVisitInitKeyRef.current = '';
    };

    const exitToList = () => {
        scanAttemptIdRef.current++;
        stopScanning();
        resetForm();
        setScanMode('visit');
        scanModeRef.current = 'visit';
        setView('list');
    };

    // Helper para agregar garantía de aval
    const handleAddAvalGuarantee = () => {
        if (!newAvalGuarantee.trim()) return;
        const items = newAvalGuarantee.split(/[,;\n]+/).map(s => s.trim().toUpperCase()).filter(s => s.length >= 2);
        if (items.length > 1) {
            const newItems = items
                .filter(it => !avalGuarantees.some(g => g.description.toUpperCase() === it))
                .map(it => ({ description: it }));
            setAvalGuarantees([...avalGuarantees, ...newItems]);
        } else {
            const clean = newAvalGuarantee.trim().toUpperCase();
            if (!avalGuarantees.some(g => g.description.toUpperCase() === clean)) {
                setAvalGuarantees([...avalGuarantees, { description: clean }]);
            }
        }
        setNewAvalGuarantee('');
    };

    // Helper para agregar garantía
    const handleAddGuarantee = () => {
        if (!newGuarantee.trim()) return;
        const items = newGuarantee.split(/[,;\n]+/).map(s => s.trim().toUpperCase()).filter(s => s.length >= 2);
        if (items.length > 1) {
            const unique = items.filter(it => !guarantees.includes(it));
            setGuarantees([...guarantees, ...unique]);
        } else {
            const clean = newGuarantee.trim().toUpperCase();
            if (!guarantees.includes(clean)) {
                setGuarantees([...guarantees, clean]);
            }
        }
        setNewGuarantee('');
    };

    const getWeekName = (weekId: string) => {
        const w = allWeeks.find(wk => wk.id === weekId);
        return w ? w.name : 'Semana Desconocida';
    };

    const handleUpdateComments = async () => {
        if (!showCommentsModal || isSubmittingRef.current) return;
        isSubmittingRef.current = true;
        setIsUploading(true);
        try {
            const cleaned = clientComments.trim().toUpperCase();
            await onUpdateClient(showCommentsModal.id, { comments: cleaned });
            if (selectedClientHistory && selectedClientHistory.id === showCommentsModal.id) {
                setSelectedClientHistory({ ...selectedClientHistory, comments: cleaned });
            }
            setShowCommentsModal(null);
            setClientComments('');
        } catch (e) {
            alert("Error al actualizar comentarios: " + (e instanceof Error ? e.message : String(e)));
        } finally {
            isSubmittingRef.current = false;
            setIsUploading(false);
        }
    };

    const handleUpdatePhoto = async (clientId: string, type: 'facadeUrl' | 'clientPhotoUrl' | 'avalFacadeUrl' | 'avalPhotoUrl', file: File, avalIndex: number = 0) => {
        if (isSubmittingRef.current) return;
        isSubmittingRef.current = true;
        setIsUploading(true);
        try {
            const compressedFile = await compressImage(file);
            const photoRef = ref(storage, `photos/${clientId}_${type}_idx${avalIndex}_${Date.now()}.jpg`);
            const snapshot = await uploadBytes(photoRef, compressedFile);
            const url = await getDownloadURL(snapshot.ref);
            
            const clientToUpdate = clients.find(c => c.id === clientId) || selectedClientHistory;
            const isAvalPhoto = type === 'avalFacadeUrl' || type === 'avalPhotoUrl';
            const updates: Partial<Client> = {};

            // Only update root legacy fields for client photos or Aval 1 (index 0) — NEVER overwrite Aval 1 when editing Aval 2/3!
            if (!isAvalPhoto || avalIndex === 0) {
                updates[type] = url;
            }

            if (isAvalPhoto) {
                const updatedAvales: Guarantor[] = Array.isArray(clientToUpdate?.avales) ? [...clientToUpdate!.avales] : [];
                while (updatedAvales.length <= avalIndex) {
                    const isPrimary = updatedAvales.length === 0;
                    updatedAvales.push({
                        name: isPrimary ? (clientToUpdate?.avalName || '') : '',
                        address: isPrimary ? (clientToUpdate?.avalAddress || '') : '',
                        cellphone: isPrimary ? (clientToUpdate?.avalCellphone || '') : '',
                        facadeUrl: isPrimary ? (clientToUpdate?.avalFacadeUrl || '') : '',
                        photoUrl: isPrimary ? (clientToUpdate?.avalPhotoUrl || '') : '',
                        guarantees: []
                    });
                }
                updatedAvales[avalIndex] = {
                    ...updatedAvales[avalIndex],
                    facadeUrl: type === 'avalFacadeUrl' ? url : updatedAvales[avalIndex].facadeUrl,
                    photoUrl: type === 'avalPhotoUrl' ? url : updatedAvales[avalIndex].photoUrl
                };
                updates.avales = updatedAvales;
            }

            await onUpdateClient(clientId, updates);

            if (selectedClientHistory && selectedClientHistory.id === clientId) {
                setSelectedClientHistory({ ...selectedClientHistory, ...updates });
            }
            alert("Foto actualizada correctamente");
        } catch (e) {
            alert("Error al actualizar la foto: " + (e instanceof Error ? e.message : String(e)));
        } finally {
            isSubmittingRef.current = false;
            setIsUploading(false);
        }
    };

    const handleUnlinkAvalFromClientInModal = async (clientIdToUnlink: string, targetAvalName: string) => {
        if (!supervisor.canEditClients) {
            alert("No tienes permiso para editar clientes.");
            return;
        }
        const clientToUpdate = clients.find(c => c.id === clientIdToUnlink);
        if (!clientToUpdate) return;

        if (!confirm(`¿Estás seguro de que deseas desvincular a "${clientToUpdate.name}" del aval "${targetAvalName}"?`)) {
            return;
        }

        const normAval = normalizePersonName(targetAvalName);
        const updates: Record<string, any> = {};
        let modified = false;

        let nextAvales: Guarantor[] = Array.isArray(clientToUpdate.avales) ? [...clientToUpdate.avales] : [];
        if (nextAvales.length > 0) {
            const filtered = nextAvales.filter(a => !a.name || normalizePersonName(a.name) !== normAval);
            if (filtered.length !== nextAvales.length) {
                nextAvales = filtered;
                updates.avales = filtered;
                modified = true;
            }
        }

        if (clientToUpdate.avalName && normalizePersonName(clientToUpdate.avalName) === normAval) {
            const promoted = nextAvales[0];
            if (promoted && promoted.name) {
                updates.avalName = promoted.name;
                updates.avalAddress = promoted.address || '';
                updates.avalCellphone = promoted.cellphone || '';
                updates.avalFacadeUrl = promoted.facadeUrl || '';
                updates.avalPhotoUrl = promoted.photoUrl || '';
                updates.avalLatitude = promoted.latitude ?? deleteField();
                updates.avalLongitude = promoted.longitude ?? deleteField();
                updates.avalVisitTimestamp = promoted.visitTimestamp ?? deleteField();
            } else {
                updates.avalName = '';
                updates.avalAddress = '';
                updates.avalCellphone = '';
                updates.avalFacadeUrl = '';
                updates.avalPhotoUrl = '';
                updates.avalLatitude = deleteField();
                updates.avalLongitude = deleteField();
                updates.avalVisitTimestamp = deleteField();
            }
            modified = true;
        }

        if (modified) {
            try {
                await onUpdateClient(clientIdToUnlink, updates);
            } catch (e) {
                alert("Error al desvincular aval: " + (e instanceof Error ? e.message : String(e)));
            }
        }
    };

    // Helper to trigger aval coincidence check when selected from suggestions list
    const handleSelectAvalCandidate = useCallback((c: Client, selectedName?: string, selectedAddress?: string, selectedCellphone?: string, selectedFacadeUrl?: string, selectedPhotoUrl?: string) => {
        const finalName = selectedName || c.avalName || c.avales?.[0]?.name || c.name;
        const normFinalName = removeAccents((finalName || '').trim().toUpperCase());
        const normClientName = removeAccents((c.name || '').trim().toUpperCase());
        const isClientThemself = normFinalName === normClientName;

        let finalAddress = selectedAddress || '';
        let finalCellphone = selectedCellphone || '';

        // If not directly supplied, extract specifically from client record c
        if (!finalAddress || !finalCellphone) {
            const clientData = resolveAvalDataFromClient(c, finalName);
            if (!finalAddress && clientData.address) finalAddress = clientData.address;
            if (!finalCellphone && clientData.cellphone) finalCellphone = clientData.cellphone;

            // ONLY if candidate IS the client themselves, allow using the client's own address/cellphone
            if (isClientThemself) {
                if (!finalAddress && c.address) finalAddress = c.address;
                if (!finalCellphone && c.cellphone) finalCellphone = c.cellphone;
            }
        }

        // If still missing address or cellphone, scan all clients for this aval's contact info
        if (!finalAddress || !finalCellphone) {
            const resolvedContact = resolveAvalContact(finalName);
            if (!finalAddress && resolvedContact.address) finalAddress = resolvedContact.address;
            if (!finalCellphone && resolvedContact.cellphone) finalCellphone = resolvedContact.cellphone;
        }

        setAvalName(finalName);
        setAvalAddress(finalAddress);
        setAvalCellphone(finalCellphone);

        // Resolve and set existing photos for this aval candidate
        const resolved = resolveAvalPhotos(finalName, selectedFacadeUrl, selectedPhotoUrl);
        if (resolved.facadeUrl) setAvalFacadePreview(resolved.facadeUrl);
        if (resolved.photoUrl) setAvalPhotoPreview(resolved.photoUrl);

        // Las garantías del aval no se deben jalar de registros anteriores; deben ingresarse desde cero
        setAval1Guarantees([]);

        setShowAvalSuggestions(false);

        const normalizedTyped = removeAccents(finalName.trim().toUpperCase());
        const normalizedCurrentClient = removeAccents((clientName || '').trim().toUpperCase());

        let avalCount = 0;
        let isAlreadyClient = false;

        clients.forEach(cl => {
            if (cl.isArchived) return;
            const cycle = getClientLoanCycle(cl, allWeeks);
            const normalizedName = removeAccents((cl.name || '').trim().toUpperCase());
            const normalizedAvalName = removeAccents((cl.avalName || '').trim().toUpperCase());
            const isAvalInThisRecord = normalizedAvalName === normalizedTyped ||
                cl.avales?.some(a => removeAccents((a.name || '').trim().toUpperCase()) === normalizedTyped);

            if (normalizedName === normalizedTyped && cycle.isActive) {
                isAlreadyClient = true;
            }

            if (isAvalInThisRecord && cycle.isActive) {
                if (!normalizedCurrentClient || normalizedName !== normalizedCurrentClient) {
                    avalCount++;
                }
            }
        });

        const currentLimit = isAlreadyClient ? maxClientAsAval : maxAvalRegistrations;
        if (avalCount > 0 || isAlreadyClient) {
            setCoincidenceAval({ client: c, count: avalCount, isAlreadyClient, limit: currentLimit });
        } else {
            setCoincidenceAval(null);
        }
    }, [clientName, clients, allWeeks, maxClientAsAval, maxAvalRegistrations, resolveAvalPhotos, resolveAvalDataFromClient, resolveAvalContact]);

    // Coincidence check effects (disabled automatic popups while typing; modals trigger on explicit selection)
    useEffect(() => {
        if (!clientName || view !== 'scan' || scanStatus !== 'found_new' || isRenewalMode) {
            setCoincidenceClient(null);
        }
    }, [clientName, view, scanStatus, isRenewalMode]);

    useEffect(() => {
        if (!avalName || view !== 'scan' || scanStatus !== 'found_new') {
            setCoincidenceAval(null);
        }
    }, [avalName, view, scanStatus]);

    // NEW: Delay welcome modal check to let Firestore sync initial data
    useEffect(() => {
        const t = setTimeout(() => setDataLoaded(true), 1200);
        return () => clearTimeout(t);
    }, []);

    // NEW: Birthday confirmation state for Supervisor
    const [showBirthdayModal, setShowBirthdayModal] = useState(false);
    const [bDayInput, setBDayInput] = useState<string>('');
    const [bMonthInput, setBMonthInput] = useState<string>('');
    const [isSavingBirthday, setIsSavingBirthday] = useState(false);
    const [showCelebrationModal, setShowCelebrationModal] = useState(false);

    // NEW: Check if today is supervisor's birthday or if birthday is not registered
    useEffect(() => {
        const supData = allSupervisors.find(s => s.id === supervisor?.id) || supervisor;
        
        const now = new Date();
        const currentDay = now.getDate();
        const currentMonth = now.getMonth() + 1; // 1-12

        const bDay = supData?.birthDay !== undefined && supData?.birthDay !== null ? Number(supData.birthDay) : null;
        const bMonth = supData?.birthMonth !== undefined && supData?.birthMonth !== null ? Number(supData.birthMonth) : null;

        console.log("🎂 Verificando Cumpleaños Supervisor:", {
            supervisorName: supData?.name,
            registeredDay: bDay,
            registeredMonth: bMonth,
            todayDay: currentDay,
            todayMonth: currentMonth
        });

        if (bDay !== null && bMonth !== null && bDay > 0 && bMonth > 0) {
            if (bDay === currentDay && bMonth === currentMonth) {
                console.log("🎉 ¡ES EL CUMPLEAÑOS DEL SUPERVISOR HOY!");
                setShowCelebrationModal(true);
                setShowBirthdayModal(false);
            }
        } else {
            setShowBirthdayModal(true);
        }
    }, [supervisor, allSupervisors]);

    // NEW: Auto dismiss celebration modal after configured duration in settings
    useEffect(() => {
        if (!showCelebrationModal) return;
        const durationSec = settings?.birthdayDurationSeconds ?? 5;
        const timer = setTimeout(() => {
            setShowCelebrationModal(false);
        }, durationSec * 1000);

        return () => clearTimeout(timer);
    }, [showCelebrationModal, settings?.birthdayDurationSeconds]);

    // NEW: Detect if it's a new cycle with 0 registrations or visits for this supervisor and show welcome modal
    useEffect(() => {
        if (!dataLoaded) return;
        if (currentWeek && !hasCheckedCycle) {
            const hasVisits = visits.some(
                v => v.supervisorId === supervisor.id && v.weekId === currentWeek.id
            );
            const hasRegistrations = currentWeekClients.length > 0;

            if (!hasVisits && !hasRegistrations) {
                setShowCycleModal(true);
            }
            setHasCheckedCycle(true);
        }
    }, [currentWeek, supervisor.id, visits, currentWeekClients, hasCheckedCycle, dataLoaded]);

    const getFormattedTodayDate = () => {
        const date = new Date();
        const options: Intl.DateTimeFormatOptions = {
            weekday: 'long',
            year: 'numeric',
            month: 'long',
            day: 'numeric'
        };
        const formatted = date.toLocaleDateString('es-MX', options);
        return formatted.charAt(0).toUpperCase() + formatted.slice(1);
    };

    const handleSelectRenewalClient = (client: Client) => {
        setRenewalSourceClientId(client.id);
        setClientName(client.name);
        setClientAddress(client.address || '');
        setCellphone(client.cellphone || '');
        setAvalName(client.avalName || '');
        setAvalAddress(client.avalAddress || '');
        setAvalCellphone(client.avalCellphone || '');

        // Pre-fill multiple avales if they exist (sin jalar garantías anteriores)
        if (client.avales && client.avales.length > 0) {
            setAvalName(client.avales[0].name);
            setAvalAddress(client.avales[0].address || '');
            setAvalCellphone(client.avales[0].cellphone || '');
            setAval1Guarantees([]);
            if (client.avales.length > 1) {
                setAval2Name(client.avales[1].name);
                setAval2Address(client.avales[1].address || '');
                setAval2Cellphone(client.avales[1].cellphone || '');
                setAval2Guarantees([]);
            } else {
                setAval2Name(''); setAval2Address(''); setAval2Cellphone(''); setAval2Guarantees([]);
            }
            if (client.avales.length > 2) {
                setAval3Name(client.avales[2].name);
                setAval3Address(client.avales[2].address || '');
                setAval3Cellphone(client.avales[2].cellphone || '');
                setAval3Guarantees([]);
            } else {
                setAval3Name(''); setAval3Address(''); setAval3Cellphone(''); setAval3Guarantees([]);
            }
        } else {
            setAval1Guarantees([]);
            setAval2Name(''); setAval2Address(''); setAval2Cellphone(''); setAval2Guarantees([]);
            setAval3Name(''); setAval3Address(''); setAval3Cellphone(''); setAval3Guarantees([]);
        }

        setGuarantees([]);
        setClientComments(client.comments || '');
        setClientSearchQuery('');

        // Clear any leftover file blobs before inheriting previews
        setFacadeFile(null); setClientPhotoFile(null);
        setAvalFacadeFile(null); setAvalPhotoFile(null);
        setAval2FacadeFile(null); setAval2PhotoFile(null);
        setAval3FacadeFile(null); setAval3PhotoFile(null);

        // Inherit photos for renewal (including Aval 2 & Aval 3)
        setFacadePreview(client.facadeUrl || null);
        setClientPhotoPreview(client.clientPhotoUrl || null);
        setAvalFacadePreview(client.avalFacadeUrl || (client.avales?.[0]?.facadeUrl || null));
        setAvalPhotoPreview(client.avalPhotoUrl || (client.avales?.[0]?.photoUrl || null));
        setAval2FacadePreview(client.avales?.[1]?.facadeUrl || null);
        setAval2PhotoPreview(client.avales?.[1]?.photoUrl || null);
        setAval3FacadePreview(client.avales?.[2]?.facadeUrl || null);
        setAval3PhotoPreview(client.avales?.[2]?.photoUrl || null);

        setIsRenewalMode(true);
    };

    // Original card design preserved in git commit be8b1d8 (restore on "REGRESA ORIGINAL")
    const renderClientCard = (client: Client) => {
        const canEdit = supervisor.canEditClients;
        const canArchive = supervisor.canArchiveClients;
        const cycle = clientCycleById.get(client.id) || getClientLoanCycleIndexed(client, weeksIndex);
        const clientFin = client.financieraId ? financierasById.get(client.financieraId) : undefined;
        const completion = checkClientCompleteness(client, clientFin);
        const isVisitedThisWeek = visitedInCurrentWeekSet.has(client.id);
        const avalList = (client.avales && client.avales.length > 0)
            ? client.avales
            : [{
                name: client.avalName,
                visitTimestamp: client.avalVisitTimestamp,
                facadeUrl: client.avalFacadeUrl,
                photoUrl: client.avalPhotoUrl,
                guarantees: []
            }];
        const primaryAvalName = client.avalName || client.avales?.[0]?.name || 'Sin Aval';
        const primaryAvalPhone = client.avalCellphone || client.avales?.[0]?.cellphone || '';
        const primaryAvalAddress = client.avalAddress || client.avales?.[0]?.address || '';

        const hasPartialProgress = Boolean(
            client.clientPhotoUrl ||
            client.facadeUrl ||
            (client.guarantees && client.guarantees.length > 0) ||
            client.avalName ||
            (client.avales && client.avales.length > 0) ||
            client.avalFacadeUrl ||
            client.avalPhotoUrl ||
            client.avalVisitTimestamp ||
            isVisitedThisWeek
        );

        const accentClass = client.isArchived
            ? 'border-l-rose-400'
            : completion.isComplete
                ? 'border-l-emerald-500'
                : hasPartialProgress
                    ? 'border-l-amber-400'
                    : 'border-l-slate-300';

        const formattedAmount = typeof client.creditAmount === 'number'
            ? client.creditAmount.toLocaleString('es-MX')
            : (client.creditAmount || '0');

        const compactCycleText = cycle.isActive
            ? `SEM ${cycle.elapsedWeeks}/${cycle.totalWeeks}`
            : `+${cycle.totalWeeks} SEM`;

        return (
            <div
                key={client.id}
                onClick={() => setSelectedClientHistory(client)}
                className={`bg-white rounded-2xl border border-slate-200/80 border-l-4 ${accentClass} shadow-xs hover:shadow-md hover:border-slate-300 active:bg-slate-50/70 transition-all cursor-pointer relative group overflow-visible ${client.isArchived ? 'opacity-90' : ''}`}
            >
                {/* BAND 1: Photo aligned tightly with Name/Amount + ID/Status row (zero empty column below photo) */}
                <div className="px-3 py-2.5 flex items-center gap-2.5">
                    <div className="relative flex-shrink-0">
                        {client.clientPhotoUrl ? (
                            <div className="w-11 h-11 rounded-xl overflow-hidden border border-slate-200/70 shadow-xs">
                                <CachedImage src={client.clientPhotoUrl} className="w-full h-full object-cover" />
                            </div>
                        ) : (
                            <div className="w-11 h-11 rounded-xl border border-dashed border-slate-200 bg-slate-50 flex items-center justify-center text-slate-300">
                                <User className="w-5 h-5" />
                            </div>
                        )}
                        {isVisitedThisWeek && (
                            <span
                                className="absolute -bottom-1 -right-1 w-4 h-4 rounded-full bg-emerald-500 text-white border-2 border-white flex items-center justify-center shadow-xs"
                                title="Visitado esta semana"
                            >
                                <Check className="w-2.5 h-2.5 stroke-[3]" />
                            </span>
                        )}
                    </div>

                    <div className="flex-1 min-w-0 flex flex-col justify-center gap-1">
                        {/* Name + Amount */}
                        <div className="flex items-center justify-between gap-2">
                            <h3 className="font-black text-slate-900 uppercase text-[13px] leading-tight truncate">
                                {client.name}
                            </h3>
                            <span className="flex-shrink-0 inline-flex items-center text-[11.5px] font-black tabular-nums text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded-lg">
                                ${formattedAmount}
                            </span>
                        </div>

                        {/* QR ID + Status chips packed neatly on one line matching photo height */}
                        <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-[9px] font-mono font-bold text-slate-500 uppercase tracking-tight">
                                {client.id}
                            </span>
                            <span className="text-slate-300 text-[9px]">•</span>
                            {cycle.isActive ? (
                                <span
                                    title={cycle.cycleLabel}
                                    className="inline-flex items-center gap-1 text-[8px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-1.5 py-0.5 rounded uppercase leading-none"
                                >
                                    <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                    {compactCycleText}
                                </span>
                            ) : (
                                <span
                                    title={cycle.cycleLabel}
                                    className="inline-flex items-center gap-1 text-[8px] font-black text-slate-500 bg-slate-100 border border-slate-200 px-1.5 py-0.5 rounded uppercase leading-none"
                                >
                                    {compactCycleText}
                                </span>
                            )}

                            {completion.isComplete ? (
                                <span className="inline-flex items-center gap-0.5 text-[8px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200/80 px-1.5 py-0.5 rounded uppercase leading-none">
                                    <CheckCircle className="w-2.5 h-2.5" /> Completo
                                </span>
                            ) : (
                                <div className="relative group/status">
                                    <span className="inline-flex items-center gap-0.5 text-[8px] font-black text-rose-700 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded uppercase leading-none cursor-help">
                                        <AlertTriangle className="w-2.5 h-2.5" /> Incompleto
                                    </span>
                                    <div className="pointer-events-none absolute bottom-full left-0 mb-2 w-max max-w-xs bg-slate-950 text-white text-[10px] rounded-lg p-2.5 opacity-0 group-hover/status:opacity-100 transition-opacity z-50 text-left shadow-2xl">
                                        <div className="font-black text-rose-400 mb-1 border-b border-slate-800 pb-1">FALTA INFORMACIÓN:</div>
                                        <ul className="list-disc pl-4 space-y-0.5 font-bold">
                                            {completion.missing.map((m, i) => <li key={i} className="uppercase">{m}</li>)}
                                        </ul>
                                    </div>
                                </div>
                            )}

                            {client.isArchived && (
                                <span className="px-1.5 py-0.5 bg-rose-100 text-rose-700 rounded text-[7.5px] font-black uppercase border border-rose-200 leading-none">
                                    Archivado
                                </span>
                            )}
                            {client.supervisorId !== supervisor.id && (
                                <span className="px-1.5 py-0.5 bg-indigo-50 text-indigo-600 rounded text-[7.5px] font-black uppercase border border-indigo-100 leading-none">
                                    {supervisorsById.get(client.supervisorId)?.name?.split(' ')[0] || 'Otra sup.'}
                                </span>
                            )}
                        </div>
                    </div>
                </div>

                {/* BAND 2: Full-width Client Address + Phone row (no dead middle gap) */}
                <div className="px-3 py-1.5 bg-slate-50/70 border-t border-slate-100 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[9.5px]">
                        <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                        <span className={`uppercase truncate ${client.address ? 'font-semibold text-slate-700' : 'italic text-slate-400'}`}>
                            {client.address || 'Sin domicilio registrado'}
                        </span>
                    </div>
                    {client.cellphone ? (
                        <a
                            href={`tel:${client.cellphone}`}
                            onClick={(e) => e.stopPropagation()}
                            className="flex-shrink-0 inline-flex items-center gap-1 text-[9.5px] font-mono font-bold text-slate-700 hover:text-indigo-600 bg-white border border-slate-200/80 px-2 py-0.5 rounded-md shadow-2xs transition-colors"
                        >
                            <Smartphone className="w-2.5 h-2.5 text-indigo-500" /> {client.cellphone}
                        </a>
                    ) : (
                        <span className="flex-shrink-0 text-[8.5px] font-bold text-slate-400 uppercase">Sin tel</span>
                    )}
                </div>

                {/* BAND 3: Full-width Aval Row + Address + Supervision Action Pills */}
                <div className="px-3 py-2 bg-blue-50/30 border-t border-blue-100/60 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0 flex-1 text-[9.5px]">
                            <span className="text-[7px] font-black text-blue-700 bg-blue-100/80 px-1.5 py-0.5 rounded uppercase flex-shrink-0 leading-none">
                                Aval
                            </span>
                            <span className="font-bold text-slate-800 uppercase truncate">
                                {primaryAvalName}
                            </span>
                        </div>
                        {primaryAvalPhone ? (
                            <a
                                href={`tel:${primaryAvalPhone}`}
                                onClick={(e) => e.stopPropagation()}
                                className="flex-shrink-0 inline-flex items-center gap-1 text-[9.5px] font-mono font-bold text-blue-700 hover:text-blue-900 bg-white border border-blue-200/70 px-2 py-0.5 rounded-md shadow-2xs transition-colors"
                            >
                                <Phone className="w-2.5 h-2.5" /> {primaryAvalPhone}
                            </a>
                        ) : (
                            <span className="flex-shrink-0 text-[8.5px] text-slate-400 font-bold uppercase">Sin tel</span>
                        )}
                    </div>

                    {primaryAvalAddress && (
                        <div className="flex items-center gap-1.5 text-[9px] text-slate-600 min-w-0">
                            <MapPin className="w-2.5 h-2.5 text-blue-400 flex-shrink-0" />
                            <span className="uppercase font-medium truncate">
                                {primaryAvalAddress}
                            </span>
                        </div>
                    )}

                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                        {avalList.map((aval, idx) => {
                            const isVisited = !!aval.visitTimestamp;
                            const isPartiallyDone = !isVisited && (!!aval.facadeUrl || !!aval.photoUrl || (aval.guarantees && aval.guarantees.length > 0));
                            const avalLabel = aval.name ? aval.name.split(' ')[0] : `Aval ${idx + 1}`;
                            return (
                                <button
                                    key={idx}
                                    type="button"
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        setTargetAvalClient(client);
                                        setSelectedAvalIndex(idx);
                                        setView('aval_visit');
                                    }}
                                    className={`flex-1 min-w-[100px] py-1.5 px-2.5 rounded-lg font-black text-[8.5px] uppercase tracking-wide transition-all flex items-center justify-center gap-1 active:scale-95 border ${
                                        isVisited
                                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                            : isPartiallyDone
                                                ? 'bg-amber-50 text-amber-700 border-amber-300 hover:bg-amber-100'
                                                : 'bg-blue-600 hover:bg-blue-700 text-white border-blue-600 shadow-xs'
                                    }`}
                                >
                                    {isVisited ? (
                                        <CheckCircle className="w-3 h-3 text-emerald-600 flex-shrink-0" />
                                    ) : isPartiallyDone ? (
                                        <AlertTriangle className="w-3 h-3 text-amber-500 animate-pulse flex-shrink-0" />
                                    ) : (
                                        <UserCheck className="w-3 h-3 flex-shrink-0" />
                                    )}
                                    <span className="truncate">
                                        {isVisited ? `${avalLabel} · Listo` : isPartiallyDone ? `${avalLabel} · Pend.` : `Sup. ${avalLabel}`}
                                    </span>
                                </button>
                            );
                        })}
                    </div>
                </div>

                {/* BAND 4: Slim Unified Footer Actions */}
                <div className="px-3 py-1.5 border-t border-slate-100 flex items-center justify-between gap-2 bg-white rounded-b-2xl">
                    <div className="flex items-center gap-2 min-w-0">
                        {client.latitude && (
                            <a
                                href={`https://www.google.com/maps/search/?api=1&query=${client.latitude},${client.longitude}`}
                                target="_blank"
                                onClick={(e) => e.stopPropagation()}
                                className="inline-flex items-center gap-1 px-2 py-1 bg-slate-50 hover:bg-indigo-50 border border-slate-200/70 rounded-lg text-[8.5px] font-black uppercase text-slate-600 hover:text-indigo-600 transition-colors"
                                title="Ver en GPS"
                            >
                                <MapIcon className="w-3 h-3" /> GPS
                            </a>
                        )}
                        <span className="inline-flex items-center gap-1 text-[8.5px] font-black text-indigo-500 uppercase tracking-tight">
                            <History className="w-3 h-3" /> Historial
                        </span>
                    </div>

                    <div className="flex items-center gap-1">
                        <button
                            onClick={(e) => { e.stopPropagation(); setClientComments(client.comments || ''); setShowCommentsModal(client); }}
                            className="p-1.5 bg-amber-50 text-amber-600 hover:bg-amber-100 border border-amber-200/50 rounded-lg transition-colors"
                            title="Comentarios"
                        >
                            <MessageSquare className="w-3.5 h-3.5" />
                        </button>

                        {canEdit && (
                            <button
                                onClick={(e) => { e.stopPropagation(); openEditModal(client); }}
                                className="p-1.5 bg-indigo-50 text-indigo-600 hover:bg-indigo-100 border border-indigo-200/50 rounded-lg transition-colors"
                                title="Editar Cliente"
                            >
                                <Pencil className="w-3.5 h-3.5" />
                            </button>
                        )}

                        {client.isArchived ? (
                            (canArchive || canEdit) && (
                                <button
                                    onClick={(e) => { e.stopPropagation(); handleUnarchiveClient(client); }}
                                    className="px-2 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg transition-colors flex items-center gap-1 text-[8.5px] font-black uppercase shadow-xs"
                                    title="Desarchivar y mover al ciclo actual"
                                >
                                    <RefreshCw className="w-3 h-3" /> Desarchivar
                                </button>
                            )
                        ) : canArchive && (
                            <button
                                onClick={(e) => { e.stopPropagation(); confirmDeleteClient(client); }}
                                className="p-1.5 bg-rose-50 text-rose-600 hover:bg-rose-100 border border-rose-200/50 rounded-lg transition-colors"
                                title="Archivar Cliente"
                            >
                                <Archive className="w-3.5 h-3.5" />
                            </button>
                        )}
                    </div>
                </div>
            </div>
        );
    };

    return (
        <div className="h-full flex flex-col pb-20 overflow-auto no-scrollbar relative">
            <input
                type="file"
                accept="image/*"
                capture="environment"
                ref={fileInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setFacadeFile(f);
                        setFacadePreview(URL.createObjectURL(f));
                    }
                }}
            />

            <input
                type="file"
                accept="image/*"
                capture="user"
                ref={clientPhotoInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setClientPhotoFile(f);
                        setClientPhotoPreview(URL.createObjectURL(f));
                    }
                }}
            />

            <input
                type="file"
                accept="image/*"
                capture="user"
                ref={guarantorPhotoInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAvalPhotoFile(f);
                        setAvalPhotoPreview(URL.createObjectURL(f));
                    }
                }}
            />

            <input
                type="file"
                accept="image/*"
                capture="environment"
                ref={guarantorFacadeInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAvalFacadeFile(f);
                        setAvalFacadePreview(URL.createObjectURL(f));
                    }
                }}
            />

            {/* AVAL 2 INPUTS */}
            <input
                type="file"
                accept="image/*"
                capture="user"
                ref={guarantor2PhotoInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAval2PhotoFile(f);
                        setAval2PhotoPreview(URL.createObjectURL(f));
                    }
                }}
            />
            <input
                type="file"
                accept="image/*"
                capture="environment"
                ref={guarantor2FacadeInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAval2FacadeFile(f);
                        setAval2FacadePreview(URL.createObjectURL(f));
                    }
                }}
            />

            {/* AVAL 3 INPUTS */}
            <input
                type="file"
                accept="image/*"
                capture="user"
                ref={guarantor3PhotoInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAval3PhotoFile(f);
                        setAval3PhotoPreview(URL.createObjectURL(f));
                    }
                }}
            />
            <input
                type="file"
                accept="image/*"
                capture="environment"
                ref={guarantor3FacadeInputRef}
                className="hidden"
                onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (f) {
                        setAval3FacadeFile(f);
                        setAval3FacadePreview(URL.createObjectURL(f));
                    }
                }}
            />

            <div className="flex justify-between items-start mb-8 px-1">
                <div className="flex-1">
                    <h1 className="text-3xl font-black text-black leading-tight">
                        Hola, <br />
                        <span className="text-indigo-600 uppercase">
                            {supervisor.name.split(' ')[0]}
                        </span>
                    </h1>
                    <p className="text-xs font-bold text-slate-400 uppercase tracking-widest mt-2">
                        {view === 'list' ? 'Gestión de Cartera' : view === 'scan' ? (scanMode === 'search' ? 'Buscar por QR' : 'Modo Escáner') : 'Registro de Aval'}
                    </p>
                </div>
                {(supervisorFinanciera?.logoGifUrl || supervisorFinanciera?.logoUrl) && (
                    <div className="w-24 h-24 bg-white rounded-3xl shadow-2xl shadow-indigo-100 border border-slate-50 flex items-center justify-center overflow-hidden transition-all duration-500 hover:scale-105">
                        <CachedImage
                            src={supervisorFinanciera.logoGifUrl || supervisorFinanciera.logoUrl || ''}
                            alt="Logo"
                            className="w-full h-full object-cover"
                        />
                    </div>
                )}
            </div>

            {view === 'list' && (
                <div className="space-y-6">
                    {/* BOTÓN REGISTRAR VISITA - MAXI TAMAÑO PARA MÓVIL */}
                    <button
                        onClick={() => {
                            if (!currentWeek) { alert("Sistema Cerrado"); return; }
                            setScanMode('visit');
                            scanModeRef.current = 'visit';
                            setShowManualInput(false);
                            setManualCodeInput('');
                            setView('scan');
                        }}
                        disabled={!currentWeek}
                        className={`w-full py-6 rounded-3xl flex flex-col items-center justify-center gap-2 text-white font-black shadow-2xl uppercase transition-all active:scale-95 ${currentWeek ? 'bg-gradient-to-r from-blue-900 via-blue-800 to-indigo-900 hover:from-blue-950 hover:to-indigo-950 shadow-blue-900/30' : 'bg-slate-300 shadow-none'}`}
                    >
                        <div className="flex items-center gap-3">
                            <Scan className="w-8 h-8" />
                            <span className="text-lg tracking-wider">Registrar Visita</span>
                        </div>
                        <span className="text-[9px] opacity-80 font-bold">Pulsa para escanear código del cliente</span>
                    </button>

                    {/* BUSCADOR RÁPIDO DE CLIENTES (local + servidor) */}
                    <div className="space-y-2">
                        <div className="flex gap-2">
                            <div className="relative flex-1">
                                <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                <input
                                    type="text"
                                    value={portfolioSearch}
                                    onChange={(e) => {
                                        setPortfolioSearch(e.target.value);
                                        if (serverSearchStatus) setServerSearchStatus(null);
                                    }}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter') {
                                            e.preventDefault();
                                            handleServerPortfolioSearch();
                                        }
                                    }}
                                    placeholder="Buscar cliente por nombre, QR o teléfono..."
                                    className="w-full pl-10 pr-9 py-3 bg-white border border-slate-200 rounded-2xl text-xs font-bold uppercase text-slate-900 placeholder-slate-400 shadow-sm focus:ring-2 focus:ring-indigo-500 outline-none"
                                />
                                {portfolioSearch && (
                                    <button
                                        onClick={() => { setPortfolioSearch(''); setServerSearchStatus(null); }}
                                        className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                                        title="Limpiar búsqueda"
                                    >
                                        <X className="w-4 h-4" />
                                    </button>
                                )}
                            </div>
                            <button
                                type="button"
                                onClick={() => {
                                    setScanMode('search');
                                    scanModeRef.current = 'search';
                                    setShowManualInput(false);
                                    setManualCodeInput('');
                                    setServerSearchStatus(null);
                                    setView('scan');
                                }}
                                className="px-3.5 py-2.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white rounded-2xl shadow-sm flex items-center justify-center transition-all flex-shrink-0"
                                title="Buscar cliente escaneando su código QR"
                                aria-label="Buscar cliente escaneando código QR"
                            >
                                <QrCode className="w-5 h-5" />
                            </button>
                            {onSearchClientsByName && portfolioSearch.trim().length >= 3 && (
                                <button
                                    disabled={isSearchingServer}
                                    onClick={handleServerPortfolioSearch}
                                    className="px-3.5 py-2.5 bg-indigo-100 text-indigo-700 hover:bg-indigo-200 rounded-2xl text-[10px] font-black uppercase whitespace-nowrap flex items-center gap-1.5 transition-colors disabled:opacity-50"
                                    title="Buscar también en el servidor"
                                >
                                    {isSearchingServer ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Search className="w-3.5 h-3.5" />}
                                    Servidor
                                </button>
                            )}
                        </div>
                        {serverSearchStatus && (
                            <p className="text-[10px] font-bold text-indigo-600 uppercase px-2">{serverSearchStatus}</p>
                        )}
                    </div>

                    {portfolioSearch.trim().length >= 2 && (
                        <div className="space-y-3 bg-indigo-50/40 p-3 rounded-3xl border border-indigo-100">
                            <h4 className="text-[10px] font-black text-indigo-600 uppercase tracking-widest flex items-center justify-between px-2">
                                <span>Resultados de búsqueda ({portfolioSearchResults.length})</span>
                            </h4>
                            {portfolioSearchResults.length > 0 ? (
                                portfolioSearchResults.map(renderClientCard)
                            ) : isSearchingServer ? (
                                <div className="p-6 bg-white rounded-2xl border border-indigo-100 text-center flex flex-col items-center gap-2">
                                    <Loader2 className="w-5 h-5 text-indigo-600 animate-spin" />
                                    <p className="text-[10px] font-black text-indigo-600 uppercase tracking-wide">Buscando en el servidor...</p>
                                </div>
                            ) : (
                                <div className="p-6 bg-white rounded-2xl border border-dashed border-slate-200 text-center space-y-2">
                                    <p className="text-[10px] font-black text-slate-400 uppercase">{serverSearchStatus || 'Sin coincidencias locales'}</p>
                                    {onSearchClientsByName && portfolioSearch.trim().length >= 3 && (
                                        <button
                                            onClick={handleServerPortfolioSearch}
                                            disabled={isSearchingServer}
                                            className="px-4 py-2 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase inline-flex items-center gap-1.5"
                                        >
                                            <Search className="w-3.5 h-3.5" />
                                            Reintentar en servidor
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                    )}

                    {/* PESTAÑAS: ACTIVOS (inicial) -> INACTIVOS -> ARCHIVADOS -> TODOS (lazy load por pestaña) */}
                    <div className="grid grid-cols-4 bg-slate-100 p-1 rounded-2xl gap-1 shadow-inner">
                        <button
                            onClick={() => handleSelectActivityTab('ACTIVE')}
                            className={`py-2 px-1 rounded-xl font-black text-[9px] uppercase transition-all flex flex-col items-center justify-center gap-0.5 ${clientActivityFilter === 'ACTIVE' ? 'bg-emerald-600 text-white shadow-sm' : 'text-emerald-700 hover:text-emerald-900'}`}
                        >
                            <span className="flex items-center gap-1">
                                <span className={`w-1.5 h-1.5 rounded-full ${clientActivityFilter === 'ACTIVE' ? 'bg-emerald-200 animate-pulse' : 'bg-emerald-500'}`} />
                                Activos
                            </span>
                            <span className={`text-[8px] font-bold ${clientActivityFilter === 'ACTIVE' ? 'text-emerald-100' : 'text-emerald-600/80'}`}>
                                {isInitialLoadingClients
                                    ? '...'
                                    : `(${activeSupervisorClientsCount}${!moreActiveWeeksLoaded && remainingActiveWeeksCount > 0 ? '+' : ''})`}
                            </span>
                        </button>
                        <button
                            onClick={() => handleSelectActivityTab('INACTIVE')}
                            className={`py-2 px-1 rounded-xl font-black text-[9px] uppercase transition-all flex flex-col items-center justify-center gap-0.5 ${clientActivityFilter === 'INACTIVE' ? 'bg-slate-800 text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
                        >
                            <span className="flex items-center gap-1">
                                <Clock className="w-2.5 h-2.5 flex-shrink-0" />
                                Inactivos
                            </span>
                            <span className={`text-[8px] font-bold ${clientActivityFilter === 'INACTIVE' ? 'text-slate-300' : 'text-slate-400'}`}>
                                {allClientsLoaded ? `(${inactiveSupervisorClientsCount})` : (isLoadingAllClients && clientActivityFilter === 'INACTIVE' ? '...' : '—')}
                            </span>
                        </button>
                        <button
                            onClick={() => handleSelectActivityTab('ARCHIVED')}
                            className={`py-2 px-1 rounded-xl font-black text-[9px] uppercase transition-all flex flex-col items-center justify-center gap-0.5 ${clientActivityFilter === 'ARCHIVED' ? 'bg-rose-600 text-white shadow-sm' : 'text-rose-700 hover:text-rose-900'}`}
                        >
                            <span className="flex items-center gap-1">
                                <Archive className="w-2.5 h-2.5 flex-shrink-0" />
                                Archivados
                            </span>
                            <span className={`text-[8px] font-bold ${clientActivityFilter === 'ARCHIVED' ? 'text-rose-100' : 'text-rose-600/80'}`}>
                                {allClientsLoaded ? `(${archivedSupervisorClients.length})` : (isLoadingAllClients && clientActivityFilter === 'ARCHIVED' ? '...' : '—')}
                            </span>
                        </button>
                        <button
                            onClick={() => handleSelectActivityTab('ALL')}
                            className={`py-2 px-1 rounded-xl font-black text-[9px] uppercase transition-all flex flex-col items-center justify-center gap-0.5 ${clientActivityFilter === 'ALL' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}
                        >
                            <span>Todos</span>
                            <span className="text-[8px] font-bold text-slate-400">
                                {allClientsLoaded ? `(${supervisorClients.length})` : (isLoadingAllClients && clientActivityFilter === 'ALL' ? '...' : '—')}
                            </span>
                        </button>
                    </div>

                    {(isInitialLoadingClients && clientActivityFilter === 'ACTIVE') || (isLoadingAllClients && clientActivityFilter !== 'ACTIVE') ? (
                        <div className="p-12 bg-white rounded-3xl border border-slate-100 shadow-sm flex flex-col items-center justify-center gap-3 animate-in fade-in duration-200">
                            <div className="relative">
                                <div className="w-12 h-12 rounded-full bg-indigo-50 flex items-center justify-center">
                                    <Loader2 className="w-6 h-6 text-indigo-600 animate-spin" />
                                </div>
                            </div>
                            <p className="text-[11px] font-black text-slate-700 uppercase tracking-wider">
                                Consultando base de datos...
                            </p>
                            <p className="text-[9px] font-bold text-slate-400 uppercase tracking-widest">
                                {clientActivityFilter === 'ACTIVE'
                                    ? 'Cargando clientes activos'
                                    : clientActivityFilter === 'INACTIVE'
                                        ? 'Cargando clientes inactivos'
                                        : clientActivityFilter === 'ARCHIVED'
                                            ? 'Cargando clientes archivados'
                                            : 'Cargando todos tus clientes'}
                            </p>
                        </div>
                    ) : tabLoadError && clientActivityFilter !== 'ACTIVE' ? (
                        <div className="p-8 bg-rose-50 rounded-3xl border border-rose-200 text-center space-y-3">
                            <p className="text-[10px] font-black text-rose-700 uppercase">{tabLoadError}</p>
                            <button
                                onClick={() => handleSelectActivityTab(clientActivityFilter)}
                                className="px-4 py-2 bg-rose-600 text-white rounded-xl text-[10px] font-black uppercase inline-flex items-center gap-1.5"
                            >
                                <RefreshCw className="w-3.5 h-3.5" /> Reintentar
                            </button>
                        </div>
                    ) : clientActivityFilter === 'ARCHIVED' ? (
                        <div className="space-y-3">
                            <h4 className="text-[10px] font-black text-rose-500 uppercase tracking-widest flex items-center gap-2 px-2">
                                <Archive className="w-3 h-3" /> Clientes Archivados ({archivedSupervisorClients.length})
                            </h4>
                            {archivedSupervisorClients.length > 0 ? (
                                archivedSupervisorClients.map(renderClientCard)
                            ) : (
                                <div className="p-10 bg-slate-50 rounded-2xl border border-dashed border-slate-200 text-center">
                                    <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest">No tienes clientes archivados</p>
                                </div>
                            )}
                        </div>
                    ) : (
                    <>
                    {/* SEMANA ACTUAL (oculta en pestaña Inactivos para mostrar directo el historial) */}
                    {clientActivityFilter !== 'INACTIVE' && (
                        <div className="space-y-3">
                            <h4 className="text-[10px] font-black text-indigo-500 uppercase tracking-widest flex items-center gap-2 px-2">
                                <Calendar className="w-3 h-3" /> Ciclo Actual ({currentWeek?.name || 'Cerrada'}) ({supervisorFinanciera?.name || 'S/F'})
                            </h4>
                            {currentWeekClients.length > 0 ? (
                                currentWeekClients.map(renderClientCard)
                            ) : (
                                <div className="p-10 bg-slate-50 rounded-2xl border border-dashed border-slate-200 text-center">
                                    <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest">Sin registros este ciclo</p>
                                </div>
                            )}
                        </div>
                    )}

                    {clientActivityFilter === 'INACTIVE' && pastWeeksGrouped.length === 0 && otherClients.length === 0 && (
                        <div className="p-10 bg-slate-50 rounded-2xl border border-dashed border-slate-200 text-center">
                            <p className="text-[9px] font-black text-slate-400 uppercase tracking-widest">No tienes clientes inactivos</p>
                        </div>
                    )}

                    {/* HISTÓRICO Y OTROS */}
                    {(pastWeeksGrouped.length > 0 || otherClients.length > 0 || (clientActivityFilter === 'ACTIVE' && remainingActiveWeeksCount > 0 && !moreActiveWeeksLoaded && onLoadMoreActiveWeeks)) && (
                        <div className="space-y-3 pt-4 border-t border-slate-100">
                            <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest px-2">Historial / Semanas Anteriores</h4>

                            {pastWeeksGrouped.map(group => (
                                <div key={group.week.id} className="bg-slate-50/50 rounded-2xl border border-slate-100 overflow-hidden">
                                    <button
                                        onClick={() => setExpandedHistWeek(expandedHistWeek === group.week.id ? null : group.week.id)}
                                        className="w-full p-4 flex justify-between items-center hover:bg-slate-100 transition-colors"
                                    >
                                        <div className="flex items-center gap-3">
                                            <Clock className="w-4 h-4 text-slate-400" />
                                            <span className="text-[11px] font-black uppercase text-slate-600">{group.week.name} ({supervisorFinanciera?.name || 'S/F'})</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <span className="text-[10px] font-bold text-slate-400">{group.clients.length}</span>
                                            {expandedHistWeek === group.week.id ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
                                        </div>
                                    </button>
                                    {expandedHistWeek === group.week.id && (
                                        <div className="p-4 space-y-3 bg-white/50 border-t border-slate-100">
                                            {group.clients.map(renderClientCard)}
                                        </div>
                                    )}
                                </div>
                            ))}

                            {otherClients.length > 0 && (
                                <div className="bg-slate-50/50 rounded-2xl border border-slate-100 overflow-hidden">
                                    <button
                                        onClick={() => setExpandedHistWeek(expandedHistWeek === 'OTHERS' ? null : 'OTHERS')}
                                        className="w-full p-4 flex justify-between items-center hover:bg-slate-100 transition-colors"
                                    >
                                        <div className="flex items-center gap-3">
                                            <Hash className="w-4 h-4 text-slate-400" />
                                            <span className="text-[11px] font-black uppercase text-slate-600">Otros Registros</span>
                                        </div>
                                        <div className="flex items-center gap-2">
                                            <span className="text-[10px] font-bold text-slate-400">{otherClients.length}</span>
                                            {expandedHistWeek === 'OTHERS' ? <ChevronUp className="w-4 h-4 text-slate-400" /> : <ChevronDown className="w-4 h-4 text-slate-400" />}
                                        </div>
                                    </button>
                                    {expandedHistWeek === 'OTHERS' && (
                                        <div className="p-4 space-y-3 bg-white/50 border-t border-slate-100">
                                            {otherClients.map(renderClientCard)}
                                        </div>
                                    )}
                                </div>
                            )}

                            {clientActivityFilter === 'ACTIVE' && remainingActiveWeeksCount > 0 && !moreActiveWeeksLoaded && onLoadMoreActiveWeeks && (
                                <button
                                    type="button"
                                    disabled={isLoadingMoreActiveWeeks}
                                    onClick={async () => {
                                        try {
                                            await onLoadMoreActiveWeeks();
                                        } catch {
                                            alert('No se pudieron cargar las semanas anteriores. Reintenta.');
                                        }
                                    }}
                                    className="w-full py-4 px-5 bg-indigo-50 hover:bg-indigo-100 active:scale-[0.99] border border-indigo-200 rounded-2xl text-indigo-700 font-black uppercase text-[10px] tracking-widest flex items-center justify-center gap-2 transition-all shadow-sm disabled:opacity-60"
                                >
                                    {isLoadingMoreActiveWeeks ? (
                                        <>
                                            <Loader2 className="w-4 h-4 animate-spin" />
                                            Cargando semanas activas...
                                        </>
                                    ) : (
                                        <>
                                            <ChevronDown className="w-4 h-4" />
                                            Cargar más ({remainingActiveWeeksCount} semana{remainingActiveWeeksCount === 1 ? '' : 's'} activa{remainingActiveWeeksCount === 1 ? '' : 's'} más)
                                        </>
                                    )}
                                </button>
                            )}
                        </div>
                    )}
                    </>
                    )}
                </div>
            )}

            {/* Vistas scan y aval_visit */}
            {view === 'aval_visit' && (
                <div className="bg-white p-6 rounded-3xl shadow-xl border border-slate-100 max-w-lg mx-auto w-full animate-in zoom-in duration-200">
                    <div className="flex justify-between items-center mb-6">
                        <button onClick={exitToList} className="p-2 bg-slate-100 rounded-full"><X className="w-5 h-5" /></button>
                        <h3 className="text-lg font-black text-blue-900 uppercase">Visita de Aval</h3>
                        <div className="w-8"></div>
                    </div>
                    {(() => {
                        const curAval = (targetAvalClient?.avales && targetAvalClient.avales[selectedAvalIndex])
                            ? targetAvalClient.avales[selectedAvalIndex]
                            : {
                                name: targetAvalClient?.avalName || '',
                                address: targetAvalClient?.avalAddress || '',
                                cellphone: targetAvalClient?.avalCellphone || '',
                                facadeUrl: targetAvalClient?.avalFacadeUrl || '',
                                photoUrl: targetAvalClient?.avalPhotoUrl || '',
                                guarantees: targetAvalClient?.avales?.[0]?.guarantees || []
                            };

                        const avalNameDisplay = curAval.name || targetAvalClient?.avalName || 'Aval';
                        const avalAddressDisplay = curAval.address || targetAvalClient?.avalAddress || '';
                        const avalCellphoneDisplay = curAval.cellphone || targetAvalClient?.avalCellphone || '';

                        const currentFacadeImg = facadePreview || avalFacadePreview || curAval.facadeUrl || (selectedAvalIndex === 0 ? targetAvalClient?.avalFacadeUrl : null);
                        const currentPhotoImg = avalPhotoPreview || curAval.photoUrl || (selectedAvalIndex === 0 ? targetAvalClient?.avalPhotoUrl : null);

                        const minGAvalReq = supervisorFinanciera?.requireGuaranteesForAval
                            ? Math.max(1, supervisorFinanciera?.minGuaranteesForAval ?? 1)
                            : (supervisorFinanciera?.minGuaranteesForAval ?? 0);
                        const hasFacadePhoto = !requireGuarantorFacade || !!(facadeFile || currentFacadeImg);
                        const hasGuaranteesList = countEffectiveGuarantees(avalGuarantees) >= minGAvalReq;
                        const hasGuarantorPersonPhoto = !requireGuarantorPhoto || !!(avalPhotoFile || currentPhotoImg);

                        const isAllComplete = hasFacadePhoto && hasGuaranteesList && hasGuarantorPersonPhoto;
                        const isAlreadyConfirmed = !!(curAval.visitTimestamp || (selectedAvalIndex === 0 && targetAvalClient?.avalVisitTimestamp));

                        // CASO 1: Aval ya confirmado y con todo completo
                        if (isAlreadyConfirmed && isAllComplete && !forceShowAvalInputs) {
                            return (
                                <div className="space-y-6 py-6 text-center animate-in fade-in duration-200">
                                    <div className="max-w-md mx-auto space-y-3 px-4">
                                        <h4 className="text-lg sm:text-xl font-black text-slate-900 uppercase tracking-tight">
                                            Aval Confirmado y Listo
                                        </h4>
                                        <p className="text-sm sm:text-base font-bold text-slate-600 leading-relaxed">
                                            Ya está todo completo con este aval y no es necesario realizar ninguna otra acción.
                                        </p>
                                    </div>

                                    {/* Botón para volver a la lista */}
                                    <div className="pt-4 max-w-sm mx-auto">
                                        <button
                                            type="button"
                                            onClick={exitToList}
                                            className="w-full py-4 bg-slate-900 hover:bg-slate-800 text-white rounded-2xl font-black uppercase text-xs sm:text-sm tracking-wider shadow-lg active:scale-95 transition-all"
                                        >
                                            Volver a la lista
                                        </button>
                                    </div>

                                    {/* Enlace para revisar datos */}
                                    <div className="text-center pt-2">
                                        <button
                                            type="button"
                                            onClick={() => setForceShowAvalInputs(true)}
                                            className="text-xs font-extrabold text-slate-400 hover:text-slate-700 underline uppercase tracking-wide transition-colors"
                                        >
                                            Revisar o modificar datos del aval
                                        </button>
                                    </div>
                                </div>
                            );
                        }

                        const routeBg = settings?.avalRouteBgUrl !== undefined ? settings.avalRouteBgUrl : '/route-map-visit.png';
                        const hasRouteBg = routeBg && routeBg !== 'none' && routeBg.trim() !== '';

                        if (isAllComplete && !forceShowAvalInputs) {
                            return (
                                <div className="space-y-6 animate-in fade-in duration-200">
                                    {/* Aval info chip */}
                                    <div className="text-center space-y-1">
                                        <span className="px-3.5 py-1.5 bg-blue-50 text-blue-900 border border-blue-200/80 rounded-full text-[11px] font-black uppercase tracking-wider inline-flex items-center gap-1.5 shadow-2xs">
                                            <span className="w-2 h-2 rounded-full bg-blue-600 animate-pulse"></span>
                                            Aval: {avalNameDisplay}
                                        </span>
                                        {avalAddressDisplay && (
                                            <p className="text-xs font-bold text-slate-500 uppercase max-w-sm mx-auto truncate" title={avalAddressDisplay}>
                                                📍 {avalAddressDisplay}
                                            </p>
                                        )}
                                    </div>

                                    {/* Tarjeta con mensaje y fondo discreto */}
                                    <div className="relative overflow-hidden rounded-3xl border border-slate-200/90 shadow-md bg-white p-6 sm:p-8 flex flex-col items-center justify-center text-center min-h-[220px]">
                                        {hasRouteBg && (
                                            <div className="absolute inset-0 z-0 pointer-events-none overflow-hidden select-none">
                                                <img
                                                    src={routeBg}
                                                    alt=""
                                                    className="w-full h-full object-cover object-center opacity-30 mix-blend-multiply"
                                                />
                                                <div className="absolute inset-0 bg-gradient-to-t from-white/95 via-white/80 to-white/90"></div>
                                            </div>
                                        )}
                                        <div className="relative z-10 max-w-sm mx-auto space-y-3">
                                            <div className="w-12 h-12 mx-auto rounded-2xl bg-blue-100/90 text-blue-800 flex items-center justify-center shadow-xs">
                                                <MapPin className="w-6 h-6 animate-bounce" />
                                            </div>
                                            <p className="text-sm sm:text-base font-extrabold text-slate-800 leading-relaxed">
                                                Acude a su domicilio y pulsa el botón para registrar tu presencia y confirmar la visita.
                                            </p>
                                        </div>
                                    </div>

                                    {/* Botón de Confirmar Visita: Grande, Azul Fuerte Elegante */}
                                    <button
                                        disabled={isUploading}
                                        onClick={handleAvalVisit}
                                        className="w-full py-5 sm:py-6 bg-gradient-to-r from-blue-900 via-blue-800 to-indigo-900 hover:from-blue-950 hover:to-indigo-950 text-white rounded-2xl font-black uppercase text-sm sm:text-base tracking-wider shadow-xl shadow-blue-900/30 flex items-center justify-center gap-3 active:scale-95 transition-all disabled:opacity-50"
                                    >
                                        {isUploading ? <Loader2 className="w-6 h-6 animate-spin" /> : <MapPin className="w-6 h-6" />}
                                        CONFIRMAR DOM. AVAL
                                    </button>

                                    {/* Enlace para modificar datos más visible y grande */}
                                    <div className="text-center pt-2">
                                        <button
                                            type="button"
                                            onClick={() => setForceShowAvalInputs(true)}
                                            className="text-xs sm:text-sm font-extrabold text-slate-500 hover:text-blue-800 underline uppercase tracking-wide transition-colors"
                                        >
                                            Modificar o revisar datos del aval
                                        </button>
                                    </div>
                                </div>
                            );
                        }

                        // Caso: Faltan datos (o el usuario activó "Modificar datos")
                        return (
                            <div className="space-y-6 animate-in fade-in duration-200">
                                <p className="text-xs text-slate-400 text-center font-bold uppercase">
                                    REGISTRANDO DOMICILIO PARA: <span className="text-blue-600 font-black">
                                        {avalNameDisplay}
                                    </span>
                                </p>

                                {!isAllComplete && (
                                    <div className="bg-amber-50 border border-amber-200 p-4 rounded-2xl flex items-start gap-3">
                                        <AlertTriangle className="w-5 h-5 text-amber-500 flex-shrink-0 mt-0.5" />
                                        <div>
                                            <p className="text-xs font-black text-amber-900 uppercase">Datos Pendientes del Aval</p>
                                            <p className="text-[10px] font-bold text-amber-700 mt-0.5">
                                                Falta completar los siguientes datos antes de confirmar la visita:
                                            </p>
                                            <ul className="mt-1 space-y-0.5 text-[9px] font-black text-amber-800 uppercase">
                                                {!hasFacadePhoto && <li>• Foto de Fachada del Aval</li>}
                                                {!hasGuaranteesList && <li>• Garantías del Aval (Mínimo: {minGAvalReq})</li>}
                                                {!hasGuarantorPersonPhoto && <li>• Foto del Aval (Persona)</li>}
                                            </ul>
                                        </div>
                                    </div>
                                )}

                                {forceShowAvalInputs && isAllComplete && (
                                    <div className="flex items-center justify-between bg-blue-50 border border-blue-200 p-3 rounded-2xl">
                                        <span className="text-[10px] font-black text-blue-900 uppercase">Modo Edición Activado</span>
                                        <button
                                            type="button"
                                            onClick={() => setForceShowAvalInputs(false)}
                                            className="px-3 py-1 bg-white border border-blue-200 rounded-xl text-[9px] font-black text-blue-700 uppercase"
                                        >
                                            Volver a Confirmar
                                        </button>
                                    </div>
                                )}

                                {/* SECCIÓN DE FOTOS: MUESTRA FOTOS EXISTENTES CON OPCIÓN DE CAMBIARLAS O CAPTURARLAS */}
                                <div className={`grid gap-3 ${(requireGuarantorPhoto && requireGuarantorFacade) ? 'grid-cols-2' : 'grid-cols-1'}`}>
                                    {/* FACHADA */}
                                    {requireGuarantorFacade && (
                                        <div className="space-y-1.5">
                                            <div className="flex justify-between items-center px-1">
                                                <span className="text-[9px] font-black text-slate-500 uppercase tracking-wider flex items-center gap-1">
                                                    <Home className="w-3 h-3 text-blue-500" /> Fachada
                                                </span>
                                                {currentFacadeImg && (
                                                    <span className="text-[8px] font-black text-emerald-600 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded flex items-center gap-0.5">
                                                        <CheckCircle className="w-2.5 h-2.5" /> Registrada
                                                    </span>
                                                )}
                                            </div>

                                            {currentFacadeImg ? (
                                                <div className="relative rounded-2xl overflow-hidden border border-slate-200 bg-slate-50 shadow-xs">
                                                    <img src={currentFacadeImg} alt="Fachada Aval" className="h-32 w-full object-cover" />
                                                    <label className="absolute bottom-2 right-2 px-2.5 py-1 bg-white/95 hover:bg-white text-blue-700 rounded-xl text-[9px] font-black uppercase shadow-md border border-blue-100 cursor-pointer flex items-center gap-1 active:scale-95 transition-all">
                                                        <Camera className="w-3 h-3 text-blue-600" /> Cambiar
                                                        <input
                                                            type="file"
                                                            accept="image/*"
                                                            capture="environment"
                                                            className="hidden"
                                                            onChange={(e) => {
                                                                const file = e.target.files?.[0];
                                                                if (file) {
                                                                    setFacadeFile(file);
                                                                    const previewUrl = URL.createObjectURL(file);
                                                                    setFacadePreview(previewUrl);
                                                                    setAvalFacadePreview(previewUrl);
                                                                }
                                                            }}
                                                        />
                                                    </label>
                                                </div>
                                            ) : (
                                                <label className="border-2 border-dashed rounded-2xl p-4 text-center border-slate-300 hover:border-blue-400 bg-slate-50/60 hover:bg-blue-50/30 cursor-pointer transition-all block">
                                                    <Camera className="w-7 h-7 text-blue-500 mx-auto mb-1 opacity-80" />
                                                    <p className="text-[8.5px] font-black text-slate-500 uppercase tracking-wider">Tomar Fachada</p>
                                                    <input
                                                        type="file"
                                                        accept="image/*"
                                                        capture="environment"
                                                        className="hidden"
                                                        onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setFacadeFile(file);
                                                                const previewUrl = URL.createObjectURL(file);
                                                                setFacadePreview(previewUrl);
                                                                setAvalFacadePreview(previewUrl);
                              }
                                                        }}
                                                    />
                                                </label>
                                            )}
                                        </div>
                                    )}

                                    {/* FOTO AVAL PERSONA */}
                                    {requireGuarantorPhoto && (
                                        <div className="space-y-1.5">
                                            <div className="flex justify-between items-center px-1">
                                                <span className="text-[9px] font-black text-slate-500 uppercase tracking-wider flex items-center gap-1">
                                                    <User className="w-3 h-3 text-blue-500" /> Foto Aval
                                                </span>
                                                {currentPhotoImg && (
                                                    <span className="text-[8px] font-black text-emerald-600 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded flex items-center gap-0.5">
                                                        <CheckCircle className="w-2.5 h-2.5" /> Registrada
                                                    </span>
                                                )}
                                            </div>

                                            {currentPhotoImg ? (
                                                <div className="relative rounded-2xl overflow-hidden border border-slate-200 bg-slate-50 shadow-xs">
                                                    <img src={currentPhotoImg} alt="Foto Aval Persona" className="h-32 w-full object-cover" />
                                                    <label className="absolute bottom-2 right-2 px-2.5 py-1 bg-white/95 hover:bg-white text-blue-700 rounded-xl text-[9px] font-black uppercase shadow-md border border-blue-100 cursor-pointer flex items-center gap-1 active:scale-95 transition-all">
                                                        <Camera className="w-3 h-3 text-blue-600" /> Cambiar
                                                        <input
                                                            type="file"
                                                            accept="image/*"
                                                            capture="environment"
                                                            className="hidden"
                                                            onChange={(e) => {
                                                                const file = e.target.files?.[0];
                                                                if (file) {
                                                                    setAvalPhotoFile(file);
                                                                    const previewUrl = URL.createObjectURL(file);
                                                                    setAvalPhotoPreview(previewUrl);
                                                                }
                                                            }}
                                                        />
                                                    </label>
                                                </div>
                                            ) : (
                                                <label className="border-2 border-dashed rounded-2xl p-4 text-center border-slate-300 hover:border-blue-400 bg-slate-50/60 hover:bg-blue-50/30 cursor-pointer transition-all block">
                                                    <User className="w-7 h-7 text-blue-500 mx-auto mb-1 opacity-80" />
                                                    <p className="text-[8.5px] font-black text-slate-500 uppercase tracking-wider">Tomar Foto Aval</p>
                                                    <input
                                                        type="file"
                                                        accept="image/*"
                                                        capture="environment"
                                                        className="hidden"
                                                        onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setAvalPhotoFile(file);
                                                                const previewUrl = URL.createObjectURL(file);
                                                                setAvalPhotoPreview(previewUrl);
                                                            }
                                                        }}
                                                    />
                                                </label>
                                            )}
                                        </div>
                                    )}
                                </div>

                                {/* SECCIÓN DE GARANTÍAS: MUESTRA TODAS LAS GARANTÍAS REGISTRADAS */}
                                <div className="space-y-4 bg-slate-50 p-5 rounded-3xl border border-slate-100 animate-in slide-in-from-top-4">
                                    <div className="flex items-center justify-between border-b border-slate-200/80 pb-2">
                                        <div className="flex items-center gap-2">
                                            <ShieldCheck className="w-4 h-4 text-blue-600" />
                                            <h4 className="text-[10px] font-black text-slate-700 uppercase tracking-widest">
                                                Garantías Registradas ({avalGuarantees.length})
                                            </h4>
                                        </div>
                                        <span className={`text-[9px] font-black px-2 py-0.5 rounded-full ${avalGuarantees.length >= minGAvalReq ? 'bg-emerald-100 text-emerald-700 border border-emerald-200' : 'bg-amber-100 text-amber-700 border border-amber-200'}`}>
                                            MÍNIMO: {minGAvalReq}
                                        </span>
                                    </div>

                                    {/* Lista visible de garantías ya registradas */}
                                    <div className="space-y-2">
                                        {avalGuarantees.length === 0 ? (
                                            <p className="text-[10px] font-bold text-slate-400 italic text-center py-2 bg-white rounded-xl border border-dashed border-slate-200">
                                                Sin garantías registradas aún
                                            </p>
                                        ) : (
                                            avalGuarantees.map((g, i) => (
                                                <div key={i} className="bg-white p-3 rounded-xl border border-slate-200 shadow-2xs flex justify-between items-center">
                                                    <div className="flex items-center gap-2.5 overflow-hidden">
                                                        <div className="w-2 h-2 rounded-full bg-emerald-500 flex-shrink-0"></div>
                                                        <span className="text-xs font-black text-slate-800 uppercase truncate">
                                                            {typeof g === 'string' ? g : g.description}
                                                        </span>
                                                    </div>
                                                    <button
                                                        type="button"
                                                        onClick={() => setAvalGuarantees(avalGuarantees.filter((_, idx) => idx !== i))}
                                                        className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded-lg transition-colors"
                                                        title="Eliminar garantía"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>

                                    {/* Agregar nueva garantía */}
                                    <div className="flex gap-2 pt-1">
                                        <input
                                            type="text"
                                            value={newAvalGuarantee}
                                            onChange={e => setNewAvalGuarantee(e.target.value.toUpperCase())}
                                            onKeyDown={(e) => e.key === 'Enter' && handleAddAvalGuarantee()}
                                            className="flex-1 p-3 border border-slate-200 rounded-xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase text-xs"
                                            placeholder="Agregar otra garantía (Ej: Moto, TV)"
                                        />
                                        <button
                                            type="button"
                                            onClick={handleAddAvalGuarantee}
                                            className="px-4 py-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-black uppercase text-xs tracking-wider shadow-sm flex items-center gap-1 active:scale-95 transition-all flex-shrink-0"
                                        >
                                            <Plus className="w-4 h-4" />
                                        </button>
                                    </div>
                                </div>

                                <button
                                    disabled={isUploading}
                                    onClick={handleAvalVisit}
                                    className="w-full py-5 sm:py-6 bg-gradient-to-r from-blue-900 via-blue-800 to-indigo-900 hover:from-blue-950 hover:to-indigo-950 text-white rounded-2xl font-black uppercase text-sm sm:text-base tracking-wider shadow-xl shadow-blue-900/30 flex items-center justify-center gap-3 disabled:opacity-50 transition-all active:scale-95"
                                >
                                    {isUploading ? <Loader2 className="w-6 h-6 animate-spin" /> : isAlreadyConfirmed ? <CheckCircle className="w-6 h-6" /> : <MapPin className="w-6 h-6" />}
                                    {isAlreadyConfirmed ? 'GUARDAR DATOS DEL AVAL' : 'CONFIRMAR DOM. AVAL'}
                                </button>
                            </div>
                        );
                    })()}
                </div>
            )}

            {view === 'scan' && scanStatus === 'found_new' && (
                <div className="p-6 bg-white rounded-3xl shadow-xl border border-slate-100 space-y-8 animate-in slide-in-from-right-4">
                    <div className="flex justify-between items-center border-b pb-6">
                        <button onClick={exitToList} className="p-2 bg-slate-100 rounded-full"><X className="w-5 h-5" /></button>
                        <div className="text-center">
                            <h3 className="text-xl font-black text-indigo-900 uppercase">Nuevo Cliente</h3>
                            <div className="bg-indigo-50 inline-flex items-center gap-2 px-4 py-1.5 rounded-full mt-3">
                                <QrCode className="w-3 h-3 text-indigo-600" />
                                <span className="text-[11px] font-black text-indigo-600 font-mono tracking-tighter uppercase">{scannedCode}</span>
                            </div>
                        </div>
                        <div className="w-9"></div>
                    </div>

                    <div className="space-y-8">
                        <div className="flex flex-col gap-4">
                            <button
                                onClick={() => {
                                    const nextVal = !isRenewalMode;
                                    setIsRenewalMode(nextVal);
                                    if (!nextVal) {
                                        setRenewalSourceClientId(null);
                                    }
                                }}
                                className={`w-full py-3 rounded-2xl font-black uppercase text-[10px] tracking-widest transition-all flex items-center justify-center gap-2 border-2 ${isRenewalMode ? 'bg-amber-100 border-amber-500 text-amber-700' : 'bg-slate-50 border-slate-200 text-slate-500'}`}
                            >
                                <RefreshCw className={`w-4 h-4 ${isRenewalMode ? 'animate-spin' : ''}`} />
                                {isRenewalMode ? 'Modo Renovación Activo' : '¿Es una Renovación?'}
                            </button>

                            {isRenewalMode && (
                                <div className="space-y-3 animate-in fade-in slide-in-from-top-2">
                                    <div className="relative">
                                        <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                        <input
                                            type="text"
                                            value={clientSearchQuery}
                                            onChange={(e) => setClientSearchQuery(e.target.value)}
                                            placeholder="Buscar cliente por nombre..."
                                            className="w-full pl-11 pr-4 py-3 bg-slate-50 border border-slate-200 rounded-2xl font-bold text-slate-900 placeholder-slate-400 focus:ring-2 focus:ring-amber-500 outline-none uppercase text-xs"
                                        />
                                    </div>
                                    {clientSearchQuery.trim().length > 2 && (() => {
                                        const normQ = normalizePersonName(clientSearchQuery);
                                        const upperQ = clientSearchQuery.trim().toUpperCase();
                                        const digitsQ = clientSearchQuery.replace(/\D/g, '');
                                        const renewalMatches = financieraClients.filter(c =>
                                            normalizePersonName(c.name).includes(normQ) ||
                                            c.id.toUpperCase().includes(upperQ) ||
                                            (digitsQ.length >= 4 && (c.cellphone || '').replace(/\D/g, '').includes(digitsQ))
                                        );
                                        return (
                                        <div className="max-h-48 overflow-y-auto border border-slate-100 rounded-2xl bg-white shadow-sm divide-y divide-slate-50">
                                            {renewalMatches
                                                .slice(0, 8)
                                                .map(c => (
                                                    <button
                                                        key={c.id}
                                                        onClick={() => handleSelectRenewalClient(c)}
                                                        className="w-full p-3 text-left hover:bg-slate-50 transition-colors flex items-center gap-3"
                                                    >
                                                        {c.clientPhotoUrl ? (
                                                            <div className="w-10 h-10 rounded-lg overflow-hidden border border-slate-100 flex-shrink-0 shadow-sm">
                                                                <CachedImage src={c.clientPhotoUrl} className="w-full h-full object-cover" />
                                                            </div>
                                                        ) : (
                                                            <div className="w-10 h-10 rounded-lg bg-slate-100 flex items-center justify-center text-slate-400 flex-shrink-0">
                                                                <User className="w-5 h-5" />
                                                            </div>
                                                        )}
                                                        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
                                                            <div className="flex items-center justify-between gap-2">
                                                                <span className="text-[11px] font-black text-slate-800 uppercase truncate">{c.name}</span>
                                                                <div className="flex-shrink-0 flex items-center gap-1 bg-indigo-50 text-indigo-600 px-2 py-0.5 rounded-full border border-indigo-100">
                                                                    <UserCheck className="w-2.5 h-2.5" />
                                                                    <span className="text-[8px] font-black uppercase whitespace-nowrap">
                                                                        {supervisorsById.get(c.supervisorId)?.name || 'S/S'}
                                                                    </span>
                                                                </div>
                                                            </div>
                                                            <span className="text-[9px] font-bold text-slate-500 uppercase leading-tight truncate">{c.address}</span>
                                                            <span className="text-[9px] font-bold text-indigo-600 flex items-center gap-1">
                                                                <Phone className="w-2.5 h-2.5" /> {c.cellphone}
                                                            </span>
                                                        </div>
                                                    </button>
                                                ))
                                            }
                                            {renewalMatches.length === 0 && (
                                                isSearchingServer ? (
                                                    <div className="p-4 text-center flex flex-col items-center gap-1.5">
                                                        <Loader2 className="w-4 h-4 text-amber-600 animate-spin" />
                                                        <p className="text-[10px] font-bold text-amber-700 uppercase">Buscando en el servidor...</p>
                                                    </div>
                                                ) : (
                                                    <div className="p-4 text-center space-y-2">
                                                        <p className="text-[10px] font-bold text-slate-400 uppercase">{renewalSearchStatus || 'No se encontraron coincidencias locales'}</p>
                                                        {onSearchClientsByName && (
                                                            <button
                                                                type="button"
                                                                disabled={isSearchingServer}
                                                                onClick={async () => {
                                                                    autoSearchedRenewalTermRef.current = clientSearchQuery.trim().toUpperCase();
                                                                    setIsSearchingServer(true);
                                                                    setRenewalSearchStatus(null);
                                                                    try {
                                                                        const found = await onSearchClientsByName(clientSearchQuery.trim(), supervisor.financieraId);
                                                                        if (found.length === 0) setRenewalSearchStatus('Sin coincidencias en el servidor.');
                                                                    } finally {
                                                                        setIsSearchingServer(false);
                                                                    }
                                                                }}
                                                                className="px-3 py-1.5 bg-amber-100 text-amber-800 rounded-xl text-[9px] font-black uppercase inline-flex items-center gap-1"
                                                            >
                                                                <Search className="w-3 h-3" />
                                                                Reintentar en servidor
                                                            </button>
                                                        )}
                                                    </div>
                                                )
                                            )}
                                        </div>
                                        );
                                    })()}
                                </div>
                            )}
                        </div>

                        {/* SECCIÓN CLIENTE */}
                        <div className="space-y-6 bg-gradient-to-br from-indigo-50/70 via-purple-50/40 to-pink-50/30 p-6 rounded-[2rem] border border-indigo-200/80 shadow-sm animate-in zoom-in-95">
                            <h3 className="text-sm font-black text-indigo-900 uppercase tracking-wider flex items-center justify-between w-full">
                                <span className="flex items-center gap-2">
                                    <User className="w-4 h-4 text-indigo-600" /> DATOS DEL CLIENTE
                                </span>
                                {(() => {
                                    const pct = getClientFormProgress();
                                    const styles = getProgressStyles(pct);
                                    return (
                                        <span className={`flex items-center gap-2 border px-2 py-0.5 rounded-full text-[8.5px] font-black transition-colors ${styles.pill}`}>
                                            <span className={`w-20 h-1 rounded-full overflow-hidden block ${styles.barBg}`}>
                                                <span className={`h-full block transition-all duration-300 ${styles.barFill}`} style={{ width: `${pct}%` }}></span>
                                            </span>
                                            {pct}%
                                        </span>
                                    );
                                })()}
                            </h3>

                            <div className="space-y-4">
                                <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-indigo-500 pl-3">Datos Generales</h4>
                                <div className="space-y-3">
                                    <div className="relative">
                                        <input
                                            type="text"
                                            value={clientName}
                                            onChange={e => {
                                                const val = removeAccents(e.target.value).toUpperCase();
                                                setClientName(val);
                                                setShowClientSuggestions(true);
                                            }}
                                            onFocus={() => setShowClientSuggestions(true)}
                                            disabled={isRenewalMode && !!clientName}
                                            className={`w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow uppercase ${isRenewalMode && clientName ? 'opacity-60 bg-slate-50 cursor-not-allowed' : ''}`}
                                            placeholder="Nombre completo"
                                        />
                                        {isRenewalMode && clientName && (
                                            <div className="absolute right-4 top-1/2 -translate-y-1/2">
                                                <Lock className="w-4 h-4 text-slate-400" />
                                            </div>
                                        )}

                                        {/* DROPDOWN DE COINCIDENCIAS PARA CLIENTE */}
                                        {showClientSuggestions && clientSuggestions.length > 0 && (
                                            <div className="absolute z-[60] left-0 right-0 top-full mt-1 bg-white border border-indigo-100 rounded-2xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                                                <div className="bg-gradient-to-r from-indigo-50 to-purple-50 px-4 py-2 border-b border-indigo-100 flex items-center justify-between">
                                                    <span className="text-[10px] font-black text-indigo-900 uppercase tracking-wider flex items-center gap-1.5">
                                                        <User className="w-3 h-3 text-indigo-600" /> Coincidencias de Clientes ({clientSuggestions.length})
                                                    </span>
                                                    <div className="flex items-center gap-2">
                                                        <button
                                                            type="button"
                                                            onClick={() => setFullScreenCoincidences('client')}
                                                            className="px-2 py-0.5 bg-indigo-100/80 hover:bg-indigo-200 text-indigo-700 rounded-lg transition-colors flex items-center gap-1 text-[9px] font-black uppercase shadow-2xs"
                                                            title="Pantalla Completa"
                                                        >
                                                            <Maximize2 className="w-3 h-3" />
                                                            <span>Ampliar</span>
                                                        </button>
                                                        <button
                                                            type="button"
                                                            onClick={() => setShowClientSuggestions(false)}
                                                            className="text-[9px] font-bold text-slate-400 hover:text-slate-600 uppercase"
                                                        >
                                                            Cerrar
                                                        </button>
                                                    </div>
                                                </div>
                                                <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 bg-slate-50/50 p-1.5 space-y-1">
                                                    {clientSuggestions.slice(0, 5).map((c) => {
                                                        const normTyped = removeAccents(clientName.trim().toUpperCase());
                                                        const normName = removeAccents(c.name.trim().toUpperCase());
                                                        const isExact = normName === normTyped;

                                                        return (
                                                            <div
                                                                key={c.id}
                                                                className="p-3 bg-white rounded-xl shadow-2xs hover:bg-indigo-50/40 transition-colors flex flex-col gap-2 border border-slate-100"
                                                            >
                                                                {/* Nombre Completo */}
                                                                <div className="flex items-start gap-2.5">
                                                                    <div className="w-7 h-7 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center font-black text-xs flex-shrink-0 mt-0.5 shadow-2xs">
                                                                        {c.name.charAt(0)}
                                                                    </div>
                                                                    <div className="min-w-0 flex-1">
                                                                        <p className="font-black text-slate-900 text-xs uppercase leading-snug break-words whitespace-normal tracking-tight">
                                                                            {c.name}
                                                                        </p>
                                                                        {isExact && (
                                                                            <span className="inline-block mt-0.5 bg-amber-100 text-amber-800 text-[8.5px] px-2 py-0.5 rounded-full font-black uppercase">
                                                                                Coincidencia Exacta
                                                                            </span>
                                                                        )}
                                                                    </div>
                                                                </div>

                                                                {/* Domicilio, Celular, Supervisora */}
                                                                <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100/80 text-[10px] space-y-1 text-slate-600">
                                                                    <div className="flex items-center gap-1.5">
                                                                        <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                        <span className="font-semibold text-slate-500 uppercase">Dom:</span>
                                                                        <span className="font-bold text-slate-800 uppercase break-words flex-1">{c.address || 'Sin domicilio'}</span>
                                                                    </div>
                                                                    <div className="grid grid-cols-2 gap-2 pt-0.5">
                                                                        <div className="flex items-center gap-1.5">
                                                                            <Smartphone className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                            <span className="font-semibold text-slate-500 uppercase">Cel:</span>
                                                                            <span className="font-bold text-slate-800 font-mono">{c.cellphone || 'Sin celular'}</span>
                                                                        </div>
                                                                        <div className="flex items-center gap-1.5">
                                                                            <User className="w-3 h-3 text-indigo-500 flex-shrink-0" />
                                                                            <span className="font-semibold text-slate-500 uppercase">Sup:</span>
                                                                            <span className="font-black text-indigo-700 uppercase truncate">{c.supervisorName}</span>
                                                                        </div>
                                                                    </div>
                                                                </div>

                                                                {/* Botón Acción Renovación */}
                                                                <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-100/80">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setShowClientSuggestions(false);
                                                                            handleSelectRenewalClient(c);
                                                                        }}
                                                                        className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-black text-[10px] uppercase transition-colors shadow-xs flex items-center justify-center gap-1.5 active:scale-98"
                                                                    >
                                                                        <RefreshCw className="w-3.5 h-3.5" />
                                                                        Hacer Renovación con este Cliente
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        );
                                                    })}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                    <input type="text" value={clientAddress} onChange={e => setClientAddress(removeAccents(e.target.value).toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow uppercase" placeholder="Domicilio" />
                                    <div className="grid grid-cols-2 gap-3">
                                        <input type="number" inputMode="numeric" value={creditAmount} onChange={e => setCreditAmount(e.target.value)} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow" placeholder="Monto $" />
                                        <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={cellphone} onChange={e => setCellphone(e.target.value.replace(/\D/g, ''))} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow" placeholder="Celular" />
                                    </div>
                                </div>
                            </div>

                            <div className="space-y-3">
                                <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-green-500 pl-3 flex items-center gap-2">
                                    <Package className="w-4 h-4 text-green-500" /> GARANTIAS DEL CLIENTE ({guarantees.length})
                                </h4>
                                <div className="flex flex-col gap-3">
                                    <input
                                        type="text"
                                        value={newGuarantee}
                                        onChange={e => setNewGuarantee(e.target.value.toUpperCase())}
                                        onKeyDown={(e) => e.key === 'Enter' && handleAddGuarantee()}
                                        className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-green-500 outline-none transition-shadow uppercase text-sm"
                                        placeholder="Ej: TV Samsung 50 pulgadas"
                                    />
                                    <button
                                        onClick={handleAddGuarantee}
                                        className="w-full py-3 bg-green-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-green-700 active:scale-95 transition-all"
                                    >
                                        <Plus className="w-4 h-4" /> Agregar Artículo
                                    </button>
                                </div>
                                <div className="space-y-2 mt-2">
                                    {guarantees.length === 0 ? (
                                        <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                    ) : (
                                        guarantees.map((g, i) => (
                                            <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                <button onClick={() => setGuarantees(guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                            </div>
                                        ))
                                    )}
                                </div>
                            </div>

                            {(requireFacade || requireClientPhoto) && (
                                <div className="space-y-3">
                                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-indigo-500 pl-3">FOTOGRAFIAS DEL CLIENTE</h4>
                                    <div className="grid grid-cols-2 gap-3">
                                        {requireFacade && (
                                            <div className="space-y-2">
                                                <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Fachada Cliente</label>
                                                <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => fileInputRef.current?.click()}>
                                                    {facadePreview ? <img src={facadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-indigo-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                </div>
                                            </div>
                                        )}
                                        {requireClientPhoto && (
                                            <div className="space-y-2">
                                                <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Foto Cliente</label>
                                                <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => clientPhotoInputRef.current?.click()}>
                                                    {clientPhotoPreview ? <img src={clientPhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-indigo-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                </div>
                                            </div>
                                        )}
                                    </div>
                                </div>
                            )}

                            <div className="space-y-3">
                                <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-amber-500 pl-3 flex items-center gap-2">
                                    <MessageSquare className="w-4 h-4 text-amber-500" /> Comentarios Extras (Opcional)
                                </h4>
                                <textarea
                                    value={clientComments}
                                    onChange={e => setClientComments(e.target.value.toUpperCase())}
                                    className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-amber-500 outline-none transition-shadow uppercase text-sm min-h-[80px]"
                                    placeholder="Ej: Trabaja en la zapatería del centro, portón café..."
                                />
                            </div>
                        </div>

                        {/* SECCIÓN AVAL */}
                        <div className="space-y-6 bg-gradient-to-br from-blue-50/70 via-sky-50/40 to-indigo-50/30 p-6 rounded-[2rem] border border-blue-200/80 shadow-sm animate-in zoom-in-95">
                            <h3 className="text-sm font-black text-blue-900 uppercase tracking-wider flex items-center justify-between w-full">
                                <span className="flex items-center gap-2">
                                    <User className="w-4 h-4 text-blue-600" /> DATOS DEL AVAL
                                </span>
                                {(() => {
                                    const pct = getAvalFormProgress();
                                    const styles = getProgressStyles(pct);
                                    return (
                                        <span className={`flex items-center gap-2 border px-2 py-0.5 rounded-full text-[8.5px] font-black transition-colors ${styles.pill}`}>
                                            <span className={`w-20 h-1 rounded-full overflow-hidden block ${styles.barBg}`}>
                                                <span className={`h-full block transition-all duration-300 ${styles.barFill}`} style={{ width: `${pct}%` }}></span>
                                            </span>
                                            {pct}%
                                        </span>
                                    );
                                })()}
                            </h3>

                            {/* AVAL 1 */}
                            <div className="space-y-4 bg-white p-5 rounded-3xl border border-blue-100">
                                <div className="flex items-center justify-between">
                                    <p className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Aval Principal</p>
                                    <label className="flex items-center gap-2 cursor-pointer group">
                                        <input
                                            type="checkbox"
                                            checked={aval1IsClient}
                                            onChange={e => {
                                                setAval1IsClient(e.target.checked);
                                                if (!e.target.checked) setAval1SelectedClient(null);
                                            }}
                                            className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300"
                                        />
                                        <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest group-hover:text-blue-600 transition-colors">¿Es cliente?</span>
                                    </label>
                                </div>

                                {aval1IsClient && (
                                    <div className="space-y-2 animate-in fade-in zoom-in-95 duration-200">
                                        <div className="relative">
                                            <input
                                                type="text"
                                                value={aval1Search}
                                                onChange={e => setAval1Search(e.target.value)}
                                                className="w-full p-4 pl-10 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-slate-50 placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none"
                                                placeholder="Buscar cliente o aval..."
                                            />
                                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                        </div>
                                        {aval1Search.length > 0 && (
                                            <div className="max-h-[150px] overflow-y-auto border border-slate-100 rounded-2xl bg-white shadow-xl divide-y divide-slate-50 scrollbar-hide z-[10]">
                                                {financieraGuarantorCandidates
                                                    .filter(c => c.name.toUpperCase().includes(aval1Search.toUpperCase()))
                                                    .map((c, idx) => (
                                                        <button
                                                            key={idx}
                                                            type="button"
                                                            onClick={() => {
                                                                setAval1SelectedClient({ id: 'AUTO', name: c.name, address: c.address, cellphone: c.cellphone, facadeUrl: c.facadeUrl, clientPhotoUrl: c.photoUrl } as any);
                                                                setAvalName(c.name);
                                                                setAvalAddress(c.address || '');
                                                                setAvalCellphone(c.cellphone || '');
                                                                if (c.facadeUrl) setAvalFacadePreview(c.facadeUrl);
                                                                if (c.photoUrl) setAvalPhotoPreview(c.photoUrl);
                                                                setAval1Search('');
                                                            }}
                                                            className="w-full p-3 text-left hover:bg-blue-50 transition-colors flex items-center justify-between group"
                                                        >
                                                            <div className="flex flex-col">
                                                                <span className="font-black text-slate-800 text-[10px] uppercase">{c.name}</span>
                                                                <span className="text-[8px] text-slate-400 font-mono">{c.cellphone}</span>
                                                            </div>
                                                            <UserCheck className="w-4 h-4 text-slate-300 group-hover:text-blue-500 transition-colors" />
                                                        </button>
                                                    ))}
                                            </div>
                                        )}
                                    </div>
                                )}

                                <div className="relative">
                                    <input
                                        type="text"
                                        value={avalName}
                                        onChange={e => {
                                            const val = removeAccents(e.target.value).toUpperCase();
                                            setAvalName(val);
                                            if (aval1IsClient) setAval1IsClient(false);
                                            setIgnoredAvalNames([]);
                                            setShowAvalSuggestions(true);
                                        }}
                                        onFocus={() => setShowAvalSuggestions(true)}
                                        className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase"
                                        placeholder="Nombre completo"
                                    />

                                    {/* DROPDOWN DE COINCIDENCIAS PARA AVAL */}
                                    {showAvalSuggestions && avalSuggestions.length > 0 && (
                                        <div className="absolute z-[60] left-0 right-0 top-full mt-1 bg-white border border-blue-100 rounded-2xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                                            <div className="bg-gradient-to-r from-blue-50 to-indigo-50 px-4 py-2 border-b border-blue-100 flex items-center justify-between">
                                                <span className="text-[10px] font-black text-blue-900 uppercase tracking-wider flex items-center gap-1.5">
                                                    <UserCheck className="w-3 h-3 text-blue-600" /> Coincidencias de Avales ({avalSuggestions.length})
                                                </span>
                                                <div className="flex items-center gap-2">
                                                    <button
                                                        type="button"
                                                        onClick={() => setFullScreenCoincidences('aval')}
                                                        className="px-2 py-0.5 bg-blue-100/80 hover:bg-blue-200 text-blue-700 rounded-lg transition-colors flex items-center gap-1 text-[9px] font-black uppercase shadow-2xs"
                                                        title="Pantalla Completa"
                                                    >
                                                        <Maximize2 className="w-3 h-3" />
                                                        <span>Ampliar</span>
                                                    </button>
                                                    <button
                                                        type="button"
                                                        onClick={() => setShowAvalSuggestions(false)}
                                                        className="text-[9px] font-bold text-slate-400 hover:text-slate-600 uppercase"
                                                    >
                                                        Cerrar
                                                    </button>
                                                </div>
                                            </div>
                                            <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 bg-slate-50/50 p-1.5 space-y-1">
                                                {avalSuggestions.slice(0, 5).map((c) => (
                                                    <div
                                                        key={c.id}
                                                        className="p-3 bg-white rounded-xl shadow-2xs hover:bg-blue-50/40 transition-colors flex flex-col gap-2 border border-slate-100"
                                                    >
                                                        {/* Nombre del Aval */}
                                                        <div className="flex items-start gap-2.5">
                                                            <div className="w-7 h-7 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-black text-xs flex-shrink-0 mt-0.5 shadow-2xs">
                                                                {c.name.charAt(0)}
                                                            </div>
                                                            <div className="min-w-0 flex-1">
                                                                <p className="font-black text-slate-900 text-xs uppercase leading-snug break-words whitespace-normal tracking-tight">
                                                                    {c.name}
                                                                </p>
                                                                <span className="inline-block mt-0.5 text-[8.5px] font-extrabold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full uppercase border border-blue-100">
                                                                    Aval Registrado
                                                                </span>
                                                            </div>
                                                        </div>

                                                        {/* Domicilio del Aval, Celular del Aval, Supervisora */}
                                                        <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100/80 text-[10px] space-y-1 text-slate-600">
                                                            <div className="flex items-center gap-1.5">
                                                                <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                <span className="font-semibold text-slate-500 uppercase">Dom:</span>
                                                                <span className="font-bold text-slate-800 uppercase break-words flex-1">{c.address || 'Sin domicilio'}</span>
                                                            </div>
                                                            <div className="grid grid-cols-2 gap-2 pt-0.5">
                                                                <div className="flex items-center gap-1.5">
                                                                    <Smartphone className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                    <span className="font-semibold text-slate-500 uppercase">Cel:</span>
                                                                    <span className="font-bold text-slate-800 font-mono">{c.cellphone || 'Sin celular'}</span>
                                                                </div>
                                                                <div className="flex items-center gap-1.5">
                                                                    <User className="w-3 h-3 text-blue-500 flex-shrink-0" />
                                                                    <span className="font-semibold text-slate-500 uppercase">Sup:</span>
                                                                    <span className="font-black text-blue-700 uppercase truncate">{c.supervisorName}</span>
                                                                </div>
                                                            </div>
                                                        </div>

                                                        {/* Botón */}
                                                        <div className="flex items-center justify-end pt-1 border-t border-slate-100/80">
                                                            <button
                                                                type="button"
                                                                onClick={() => handleSelectAvalCandidate(c.sourceClient, c.name, c.address, c.cellphone, c.facadeUrl, c.photoUrl)}
                                                                className="w-full sm:w-auto px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-black text-[10px] uppercase transition-colors shadow-xs text-center"
                                                            >
                                                                Usar este Aval
                                                            </button>
                                                        </div>
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    )}
                                </div>
                                <input type="text" value={avalAddress} onChange={e => { setAvalAddress(removeAccents(e.target.value).toUpperCase()); if (aval1IsClient) setAval1IsClient(false); }} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={avalCellphone} onChange={e => { setAvalCellphone(e.target.value.replace(/\D/g, '')); if (aval1IsClient) setAval1IsClient(false); }} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                {/* Garantías del Aval 1 */}
                                <div className="space-y-3 pt-2 border-t border-slate-100">
                                    <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval</p>
                                    <div className="flex flex-col gap-3">
                                        <input
                                            type="text"
                                            value={newAval1Guarantee}
                                            onChange={e => setNewAval1Guarantee(e.target.value.toUpperCase())}
                                            onKeyDown={(e) => e.key === 'Enter' && handleAddAval1Guarantee()}
                                            className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                            placeholder="Ej: Moto Italika 125cc"
                                        />
                                        <button
                                            onClick={handleAddAval1Guarantee}
                                            className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all"
                                        >
                                            <Plus className="w-4 h-4" /> Agregar Artículo
                                        </button>
                                    </div>
                                    <div className="space-y-2 mt-2">
                                        {aval1Guarantees.length === 0 ? (
                                            <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                        ) : (
                                            aval1Guarantees.map((g, i) => (
                                                <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                    <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                    <button onClick={() => setAval1Guarantees(aval1Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>

                                {/* FOTOGRAFÍAS DEL PRIMER AVAL */}
                                {(requireGuarantorFacade || requireGuarantorPhoto) && (
                                    <div className="space-y-3 pt-3 border-t border-slate-100">
                                        <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">{requiredAvales > 1 ? 'Fotografías del Primer Aval' : 'Fotografías del Aval'}</h4>
                                        <div className="grid grid-cols-2 gap-3">
                                            {requireGuarantorFacade && (
                                                <div className="space-y-2">
                                                    <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Fachada Aval 1</label>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantorFacadeInputRef.current?.click()}>
                                                        {avalFacadePreview ? <img src={avalFacadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                    </div>
                                                </div>
                                            )}
                                            {requireGuarantorPhoto && (
                                                <div className="space-y-2">
                                                    <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Foto Aval 1 (Opcional)</label>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantorPhotoInputRef.current?.click()}>
                                                        {avalPhotoPreview ? <img src={avalPhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>

                            {/* AVAL 2 */}
                            {requiredAvales >= 2 && (
                                <div className="space-y-4 bg-white p-5 rounded-3xl border border-blue-100">
                                    <div className="flex items-center justify-between">
                                        <p className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Segundo Aval (Requerido)</p>
                                        <label className="flex items-center gap-2 cursor-pointer group">
                                            <input
                                                type="checkbox"
                                                checked={aval2IsClient}
                                                onChange={e => {
                                                    setAval2IsClient(e.target.checked);
                                                    if (!e.target.checked) setAval2SelectedClient(null);
                                                }}
                                                className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300"
                                            />
                                            <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest group-hover:text-blue-600 transition-colors">¿Es cliente?</span>
                                        </label>
                                    </div>

                                    {aval2IsClient && (
                                        <div className="space-y-2 animate-in fade-in zoom-in-95 duration-200">
                                            <div className="relative">
                                                <input
                                                    type="text"
                                                    value={aval2Search}
                                                    onChange={e => setAval2Search(e.target.value)}
                                                    className="w-full p-4 pl-10 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-slate-50 placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none"
                                                    placeholder="Buscar cliente o aval..."
                                                />
                                                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                            </div>
                                            {aval2Search.length > 0 && (
                                                <div className="max-h-[150px] overflow-y-auto border border-slate-100 rounded-2xl bg-white shadow-xl divide-y divide-slate-50 scrollbar-hide z-[10]">
                                                    {financieraGuarantorCandidates
                                                        .filter(c => c.name.toUpperCase().includes(aval2Search.toUpperCase()))
                                                        .map((c, idx) => (
                                                            <button
                                                                key={idx}
                                                                type="button"
                                                                onClick={() => {
                                                                    setAval2SelectedClient({ id: 'AUTO', name: c.name, address: c.address, cellphone: c.cellphone, facadeUrl: c.facadeUrl, clientPhotoUrl: c.photoUrl } as any);
                                                                    setAval2Name(c.name);
                                                                    setAval2Address(c.address || '');
                                                                    setAval2Cellphone(c.cellphone || '');
                                                                    if (c.facadeUrl) setAval2FacadePreview(c.facadeUrl);
                                                                    if (c.photoUrl) setAval2PhotoPreview(c.photoUrl);
                                                                    setAval2Search('');
                                                                }}
                                                                className="w-full p-3 text-left hover:bg-blue-50 transition-colors flex items-center justify-between group"
                                                            >
                                                                <div className="flex flex-col">
                                                                    <span className="font-black text-slate-800 text-[10px] uppercase">{c.name}</span>
                                                                    <span className="text-[8px] text-slate-400 font-mono">{c.cellphone}</span>
                                                                </div>
                                                                <UserCheck className="w-4 h-4 text-slate-300 group-hover:text-blue-500 transition-colors" />
                                                            </button>
                                                        ))}
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    <input type="text" value={aval2Name} onChange={e => { setAval2Name(removeAccents(e.target.value).toUpperCase()); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Nombre completo" />
                                    <input type="text" value={aval2Address} onChange={e => { setAval2Address(removeAccents(e.target.value).toUpperCase()); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                    <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={aval2Cellphone} onChange={e => { setAval2Cellphone(e.target.value.replace(/\D/g, '')); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                    {/* Garantías del Aval 2 */}
                                    <div className="space-y-3 pt-2 border-t border-slate-100">
                                        <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval 2</p>
                                        <div className="flex flex-col gap-3">
                                            <input
                                                type="text"
                                                value={newAval2Guarantee}
                                                onChange={e => setNewAval2Guarantee(e.target.value.toUpperCase())}
                                                onKeyDown={(e) => e.key === 'Enter' && handleAddAval2Guarantee()}
                                                className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                                placeholder="Garantía de Aval 2"
                                            />
                                            <button onClick={handleAddAval2Guarantee} className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all">
                                                <Plus className="w-4 h-4" /> Agregar Artículo
                                            </button>
                                        </div>
                                        <div className="space-y-2 mt-2">
                                            {aval2Guarantees.length === 0 ? (
                                                <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                            ) : (
                                                aval2Guarantees.map((g, i) => (
                                                    <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                        <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                        <button onClick={() => setAval2Guarantees(aval2Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                    </div>
                                                ))
                                            )}
                                        </div>
                                    </div>

                                    {/* FOTOGRAFÍAS DEL SEGUNDO AVAL */}
                                    {(requireGuarantorFacade || requireGuarantorPhoto) && (
                                        <div className="space-y-3 pt-3 border-t border-slate-100">
                                            <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Fotografías del Segundo Aval</h4>
                                            <div className="grid grid-cols-2 gap-3">
                                                {requireGuarantorFacade && (
                                                    <div className="space-y-2">
                                                        <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Fachada Aval 2</label>
                                                        <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantor2FacadeInputRef.current?.click()}>
                                                            {aval2FacadePreview ? <img src={aval2FacadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        </div>
                                                    </div>
                                                )}
                                                {requireGuarantorPhoto && (
                                                    <div className="space-y-2">
                                                        <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Foto Aval 2 (Opcional)</label>
                                                        <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantor2PhotoInputRef.current?.click()}>
                                                            {aval2PhotoPreview ? <img src={aval2PhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* AVAL 3 */}
                            {requiredAvales >= 3 && (
                                <div className="space-y-4 bg-white p-5 rounded-3xl border border-blue-100">
                                    <p className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Tercer Aval (Requerido)</p>
                                    <input type="text" value={aval3Name} onChange={e => setAval3Name(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Nombre completo" />
                                    <input type="text" value={aval3Address} onChange={e => setAval3Address(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                    <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={aval3Cellphone} onChange={e => setAval3Cellphone(e.target.value.replace(/\D/g, ''))} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                    {/* Garantías del Aval 3 */}
                                    <div className="space-y-3 pt-2 border-t border-slate-100">
                                        <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval 3</p>
                                        <div className="flex flex-col gap-3">
                                            <input
                                                type="text"
                                                value={newAval3Guarantee}
                                                onChange={e => setNewAval3Guarantee(e.target.value.toUpperCase())}
                                                onKeyDown={(e) => e.key === 'Enter' && handleAddAval3Guarantee()}
                                                className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                                placeholder="Garantía de Aval 3"
                                            />
                                            <button onClick={handleAddAval3Guarantee} className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all">
                                                <Plus className="w-4 h-4" /> Agregar Artículo
                                            </button>
                                        </div>
                                        <div className="space-y-2 mt-2">
                                            {aval3Guarantees.length === 0 ? (
                                                <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                            ) : (
                                                aval3Guarantees.map((g, i) => (
                                                    <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                        <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                        <button onClick={() => setAval3Guarantees(aval3Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                    </div>
                                                ))
                                            )}
                                        </div>
                                    </div>

                                    {/* FOTOGRAFÍAS DEL TERCER AVAL */}
                                    {(requireGuarantorFacade || requireGuarantorPhoto) && (
                                        <div className="space-y-3 pt-3 border-t border-slate-100">
                                            <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Fotografías del Tercer Aval</h4>
                                            <div className="grid grid-cols-2 gap-3">
                                                {requireGuarantorFacade && (
                                                    <div className="space-y-2">
                                                        <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Fachada Aval 3</label>
                                                        <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantor3FacadeInputRef.current?.click()}>
                                                            {aval3FacadePreview ? <img src={aval3FacadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        </div>
                                                    </div>
                                                )}
                                                {requireGuarantorPhoto && (
                                                    <div className="space-y-2">
                                                        <label className="text-[9px] font-black text-slate-400 uppercase tracking-widest px-1">Foto Aval 3 (Opcional)</label>
                                                        <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => guarantor3PhotoInputRef.current?.click()}>
                                                            {aval3PhotoPreview ? <img src={aval3PhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        </div>
                                                    </div>
                                                )}
                                            </div>
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        <button
                            disabled={isUploading}
                            onClick={handleRegister}
                            className="w-full py-5 bg-indigo-600 text-white rounded-2xl font-black uppercase text-xs tracking-widest shadow-2xl shadow-indigo-100 flex items-center justify-center gap-3 transition-all active:scale-95 disabled:opacity-50"
                        >
                            {isUploading ? <Loader2 className="animate-spin w-5 h-5" /> : <Check className="w-5 h-5" />}
                            Finalizar Registro
                        </button>
                    </div>
                </div>
            )}

            {view === 'scan' && (scanStatus === 'idle' || scanStatus === 'scanning' || scanStatus === 'error') && (
                <div className="flex-1 bg-black rounded-3xl overflow-hidden relative shadow-2xl border-4 border-white">
                    <video ref={videoRef} className="absolute inset-0 w-full h-full object-cover" />
                    <canvas ref={canvasRef} className="hidden" />
                    <div className="absolute inset-0 z-10 flex flex-col items-center justify-center p-6 text-center bg-black/30 backdrop-blur-[1px]">
                        <div className="w-64 h-64 border-2 border-white/50 rounded-3xl relative mb-8">
                            <div className="absolute inset-0 border-4 border-indigo-500 animate-pulse rounded-2xl"></div>
                        </div>
                        <p className={`text-white font-black text-xs uppercase tracking-widest px-6 py-2.5 rounded-full shadow-lg border ${scanMode === 'search' ? 'bg-emerald-600/90 border-emerald-400' : 'bg-indigo-600/90 border-indigo-400'}`}>
                            {scanMode === 'search' ? 'Escanea QR para Buscar Cliente' : 'Escanea Código del Cliente'}
                        </p>

                        {!showManualInput ? (
                            <button
                                onClick={() => setShowManualInput(true)}
                                className="mt-4 bg-indigo-500/80 text-white px-6 py-2.5 rounded-2xl text-[10px] font-black uppercase tracking-widest shadow-xl border border-indigo-400 flex items-center gap-2 active:scale-95 transition-all"
                            >
                                <Hash className="w-4 h-4" />
                                Ingresar Código Manual
                            </button>
                        ) : (
                            <div className="mt-4 w-full max-w-[240px] space-y-2 animate-in zoom-in duration-200">
                                <input
                                    autoFocus
                                    type="text"
                                    value={manualCodeInput}
                                    onChange={(e) => setManualCodeInput(e.target.value.toUpperCase())}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' && manualCodeInput.trim()) {
                                            handleScanSuccess(manualCodeInput.trim());
                                        }
                                    }}
                                    placeholder="CÓDIGO (EJ: Q-001)"
                                    className="w-full text-center p-3 bg-white border-2 border-indigo-500 rounded-xl font-black text-slate-900 placeholder-slate-400 focus:ring-4 focus:ring-indigo-500/20 outline-none uppercase"
                                />
                                <div className="flex gap-2">
                                    <button
                                        onClick={() => {
                                            if (manualCodeInput.trim()) handleScanSuccess(manualCodeInput.trim());
                                        }}
                                        disabled={!manualCodeInput.trim()}
                                        className="flex-1 bg-green-600 text-white p-3 rounded-xl text-[10px] font-black uppercase disabled:opacity-50"
                                    >
                                        Confirmar
                                    </button>
                                    <button
                                        onClick={() => { setShowManualInput(false); setManualCodeInput(''); }}
                                        className="bg-red-500 text-white p-3 rounded-xl text-[10px] font-black uppercase"
                                    >
                                        <X className="w-4 h-4" />
                                    </button>
                                </div>
                            </div>
                        )}

                        <button onClick={exitToList} className="mt-8 bg-white/20 text-white px-6 py-2 rounded-xl text-xs font-black uppercase backdrop-blur-md">Cancelar</button>
                        {cameraError && <p className="text-red-400 mt-6 text-[10px] font-black uppercase bg-black/60 px-4 py-2 rounded-lg">{cameraError}</p>}
                    </div>
                </div>
            )}

            {scanStatus === 'processing' && (
                <div className="flex-1 flex flex-col items-center justify-center bg-slate-900 text-white rounded-3xl p-6 text-center">
                    <Loader2 className="w-12 h-12 animate-spin text-indigo-500 mb-6" />
                    <p className="font-black uppercase text-xs tracking-widest mb-8">Analizando Código...</p>
                    <button
                        onClick={() => { scanAttemptIdRef.current++; setScanStatus('idle'); }}
                        className="bg-white/10 text-white/60 px-6 py-2 rounded-xl text-[10px] font-black uppercase backdrop-blur-md border border-white/10"
                    >
                        Cancelar
                    </button>
                </div>
            )}
            {scanStatus === 'recording_visit' && <div className="flex-1 flex flex-col items-center justify-center bg-indigo-50 text-indigo-900 rounded-3xl p-8 text-center animate-pulse"><Loader2 className="w-20 h-20 animate-spin text-indigo-600 mb-8" /><h3 className="text-2xl font-black uppercase tracking-tight">Obteniendo GPS...</h3></div>}
            {scanStatus === 'visit_success' && <div className="flex-1 flex flex-col items-center justify-center bg-white rounded-3xl p-8 text-center shadow-inner"><div className="bg-green-100 p-6 rounded-full mb-6"><CheckCircle className="w-24 h-24 text-green-500" /></div><h2 className="text-3xl font-black text-slate-800 uppercase tracking-tight text-slate-900">Visita Registrada</h2><button onClick={exitToList} className="mt-10 bg-slate-900 text-white px-10 py-4 rounded-2xl font-black uppercase text-xs tracking-widest shadow-xl active:scale-95 transition-transform">Entendido</button></div>}

            {/* MODAL CÓDIGO NO AUTORIZADO / NO REGISTRADO */}
            <AnimatePresence>
                {scanStatus === 'invalid' && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[150] flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
                    >
                        <motion.div
                            initial={{ scale: 0.9, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.9, y: 20 }}
                            className="bg-white rounded-3xl shadow-2xl w-full max-w-sm overflow-hidden"
                        >
                            <div className="bg-amber-500 p-4 flex items-center justify-between text-white">
                                <div className="flex items-center gap-3">
                                    <ShieldAlert className="w-6 h-6 animate-pulse" />
                                    <h3 className="font-black uppercase text-sm tracking-tight text-white">Código No Autorizado</h3>
                                </div>
                                <button 
                                    onClick={() => {
                                        setConfirmCardQrMatches(false);
                                        setScanStatus('idle');
                                    }}
                                    className="p-1 rounded-full hover:bg-black/20 transition-colors text-white"
                                >
                                    <X className="w-5 h-5" />
                                </button>
                            </div>

                            <div className="p-6 space-y-4">
                                <div className="flex flex-col items-center text-center">
                                    <div className="bg-amber-50 p-4 rounded-2xl border border-amber-100 mb-2">
                                        <QrCode className="w-10 h-10 text-amber-500" />
                                    </div>
                                    <span className="text-xs font-mono font-black text-slate-800 bg-slate-100 px-3 py-1 rounded-lg uppercase tracking-tight">
                                        {scannedCode}
                                    </span>
                                </div>

                                <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 text-center">
                                    <p className="text-xs font-bold text-slate-700 leading-snug">
                                        {invalidReason === 'foreign_owner' ? (
                                            <>Este código ya pertenece a la ruta de <span className="text-indigo-600 font-black">{invalidOwnerName || 'otro supervisor'}</span>. Por seguridad, no puedes registrar encima.</>
                                        ) : (
                                            "Este código QR no está registrado en los lotes autorizados."
                                        )}
                                    </p>
                                </div>

                                {invalidReason !== 'foreign_owner' && (
                                    <button
                                        type="button"
                                        onClick={() => setConfirmCardQrMatches(!confirmCardQrMatches)}
                                        className={`w-full p-4 rounded-2xl border-2 transition-all flex items-center gap-3.5 text-left active:scale-[0.98] select-none ${
                                            confirmCardQrMatches 
                                                ? 'bg-amber-500 border-amber-600 text-white shadow-md shadow-amber-200' 
                                                : 'bg-slate-50 border-slate-200/80 text-slate-700 hover:bg-slate-100/80'
                                        }`}
                                    >
                                        <div className={`w-6 h-6 rounded-lg flex items-center justify-center flex-shrink-0 transition-colors ${
                                            confirmCardQrMatches ? 'bg-white text-amber-600' : 'border-2 border-slate-300 bg-white'
                                        }`}>
                                            {confirmCardQrMatches && <Check className="w-4 h-4 stroke-[3]" />}
                                        </div>
                                        <span className={`text-xs font-black leading-snug uppercase tracking-tight ${
                                            confirmCardQrMatches ? 'text-white' : 'text-slate-800'
                                        }`}>
                                            ¿El código ingresado está exactamente así en la Tarjeta de Pago?
                                        </span>
                                    </button>
                                )}

                                <div className="flex gap-3 pt-1">
                                    <button
                                        onClick={() => {
                                            setConfirmCardQrMatches(false);
                                            setInvalidReason(null);
                                            setInvalidOwnerName(null);
                                            setScanStatus('idle');
                                        }}
                                        className="flex-1 py-3.5 bg-slate-100 text-slate-600 rounded-2xl font-black uppercase text-xs tracking-wider hover:bg-slate-200 transition-all active:scale-95"
                                    >
                                        Cerrar
                                    </button>
                                    {invalidReason !== 'foreign_owner' && (
                                        <button
                                            disabled={!confirmCardQrMatches}
                                            onClick={() => {
                                                setConfirmCardQrMatches(false);
                                                setInvalidReason(null);
                                                setScanStatus('found_new');
                                            }}
                                            className={`flex-1 py-3.5 rounded-2xl font-black uppercase text-xs tracking-wider shadow-lg flex items-center justify-center gap-1.5 transition-all ${
                                                confirmCardQrMatches 
                                                    ? 'bg-amber-600 text-white hover:bg-amber-700 active:scale-95 shadow-amber-100' 
                                                    : 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
                                            }`}
                                        >
                                            Registrar QR
                                        </button>
                                    )}
                                </div>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* MODAL COINCIDENCIAS PANTALLA COMPLETA */}
            <AnimatePresence>
                {fullScreenCoincidences && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-3 sm:p-6 backdrop-blur-md"
                    >
                        <motion.div
                            initial={{ scale: 0.95, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.95, y: 20 }}
                            className="bg-white rounded-3xl shadow-2xl w-full max-w-2xl max-h-[92vh] flex flex-col overflow-hidden border border-slate-200"
                        >
                            {/* Header */}
                            <div className={`p-4 sm:p-5 flex items-center justify-between text-white ${fullScreenCoincidences === 'client' ? 'bg-gradient-to-r from-indigo-600 to-purple-600' : 'bg-gradient-to-r from-blue-600 to-indigo-600'}`}>
                                <div className="flex items-center gap-3">
                                    {fullScreenCoincidences === 'client' ? (
                                        <User className="w-6 h-6 text-white" />
                                    ) : (
                                        <UserCheck className="w-6 h-6 text-white" />
                                    )}
                                    <div>
                                        <h3 className="font-black uppercase text-sm sm:text-base tracking-tight">
                                            {fullScreenCoincidences === 'client'
                                                ? `Coincidencias de Clientes Encontradas (${clientSuggestions.length})`
                                                : `Coincidencias de Avales Encontradas (${avalSuggestions.length})`}
                                        </h3>
                                        <p className="text-[10px] text-white/80 font-medium">
                                            Vista ampliada en pantalla completa
                                        </p>
                                    </div>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => setFullScreenCoincidences(null)}
                                    className="p-2 rounded-full hover:bg-white/20 transition-colors text-white"
                                >
                                    <X className="w-6 h-6" />
                                </button>
                            </div>

                            {/* Content List */}
                            <div className="p-3 overflow-y-auto space-y-1.5 flex-1 bg-slate-50/70">
                                {fullScreenCoincidences === 'client' ? (
                                    clientSuggestions.length === 0 ? (
                                        <p className="text-center text-slate-400 font-bold uppercase py-8 text-xs">No hay coincidencias de clientes</p>
                                    ) : (
                                        clientSuggestions.map((c) => {
                                            const normTyped = removeAccents(clientName.trim().toUpperCase());
                                            const normName = removeAccents(c.name.trim().toUpperCase());
                                            const isExact = normName === normTyped;

                                            return (
                                                <div
                                                    key={c.id}
                                                    className="p-2.5 px-3 bg-white rounded-xl shadow-2xs hover:border-indigo-300 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-2 border border-slate-200/80"
                                                >
                                                    <div className="min-w-0 flex-1">
                                                        <div className="flex items-center gap-2">
                                                            <span className="w-5 h-5 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center font-black text-[10px] flex-shrink-0">
                                                                {c.name.charAt(0)}
                                                            </span>
                                                            <p className="font-black text-slate-900 text-xs uppercase leading-tight break-words tracking-tight">
                                                                {c.name}
                                                            </p>
                                                            {isExact && (
                                                                <span className="bg-amber-100 text-amber-800 text-[8px] px-1.5 py-0.5 rounded font-black uppercase">
                                                                    Igual
                                                                </span>
                                                            )}
                                                        </div>
                                                        <div className="text-[10px] text-slate-500 font-semibold flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 pl-7">
                                                            <span><strong className="text-slate-400">Dom:</strong> {c.address || 'Sin dom.'}</span>
                                                            <span><strong className="text-slate-400">Cel:</strong> {c.cellphone || 'Sin cel.'}</span>
                                                            <span className="text-indigo-700 font-bold"><strong className="text-slate-400">Sup:</strong> {c.supervisorName}</span>
                                                        </div>
                                                    </div>

                                                    <div className="flex items-center gap-1.5 flex-shrink-0 self-end sm:self-center pt-1 sm:pt-0 border-t sm:border-t-0 border-slate-100 w-full sm:w-auto justify-end">
                                                        <button
                                                            type="button"
                                                            onClick={() => {
                                                                setShowClientSuggestions(false);
                                                                setFullScreenCoincidences(null);
                                                                handleSelectRenewalClient(c);
                                                            }}
                                                            className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-black text-[10px] uppercase transition-colors shadow-xs flex items-center gap-1.5 active:scale-95"
                                                        >
                                                            <RefreshCw className="w-3.5 h-3.5" />
                                                            Hacer Renovación
                                                        </button>
                                                    </div>
                                                </div>
                                            );
                                        })
                                    )
                                ) : (
                                    avalSuggestions.length === 0 ? (
                                        <p className="text-center text-slate-400 font-bold uppercase py-8 text-xs">No hay coincidencias de avales</p>
                                    ) : (
                                        avalSuggestions.map((c) => (
                                            <div
                                                key={c.id}
                                                className="p-2.5 px-3 bg-white rounded-xl shadow-2xs hover:border-blue-300 transition-all flex flex-col sm:flex-row sm:items-center justify-between gap-2 border border-slate-200/80"
                                            >
                                                <div className="min-w-0 flex-1">
                                                    <div className="flex items-center gap-2">
                                                        <span className="w-5 h-5 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-black text-[10px] flex-shrink-0">
                                                            {c.name.charAt(0)}
                                                        </span>
                                                        <p className="font-black text-slate-900 text-xs uppercase leading-tight break-words tracking-tight">
                                                            {c.name}
                                                        </p>
                                                        <span className="bg-blue-50 text-blue-700 border border-blue-100 text-[8px] px-1.5 py-0.5 rounded font-black uppercase">
                                                            Aval
                                                        </span>
                                                    </div>
                                                    <div className="text-[10px] text-slate-500 font-semibold flex flex-wrap items-center gap-x-3 gap-y-0.5 mt-1 pl-7">
                                                        <span><strong className="text-slate-400">Dom:</strong> {c.address || 'Sin dom.'}</span>
                                                        <span><strong className="text-slate-400">Cel:</strong> {c.cellphone || 'Sin cel.'}</span>
                                                        <span className="text-blue-700 font-bold"><strong className="text-slate-400">Sup:</strong> {c.supervisorName}</span>
                                                    </div>
                                                </div>

                                                <div className="flex items-center gap-1.5 flex-shrink-0 self-end sm:self-center pt-1 sm:pt-0 border-t sm:border-t-0 border-slate-100 w-full sm:w-auto justify-end">
                                                    <button
                                                        type="button"
                                                        onClick={() => {
                                                            handleSelectAvalCandidate(c.sourceClient, c.name, c.address, c.cellphone, c.facadeUrl, c.photoUrl);
                                                            setFullScreenCoincidences(null);
                                                        }}
                                                        className="w-full sm:w-auto px-3 py-1 bg-blue-600 hover:bg-blue-700 text-white rounded-lg font-black text-[10px] uppercase transition-colors shadow-2xs text-center"
                                                    >
                                                        Usar este Aval
                                                    </button>
                                                </div>
                                            </div>
                                        ))
                                    )
                                )}
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* MODAL COINCIDENCIA DE NOMBRE / ANTI-DUPLICADOS */}
            <AnimatePresence>
                {coincidenceClient && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[150] flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
                    >
                        <motion.div
                            initial={{ scale: 0.9, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.9, y: 20 }}
                            className="bg-white rounded-3xl shadow-2xl w-full max-w-sm overflow-hidden border border-amber-200"
                        >
                            <div className="bg-gradient-to-r from-amber-500 to-orange-500 p-4 flex items-center justify-between text-white">
                                <div className="flex items-center gap-2.5">
                                    <AlertTriangle className="w-5 h-5 animate-bounce" />
                                    <div>
                                        <h3 className="font-black uppercase text-xs tracking-wide text-white">Cliente Ya Registrado</h3>
                                        <p className="text-[9px] text-amber-100 font-bold uppercase">Prevención de Duplicados</p>
                                    </div>
                                </div>
                                <button 
                                    onClick={() => setCoincidenceClient(null)}
                                    className="p-1.5 rounded-full hover:bg-black/20 transition-colors text-white"
                                >
                                    <X className="w-4 h-4" />
                                </button>
                            </div>

                            <div className="p-5 space-y-4">
                                <div className="flex items-center gap-3 bg-slate-50 p-3 rounded-2xl border border-slate-100">
                                    <div className="w-14 h-14 rounded-xl overflow-hidden border-2 border-amber-200 bg-white flex-shrink-0 shadow-xs">
                                        {coincidenceClient.clientPhotoUrl || coincidenceClient.facadeUrl ? (
                                            <CachedImage src={coincidenceClient.clientPhotoUrl || coincidenceClient.facadeUrl || ''} className="w-full h-full object-cover" />
                                        ) : (
                                            <div className="w-full h-full flex items-center justify-center text-slate-300">
                                                <User className="w-6 h-6" />
                                            </div>
                                        )}
                                    </div>
                                    <div className="min-w-0 flex-1">
                                        <h4 className="text-sm font-black text-slate-900 uppercase leading-snug truncate">{coincidenceClient.name}</h4>
                                        <p className="text-[10px] text-slate-500 uppercase truncate mt-0.5"><strong className="text-slate-400">Dom:</strong> {coincidenceClient.address || 'Sin dom.'}</p>
                                        <p className="text-[10px] text-slate-500 uppercase truncate"><strong className="text-slate-400">Cel:</strong> {coincidenceClient.cellphone || 'Sin cel.'}</p>
                                        <div className="flex items-center gap-1.5 mt-1">
                                            <span className="text-[8.5px] bg-indigo-50 text-indigo-700 font-black px-1.5 py-0.5 rounded-md uppercase">
                                                Sup: {allSupervisors.find(s => s.id === coincidenceClient.supervisorId)?.name || 'S/S'}
                                            </span>
                                            {coincidenceClient.registeredAt && (
                                                <span className="text-[8.5px] bg-slate-200 text-slate-700 font-bold px-1.5 py-0.5 rounded-md">
                                                    {new Date(coincidenceClient.registeredAt).toLocaleDateString('es-MX', { day: '2-digit', month: 'short', year: 'numeric' })}
                                                </span>
                                            )}
                                        </div>
                                    </div>
                                </div>

                                <div className="bg-amber-50/80 p-3.5 rounded-2xl border border-amber-200/60 text-center space-y-1">
                                    <p className="text-[11px] font-bold text-amber-900 leading-snug">
                                        Para mantener el historial y evitar duplicados, debes realizar una <span className="font-black text-indigo-700">RENOVACIÓN</span> de este cliente.
                                    </p>
                                </div>

                                <div className="space-y-2 pt-1">
                                    <button
                                        type="button"
                                        onClick={() => {
                                            handleSelectRenewalClient(coincidenceClient);
                                            setCoincidenceClient(null);
                                        }}
                                        className="w-full py-3.5 bg-gradient-to-r from-indigo-600 to-indigo-700 hover:from-indigo-700 hover:to-indigo-800 text-white rounded-2xl font-black uppercase text-xs tracking-wider shadow-md shadow-indigo-100 flex items-center justify-center gap-2 transition-all active:scale-95"
                                    >
                                        <RefreshCw className="w-4 h-4 animate-spin" />
                                        Hacer Renovación con este QR
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => {
                                            const normalizedName = removeAccents((coincidenceClient.name || '').trim().replace(/\s+/g, ' ').toUpperCase());
                                            if (window.confirm(`¿Confirmas que "${coincidenceClient.name}" que estás registrando es OTRA PERSONA DISTINTA (Homónimo) y no este cliente previo?`)) {
                                                setConfirmedHomonymName(normalizedName);
                                                setCoincidenceClient(null);
                                            }
                                        }}
                                        className="w-full py-2 text-slate-400 hover:text-slate-600 font-bold uppercase text-[9.5px] tracking-wider transition-colors text-center"
                                    >
                                        Es una persona distinta (Homónimo)
                                    </button>
                                </div>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* MODAL COINCIDENCIA DE AVAL */}
            <AnimatePresence>
                {coincidenceAval && (() => {
                    const isSameClientRenewal = (() => {
                        if (!clientName || !avalName) return false;
                        const normClient = removeAccents(clientName.trim().toUpperCase());
                        const normAval = removeAccents(avalName.trim().toUpperCase());
                        return clients.some(cl => {
                            if (cl.isArchived) return false;
                            const normClName = removeAccents((cl.name || '').trim().toUpperCase());
                            if (normClName !== normClient) return false;
                            const normClAval = removeAccents((cl.avalName || '').trim().toUpperCase());
                            return normClAval === normAval || cl.avales?.some(a => removeAccents((a.name || '').trim().toUpperCase()) === normAval);
                        });
                    })();

                    const isLimitReached = coincidenceAval.count >= coincidenceAval.limit;

                    return (
                        <motion.div
                            initial={{ opacity: 0 }}
                            animate={{ opacity: 1 }}
                            exit={{ opacity: 0 }}
                            className="fixed inset-0 z-[150] flex items-center justify-center bg-black/70 p-4 backdrop-blur-md"
                        >
                            <motion.div
                                initial={{ scale: 0.9, y: 20 }}
                                animate={{ scale: 1, y: 0 }}
                                exit={{ scale: 0.9, y: 20 }}
                                className="bg-white rounded-3xl shadow-2xl w-full max-w-sm overflow-hidden"
                            >
                                <div className={`${isSameClientRenewal ? 'bg-emerald-600' : (isLimitReached ? 'bg-red-500' : 'bg-amber-500')} p-4 flex items-center justify-between text-white`}>
                                    <div className="flex items-center gap-3">
                                        {isSameClientRenewal ? (
                                            <ShieldCheck className="w-6 h-6 animate-pulse" />
                                        ) : (
                                            <AlertTriangle className="w-6 h-6 animate-pulse" />
                                        )}
                                        <h3 className="font-black uppercase text-sm tracking-tight text-white">
                                            {isSameClientRenewal ? 'Renovación Autorizada por Mismo Aval' : (isLimitReached ? 'Límite de Avales Alcanzado' : 'Persona ya registrada')}
                                        </h3>
                                    </div>
                                    <button 
                                        onClick={() => {
                                            const currentName = removeAccents(avalName.trim().toUpperCase());
                                            if (currentName) setIgnoredAvalNames(prev => [...prev, currentName]);
                                            setCoincidenceAval(null);
                                        }}
                                        className="p-1 rounded-full hover:bg-black/20 transition-colors text-white"
                                    >
                                        <X className="w-5 h-5" />
                                    </button>
                                </div>

                                <div className="p-6 space-y-6">
                                    <div className="flex flex-col items-center text-center">
                                        <div className="w-16 h-16 bg-indigo-50 rounded-2xl flex items-center justify-center text-indigo-600 mb-3 border-2 border-indigo-100 shadow-sm">
                                            <UserCheck className="w-8 h-8" />
                                        </div>
                                        <h4 className="text-lg font-black text-slate-900 uppercase leading-tight">
                                            {avalName}
                                        </h4>
                                    </div>

                                    <div className="bg-slate-50 p-4 rounded-2xl border border-slate-100 space-y-3 text-center">
                                        {isSameClientRenewal ? (
                                            <div className="bg-emerald-50 border border-emerald-200 p-3 rounded-2xl text-left space-y-1 shadow-xs">
                                                <div className="flex items-center gap-1.5 text-emerald-800 font-black text-xs uppercase">
                                                    <CheckCircle className="w-4 h-4 text-emerald-600 flex-shrink-0" />
                                                    <span>Autorizado por Renovación</span>
                                                </div>
                                                <p className="text-[11px] font-bold text-emerald-700 leading-snug">
                                                    {avalName} ya es aval de {clientName} en su crédito anterior. Al tratarse de una renovación del mismo cliente, se autoriza la operación y no consume un nuevo cupo.
                                                </p>
                                            </div>
                                        ) : (
                                            <p className="text-xs font-bold text-slate-700 leading-snug">
                                                {isLimitReached ? (
                                                    <>Esta persona ya alcanzó el límite de registros como aval (<span className="text-red-600 font-black">{coincidenceAval.count} de {coincidenceAval.limit}</span>). Por reglamento no puede ser aval de más clientes.</>
                                                ) : (
                                                    <>Por reglamento, solo se permite <span className="text-indigo-600 font-black">1 Préstamo</span> y ser <span className="text-indigo-600 font-black">Aval de 2 clientes</span>. Esta persona ya tiene <span className="text-indigo-600 font-black">{coincidenceAval.count} registro(s)</span> como aval.</>
                                                )}
                                            </p>
                                        )}

                                        {/* Lista de clientes y supervisores a los que está vinculado como aval */}
                                        {(() => {
                                            const normalizedTyped = removeAccents(avalName.trim().toUpperCase());
                                            const linkedClients = clients.filter(cl => {
                                                if (cl.isArchived) return false;
                                                const normalizedAvalName = removeAccents((cl.avalName || '').trim().toUpperCase());
                                                return normalizedAvalName === normalizedTyped ||
                                                    cl.avales?.some(a => removeAccents((a.name || '').trim().toUpperCase()) === normalizedTyped);
                                            });

                                            if (linkedClients.length === 0) return null;

                                            return (
                                                <div className="pt-2 border-t border-slate-200/80 text-left space-y-2">
                                                    <div className="flex items-center justify-between">
                                                        <p className="text-[10px] font-black text-slate-400 uppercase tracking-wider">
                                                            Actualmente es aval de:
                                                        </p>
                                                        {!isSameClientRenewal && (
                                                            <span className="text-[9px] font-bold text-rose-500 bg-rose-50 px-2 py-0.5 rounded-full border border-rose-100 uppercase">
                                                                Selecciona para desvincular
                                                            </span>
                                                        )}
                                                    </div>
                                                    <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                                                        {linkedClients.map((cl, i) => {
                                                            const fullSupName = allSupervisors.find(s => s.id === cl.supervisorId)?.name || 'S/S';
                                                            const firstNameOnly = fullSupName.split('-')[0].trim().split(' ')[0];

                                                            // Buscar última fecha (visita más reciente o fecha de registro)
                                                            const clientVisits = visits.filter(v => v.clientId === cl.id);
                                                            const lastVisitTs = clientVisits.length > 0 
                                                                ? Math.max(...clientVisits.map(v => v.timestamp))
                                                                : cl.registeredAt;
                                                            
                                                            const formattedDate = lastVisitTs 
                                                                ? new Date(lastVisitTs).toLocaleDateString('es-MX', { day: 'numeric', month: 'short', year: '2-digit' }).toUpperCase()
                                                                : 'SIN FECHA';

                                                            return (
                                                                <div key={cl.id || i} className="bg-white p-3 rounded-2xl border border-slate-200 shadow-sm space-y-2">
                                                                    <div className="flex items-start justify-between gap-2">
                                                                        <div className="flex items-start gap-2 min-w-0">
                                                                            <User className="w-4 h-4 text-indigo-600 flex-shrink-0 mt-0.5" />
                                                                            <span className="font-black text-slate-900 text-xs uppercase leading-tight break-words">
                                                                                {cl.name}
                                                                            </span>
                                                                        </div>
                                                                        <button
                                                                            onClick={() => handleUnlinkAvalFromClientInModal(cl.id, avalName)}
                                                                            className="px-2.5 py-1 bg-rose-50 text-rose-600 hover:bg-rose-600 hover:text-white rounded-xl text-[9.5px] font-black uppercase transition-all shadow-xs border border-rose-100 flex items-center gap-1 flex-shrink-0 cursor-pointer"
                                                                            title={`Desvincular a ${cl.name} del aval ${avalName}`}
                                                                        >
                                                                            <UserMinus className="w-3 h-3" />
                                                                            <span>Desvincular</span>
                                                                        </button>
                                                                    </div>
                                                                    <div className="flex items-center justify-between pt-1.5 border-t border-slate-100 text-[10px]">
                                                                        <div className="flex items-center gap-1.5">
                                                                            <span className="text-slate-400 font-bold uppercase">Supervisora:</span>
                                                                            <span className="font-black text-indigo-700 bg-indigo-50 px-2 py-0.5 rounded-md border border-indigo-100 uppercase">
                                                                                {firstNameOnly}
                                                                            </span>
                                                                        </div>
                                                                        <div className="flex items-center gap-1 text-slate-500 font-bold bg-slate-50 px-2 py-0.5 rounded-md border border-slate-100 text-[9.5px]">
                                                                            <Calendar className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                            <span>{formattedDate}</span>
                                                                        </div>
                                                                    </div>
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            );
                                        })()}

                                        {!isSameClientRenewal && coincidenceAval.count < coincidenceAval.limit && (
                                            <p className="text-xs font-black text-indigo-600 uppercase tracking-wide pt-1">
                                                ¿Quieres reutilizar sus datos existentes?
                                            </p>
                                        )}
                                    </div>

                                    <div className="flex gap-3">
                                        {isSameClientRenewal ? (
                                            <button
                                                onClick={() => {
                                                    const targetName = (avalName || coincidenceAval.client.avalName || coincidenceAval.client.avales?.[0]?.name || coincidenceAval.client.name).trim();
                                                    const clientData = resolveAvalDataFromClient(coincidenceAval.client, targetName);
                                                    const globalData = resolveAvalContact(targetName);
                                                    const finalAddr = clientData.address || globalData.address || (coincidenceAval.isAlreadyClient ? (coincidenceAval.client.address || '') : '') || '';
                                                    const finalPhone = clientData.cellphone || globalData.cellphone || (coincidenceAval.isAlreadyClient ? (coincidenceAval.client.cellphone || '') : '') || '';

                                                    setAvalAddress(finalAddr);
                                                    setAvalCellphone(finalPhone);

                                                    const resolvedPhotos = resolveAvalPhotos(targetName, clientData.facadeUrl, clientData.photoUrl);
                                                    if (resolvedPhotos.facadeUrl) setAvalFacadePreview(resolvedPhotos.facadeUrl);
                                                    if (resolvedPhotos.photoUrl) setAvalPhotoPreview(resolvedPhotos.photoUrl);

                                                    const currentName = removeAccents(avalName.trim().toUpperCase());
                                                    if (currentName) setIgnoredAvalNames(prev => [...prev, currentName]);
                                                    setCoincidenceAval(null);
                                                }}
                                                className="w-full py-3.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-2xl font-black uppercase text-xs tracking-wider shadow-lg shadow-emerald-100 flex items-center justify-center gap-2 transition-all active:scale-95 cursor-pointer"
                                            >
                                                <UserCheck className="w-4 h-4" />
                                                Autorizar y Usar este Aval
                                            </button>
                                        ) : isLimitReached ? (
                                            <button
                                                onClick={() => {
                                                    setAvalName('');
                                                    setCoincidenceAval(null);
                                                }}
                                                className="w-full py-3.5 bg-slate-900 text-white rounded-2xl font-black uppercase text-xs tracking-wider shadow-lg transition-all active:scale-95"
                                            >
                                                Entendido / Cambiar Aval
                                            </button>
                                        ) : (
                                            <>
                                                <button
                                                    onClick={() => {
                                                        const currentName = removeAccents(avalName.trim().toUpperCase());
                                                        if (currentName) setIgnoredAvalNames(prev => [...prev, currentName]);
                                                        setCoincidenceAval(null);
                                                    }}
                                                    className="flex-1 py-3.5 bg-slate-100 text-slate-600 rounded-2xl font-black uppercase text-xs tracking-wider hover:bg-slate-200 transition-all active:scale-95"
                                                >
                                                    Cerrar / Ignorar
                                                </button>
                                                <button
                                                    onClick={() => {
                                                        const targetName = (avalName || coincidenceAval.client.avalName || coincidenceAval.client.avales?.[0]?.name || coincidenceAval.client.name).trim();
                                                        const clientData = resolveAvalDataFromClient(coincidenceAval.client, targetName);
                                                        const globalData = resolveAvalContact(targetName);
                                                        const finalAddr = clientData.address || globalData.address || (coincidenceAval.isAlreadyClient ? (coincidenceAval.client.address || '') : '') || '';
                                                        const finalPhone = clientData.cellphone || globalData.cellphone || (coincidenceAval.isAlreadyClient ? (coincidenceAval.client.cellphone || '') : '') || '';

                                                        setAvalAddress(finalAddr);
                                                        setAvalCellphone(finalPhone);

                                                        const resolvedPhotos = resolveAvalPhotos(targetName, clientData.facadeUrl, clientData.photoUrl);
                                                        if (resolvedPhotos.facadeUrl) setAvalFacadePreview(resolvedPhotos.facadeUrl);
                                                        if (resolvedPhotos.photoUrl) setAvalPhotoPreview(resolvedPhotos.photoUrl);

                                                        const currentName = removeAccents(avalName.trim().toUpperCase());
                                                        if (currentName) setIgnoredAvalNames(prev => [...prev, currentName]);
                                                        setCoincidenceAval(null);
                                                    }}
                                                    className="flex-1 py-3.5 bg-indigo-600 text-white rounded-2xl font-black uppercase text-xs tracking-wider shadow-lg shadow-indigo-100 flex items-center justify-center gap-2 hover:bg-indigo-700 transition-all active:scale-95"
                                                >
                                                    <UserCheck className="w-4 h-4" />
                                                    Reutilizar
                                                </button>
                                            </>
                                        )}
                                    </div>
                                </div>
                            </motion.div>
                        </motion.div>
                    );
                })()}
            </AnimatePresence>

            {/* MODAL DE CONFIRMACIÓN DE CUMPLEAÑOS DEL SUPERVISOR */}
            <AnimatePresence>
                {showBirthdayModal && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[200] flex items-center justify-center bg-black/75 p-4 backdrop-blur-md"
                    >
                        <motion.div
                            initial={{ scale: 0.9, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.9, y: 20 }}
                            className="bg-white rounded-[2.5rem] shadow-2xl w-full max-w-sm overflow-hidden border border-indigo-100"
                        >
                            <div className="bg-gradient-to-br from-indigo-600 to-purple-600 p-6 flex flex-col items-center text-white text-center relative">
                                <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mb-3 backdrop-blur-md shadow-inner">
                                    <Calendar className="w-9 h-9 text-white" />
                                </div>
                                <h3 className="text-lg font-black uppercase tracking-tight leading-snug">
                                    ¡Confirma tu Cumpleaños! 🎂
                                </h3>
                                <p className="text-[11px] font-medium opacity-90 leading-tight mt-1">
                                    Por favor registra el día y mes de tu cumpleaños.
                                </p>
                            </div>

                            <div className="p-6 space-y-5">
                                <div className="space-y-3">
                                    <div className="grid grid-cols-2 gap-3">
                                        <div className="space-y-1">
                                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest px-1">Día</label>
                                            <select
                                                value={bDayInput}
                                                onChange={e => setBDayInput(e.target.value)}
                                                className="w-full p-3.5 border border-slate-200 bg-slate-50 text-slate-900 rounded-2xl text-xs font-bold uppercase focus:ring-2 focus:ring-indigo-500 outline-none"
                                            >
                                                <option value="">Seleccionar...</option>
                                                {Array.from({ length: 31 }, (_, i) => i + 1).map(d => (
                                                    <option key={d} value={d}>{d}</option>
                                                ))}
                                            </select>
                                        </div>
                                        <div className="space-y-1">
                                            <label className="text-[10px] font-black text-slate-400 uppercase tracking-widest px-1">Mes</label>
                                            <select
                                                value={bMonthInput}
                                                onChange={e => setBMonthInput(e.target.value)}
                                                className="w-full p-3.5 border border-slate-200 bg-slate-50 text-slate-900 rounded-2xl text-xs font-bold uppercase focus:ring-2 focus:ring-indigo-500 outline-none"
                                            >
                                                <option value="">Seleccionar...</option>
                                                {['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'].map((m, idx) => (
                                                    <option key={idx + 1} value={idx + 1}>{m}</option>
                                                ))}
                                            </select>
                                        </div>
                                    </div>
                                </div>

                                <div className="flex gap-3 pt-2">
                                    <button
                                        onClick={() => setShowBirthdayModal(false)}
                                        className="flex-1 py-3.5 bg-slate-100 text-slate-500 rounded-2xl font-black uppercase text-xs tracking-wider hover:bg-slate-200 transition-all active:scale-95"
                                    >
                                        Omitir
                                    </button>
                                    <button
                                        disabled={!bDayInput || !bMonthInput || isSavingBirthday}
                                        onClick={async () => {
                                            if (!bDayInput || !bMonthInput) return;
                                            setIsSavingBirthday(true);
                                            try {
                                                if (onUpdateSupervisorSelf) {
                                                    await onUpdateSupervisorSelf(supervisor.id, {
                                                        birthDay: parseInt(bDayInput),
                                                        birthMonth: parseInt(bMonthInput)
                                                    });
                                                }
                                                setShowBirthdayModal(false);
                                            } catch (err) {
                                                console.error("Error guardando cumpleaños:", err);
                                                alert("Error al guardar cumpleaños");
                                            } finally {
                                                setIsSavingBirthday(false);
                                            }
                                        }}
                                        className={`flex-1 py-3.5 rounded-2xl font-black uppercase text-xs tracking-wider shadow-lg flex items-center justify-center gap-1.5 transition-all ${
                                            bDayInput && bMonthInput && !isSavingBirthday
                                                ? 'bg-indigo-600 text-white hover:bg-indigo-700 active:scale-95 shadow-indigo-100'
                                                : 'bg-slate-200 text-slate-400 cursor-not-allowed shadow-none'
                                        }`}
                                    >
                                        {isSavingBirthday ? <Loader2 className="w-4 h-4 animate-spin" /> : 'Guardar'}
                                    </button>
                                </div>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* MODAL DE CUMPLEAÑOS PANTALLA COMPLETA SIN BOTONES (POR TIEMPO) */}
            {showCelebrationModal && (() => {
                const supFin = financieras.find(f => f.id === supervisor.financieraId);
                const mascotUrl = supFin?.birthdayPetUrl || settings?.birthdayPetUrl;

                return (
                    <div className="fixed inset-0 z-[300] flex flex-col items-center justify-center bg-black/90 p-4 backdrop-blur-md select-none">
                        <div className="w-full max-w-lg flex flex-col items-center text-center space-y-6">
                            <h1 className="text-4xl sm:text-5xl font-black text-amber-400 tracking-tight uppercase drop-shadow-lg animate-pulse">
                                ¡FELICIDADES!
                            </h1>

                            {mascotUrl ? (
                                <div className="w-full max-h-[65vh] rounded-3xl overflow-hidden bg-white/5 border border-amber-400/30 p-3 shadow-2xl flex items-center justify-center">
                                    <img
                                        src={mascotUrl}
                                        alt="FELICIDADES"
                                        className="w-full h-full max-h-[60vh] object-contain rounded-2xl"
                                    />
                                </div>
                            ) : (
                                <div className="w-64 h-64 rounded-full bg-amber-400/20 border-4 border-amber-400/60 flex items-center justify-center">
                                    <span className="text-9xl">🎂</span>
                                </div>
                            )}
                        </div>
                    </div>
                );
            })()}

            {/* MODAL DE ERROR DE REGISTRO */}
            <AnimatePresence>
                {registrationError && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[200] flex items-center justify-center bg-black/80 p-4 backdrop-blur-xl"
                    >
                        <motion.div
                            initial={{ scale: 0.9, y: 20 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.9, y: 20 }}
                            className="bg-white rounded-[2.5rem] shadow-2xl w-full max-w-sm overflow-hidden border border-red-100"
                        >
                            <div className="bg-red-600 p-6 flex flex-col items-center text-white text-center">
                                <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mb-4 backdrop-blur-md">
                                    <ShieldAlert className="w-10 h-10" />
                                </div>
                                <h3 className="text-xl font-black uppercase tracking-tight leading-none mb-1">
                                    {registrationError.title}
                                </h3>
                                <p className="text-[11px] font-bold opacity-80 uppercase tracking-widest italic">Restricción de Seguridad</p>
                            </div>

                            <div className="p-8 space-y-6">
                                <p className="text-slate-600 font-bold text-center uppercase text-sm leading-relaxed">
                                    {registrationError.message}
                                </p>

                                <button
                                    onClick={() => setRegistrationError(null)}
                                    className="w-full py-5 bg-slate-900 text-white rounded-2xl font-black uppercase text-xs tracking-[0.2em] shadow-xl shadow-slate-200 transition-all active:scale-95 flex items-center justify-center gap-2"
                                >
                                    Entendido
                                </button>
                            </div>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>

            {/* MODAL COMENTARIOS EXTRAS */}
            {showCommentsModal && (
                <div className="fixed inset-0 z-[120] flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl w-full max-w-sm p-6 animate-in slide-in-from-bottom-10 sm:zoom-in duration-200">
                        <div className="flex justify-between items-center mb-6">
                            <h3 className="text-lg font-black text-slate-900 uppercase">Comentarios Extras</h3>
                            <button onClick={() => setShowCommentsModal(null)} className="p-2 hover:bg-slate-100 rounded-full"><X className="w-5 h-5" /></button>
                        </div>
                        <div className="space-y-4">
                            <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest">Cliente: <span className="text-indigo-600">{showCommentsModal.name}</span></p>
                            <textarea
                                value={clientComments}
                                onChange={e => setClientComments(e.target.value.toUpperCase())}
                                className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-amber-500 outline-none transition-shadow uppercase text-sm min-h-[150px]"
                                placeholder="Agrega información para localizar al cliente..."
                            />
                            <button
                                disabled={isUploading}
                                onClick={handleUpdateComments}
                                className="w-full py-4 bg-indigo-600 text-white rounded-2xl font-black uppercase text-xs tracking-widest shadow-xl flex items-center justify-center gap-2 active:scale-95 disabled:opacity-50"
                            >
                                {isUploading ? <Loader2 className="animate-spin w-4 h-4" /> : <Save className="w-4 h-4" />}
                                Guardar Comentarios
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL CONFIRMACIÓN ELIMINAR */}
            {deletingClient && (
                <div className="fixed inset-0 z-[120] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white rounded-3xl shadow-2xl w-full max-w-sm p-6 text-center animate-in zoom-in duration-200">
                        <div className="w-16 h-16 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
                            <AlertTriangle className="w-8 h-8 text-red-600" />
                        </div>
                        <h3 className="text-lg font-black text-slate-900 uppercase mb-2">¿Archivar Cliente?</h3>
                        <p className="text-xs text-slate-500 font-medium mb-6">
                            Estás a punto de archivar a <span className="font-bold text-slate-800">{deletingClient.name}</span>.
                            <br />El cliente desaparecerá de tu lista pero permanecerá en el sistema como histórico.
                        </p>
                        <div className="flex gap-3">
                            <button
                                onClick={() => setDeletingClient(null)}
                                className="flex-1 py-3 bg-slate-100 text-slate-600 rounded-xl font-black uppercase text-xs hover:bg-slate-200 transition-colors"
                            >
                                Cancelar
                            </button>
                            <button
                                onClick={handleArchiveClient}
                                className="flex-1 py-3 bg-red-600 text-white rounded-xl font-black uppercase text-xs shadow-lg shadow-red-200 hover:bg-red-700 transition-colors"
                            >
                                Archivar
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL EDICIÓN CLIENTE */}
            {editingClient && (
                <div className="fixed inset-0 z-[110] flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4 backdrop-blur-sm animate-in fade-in duration-200">
                    <div className="bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl w-full max-w-lg max-h-[90vh] flex flex-col overflow-hidden animate-in slide-in-from-bottom-10 sm:zoom-in duration-200">
                        <div className="p-5 border-b flex justify-between items-center bg-indigo-600 text-white">
                            <div>
                                <h3 className="text-lg font-black uppercase tracking-tight leading-none mb-1">Editar Cliente</h3>
                                <p className="text-[10px] font-mono opacity-80">{editingClient.id}</p>
                            </div>
                            <button onClick={() => { setEditingClient(null); resetForm(); }} className="p-2 bg-white/20 hover:bg-white/30 rounded-full transition-colors"><X className="w-5 h-5" /></button>
                        </div>

                        <div className="overflow-y-auto p-6 space-y-6">
                            {/* SECCIÓN CLIENTE */}
                            <div className="space-y-6 bg-gradient-to-br from-indigo-50/70 via-purple-50/40 to-pink-50/30 p-6 rounded-[2rem] border border-indigo-200/80 shadow-sm animate-in zoom-in-95">
                                <h3 className="text-sm font-black text-indigo-900 uppercase tracking-wider flex items-center justify-between w-full">
                                    <span className="flex items-center gap-2">
                                        <User className="w-4 h-4 text-indigo-600" /> DATOS DEL CLIENTE
                                    </span>
                                    {(() => {
                                        const pct = getClientFormProgress();
                                        const styles = getProgressStyles(pct);
                                        return (
                                            <span className={`flex items-center gap-2 border px-2 py-0.5 rounded-full text-[8.5px] font-black transition-colors ${styles.pill}`}>
                                                <span className={`w-20 h-1 rounded-full overflow-hidden block ${styles.barBg}`}>
                                                    <span className={`h-full block transition-all duration-300 ${styles.barFill}`} style={{ width: `${pct}%` }}></span>
                                                </span>
                                                {pct}%
                                            </span>
                                        );
                                    })()}
                                </h3>

                                <div className="space-y-4">
                                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-indigo-500 pl-3">Datos Generales</h4>
                                    <div className="space-y-3">
                                        <div className="relative">
                                            <input
                                                type="text"
                                                value={clientName}
                                                onChange={e => {
                                                const val = removeAccents(e.target.value).toUpperCase();
                                                    setClientName(val);
                                                    setShowClientSuggestions(true);
                                                }}
                                                onFocus={() => setShowClientSuggestions(true)}
                                                className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow uppercase"
                                                placeholder="Nombre completo"
                                            />

                                            {/* DROPDOWN DE COINCIDENCIAS PARA CLIENTE EN EDICIÓN */}
                                            {showClientSuggestions && clientSuggestions.length > 0 && (
                                                <div className="absolute z-[60] left-0 right-0 top-full mt-1 bg-white border border-indigo-100 rounded-2xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                                                    <div className="bg-gradient-to-r from-indigo-50 to-purple-50 px-4 py-2 border-b border-indigo-100 flex items-center justify-between">
                                                        <span className="text-[10px] font-black text-indigo-900 uppercase tracking-wider flex items-center gap-1.5">
                                                            <User className="w-3 h-3 text-indigo-600" /> Coincidencias de Clientes ({clientSuggestions.length})
                                                        </span>
                                                        <div className="flex items-center gap-2">
                                                            <button
                                                                type="button"
                                                                onClick={() => setFullScreenCoincidences('client')}
                                                                className="px-2 py-0.5 bg-indigo-100/80 hover:bg-indigo-200 text-indigo-700 rounded-lg transition-colors flex items-center gap-1 text-[9px] font-black uppercase shadow-2xs"
                                                                title="Pantalla Completa"
                                                            >
                                                                <Maximize2 className="w-3 h-3" />
                                                                <span>Ampliar</span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => setShowClientSuggestions(false)}
                                                                className="text-[9px] font-bold text-slate-400 hover:text-slate-600 uppercase"
                                                            >
                                                                Cerrar
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 bg-slate-50/50 p-1.5 space-y-1">
                                                        {clientSuggestions.slice(0, 5).map((c) => {
                                                            const normTyped = removeAccents(clientName.trim().toUpperCase());
                                                            const normName = removeAccents(c.name.trim().toUpperCase());
                                                            const isExact = normName === normTyped;

                                                            return (
                                                                <div
                                                                    key={c.id}
                                                                    className="p-3 bg-white rounded-xl shadow-2xs hover:bg-indigo-50/40 transition-colors flex flex-col gap-2 border border-slate-100"
                                                                >
                                                                    {/* Nombre Completo */}
                                                                    <div className="flex items-start gap-2.5">
                                                                        <div className="w-7 h-7 rounded-full bg-indigo-100 text-indigo-700 flex items-center justify-center font-black text-xs flex-shrink-0 mt-0.5 shadow-2xs">
                                                                            {c.name.charAt(0)}
                                                                        </div>
                                                                        <div className="min-w-0 flex-1">
                                                                            <p className="font-black text-slate-900 text-xs uppercase leading-snug break-words whitespace-normal tracking-tight">
                                                                                {c.name}
                                                                            </p>
                                                                            {isExact && (
                                                                                <span className="inline-block mt-0.5 bg-amber-100 text-amber-800 text-[8.5px] px-2 py-0.5 rounded-full font-black uppercase">
                                                                                    Coincidencia Exacta
                                                                                </span>
                                                                            )}
                                                                        </div>
                                                                    </div>

                                                                    {/* Domicilio, Celular, Supervisora */}
                                                                    <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100/80 text-[10px] space-y-1 text-slate-600">
                                                                        <div className="flex items-center gap-1.5">
                                                                            <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                            <span className="font-semibold text-slate-500 uppercase">Dom:</span>
                                                                            <span className="font-bold text-slate-800 uppercase break-words flex-1">{c.address || 'Sin domicilio'}</span>
                                                                        </div>
                                                                        <div className="grid grid-cols-2 gap-2 pt-0.5">
                                                                            <div className="flex items-center gap-1.5">
                                                                                <Smartphone className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                                <span className="font-semibold text-slate-500 uppercase">Cel:</span>
                                                                                <span className="font-bold text-slate-800 font-mono">{c.cellphone || 'Sin celular'}</span>
                                                                            </div>
                                                                            <div className="flex items-center gap-1.5">
                                                                                <User className="w-3 h-3 text-indigo-500 flex-shrink-0" />
                                                                                <span className="font-semibold text-slate-500 uppercase">Sup:</span>
                                                                                <span className="font-black text-indigo-700 uppercase truncate">{c.supervisorName}</span>
                                                                            </div>
                                                                        </div>
                                                                    </div>

                                                                    {/* Renewal button disabled inside Edit modal to prevent hijacking the edited record */}
                                                                    {!editingClient && (
                                                                        <div className="flex items-center justify-end gap-2 pt-1 border-t border-slate-100/80">
                                                                            <button
                                                                                type="button"
                                                                                onClick={() => {
                                                                                    setShowClientSuggestions(false);
                                                                                    handleSelectRenewalClient(c);
                                                                                }}
                                                                                className="w-full py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl font-black text-[10px] uppercase transition-colors shadow-xs flex items-center justify-center gap-1.5 active:scale-98"
                                                                            >
                                                                                <RefreshCw className="w-3.5 h-3.5" />
                                                                                Hacer Renovación con este Cliente
                                                                            </button>
                                                                        </div>
                                                                    )}
                                                                </div>
                                                            );
                                                        })}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                        <input type="text" value={clientAddress} onChange={e => setClientAddress(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow uppercase" placeholder="Domicilio" />
                                        <div className="grid grid-cols-2 gap-3">
                                            <input type="number" inputMode="numeric" value={creditAmount} onChange={e => setCreditAmount(e.target.value)} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow" placeholder="Monto $" />
                                            <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={cellphone} onChange={e => setCellphone(e.target.value.replace(/\D/g, ''))} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-indigo-500 outline-none transition-shadow" placeholder="Celular" />
                                        </div>
                                    </div>
                                </div>

                                <div className="space-y-3">
                                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-green-500 pl-3 flex items-center gap-2">
                                        <Package className="w-4 h-4 text-green-500" /> GARANTIAS DEL CLIENTE ({guarantees.length})
                                    </h4>

                                    <div className="flex flex-col gap-3">
                                        <input
                                            type="text"
                                            value={newGuarantee}
                                            onChange={e => setNewGuarantee(e.target.value.toUpperCase())}
                                            onKeyDown={(e) => e.key === 'Enter' && handleAddGuarantee()}
                                            className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-green-500 outline-none transition-shadow uppercase text-sm"
                                            placeholder="Ej: TV Samsung 50 pulgadas"
                                        />
                                        <button
                                            onClick={handleAddGuarantee}
                                            className="w-full py-3 bg-green-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-green-700 active:scale-95 transition-all"
                                        >
                                            <Plus className="w-4 h-4" /> Agregar Artículo
                                        </button>
                                    </div>

                                    <div className="space-y-2 mt-2">
                                        {guarantees.length === 0 ? (
                                            <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">
                                                Sin garantías registradas
                                            </p>
                                        ) : (
                                            guarantees.map((g, i) => (
                                                <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center animate-in slide-in-from-bottom-1">
                                                    <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                    <button
                                                        onClick={() => setGuarantees(guarantees.filter((_, idx) => idx !== i))}
                                                        className="p-2 text-red-500 rounded-lg hover:bg-red-55"
                                                    >
                                                        <Trash2 className="w-4 h-4" />
                                                    </button>
                                                </div>
                                            ))
                                        )}
                                    </div>
                                </div>

                                {supervisor.canEditPhotos && (requireFacade || requireClientPhoto) && (
                                    <div className="space-y-4">
                                        <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-indigo-500 pl-3">Fotografías del Cliente</h4>
                                        <div className="grid grid-cols-2 gap-3">
                                            {/* FACHADA CLIENTE */}
                                            {requireFacade && (
                                                <div className="space-y-2">
                                                    <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest px-1">Fachada</p>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => {
                                                        const el = document.getElementById('edit-facade-input');
                                                        if (el) (el as HTMLInputElement).click();
                                                    }}>
                                                        {facadePreview ? <img src={facadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-indigo-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        <input id="edit-facade-input" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setFacadeFile(file);
                                                                setFacadePreview(URL.createObjectURL(file));
                                                            }
                                                        }} />
                                                    </div>
                                                </div>
                                            )}

                                            {/* FOTO CLIENTE */}
                                            {requireClientPhoto && (
                                                <div className="space-y-2">
                                                    <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest px-1">Foto Personal</p>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => {
                                                        const el = document.getElementById('edit-client-input');
                                                        if (el) (el as HTMLInputElement).click();
                                                    }}>
                                                        {clientPhotoPreview ? <img src={clientPhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-indigo-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        <input id="edit-client-input" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setClientPhotoFile(file);
                                                                setClientPhotoPreview(URL.createObjectURL(file));
                                                            }
                                                        }} />
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}

                                <div className="space-y-3">
                                    <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-amber-500 pl-3 flex items-center gap-2">
                                        <MessageSquare className="w-4 h-4 text-amber-500" /> Comentarios Extras (Opcional)
                                    </h4>
                                    <textarea
                                        value={clientComments}
                                        onChange={e => setClientComments(e.target.value.toUpperCase())}
                                        className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-amber-500 outline-none transition-shadow uppercase text-sm min-h-[80px]"
                                        placeholder="Ej: Trabaja en la zapatería del centro, portón café..."
                                    />
                                </div>
                            </div>

                            {/* SECCIÓN AVAL */}
                            <div className="space-y-6 bg-gradient-to-br from-blue-50/70 via-sky-50/40 to-indigo-50/30 p-6 rounded-[2rem] border border-blue-200/80 shadow-sm animate-in zoom-in-95">
                                <h3 className="text-sm font-black text-blue-900 uppercase tracking-wider flex items-center justify-between w-full">
                                    <span className="flex items-center gap-2">
                                        <User className="w-4 h-4 text-blue-600" /> DATOS DEL AVAL
                                    </span>
                                    {(() => {
                                        const pct = getAvalFormProgress();
                                        const styles = getProgressStyles(pct);
                                        return (
                                            <span className={`flex items-center gap-2 border px-2 py-0.5 rounded-full text-[8.5px] font-black transition-colors ${styles.pill}`}>
                                                <span className={`w-20 h-1 rounded-full overflow-hidden block ${styles.barBg}`}>
                                                    <span className={`h-full block transition-all duration-300 ${styles.barFill}`} style={{ width: `${pct}%` }}></span>
                                                </span>
                                                {pct}%
                                            </span>
                                        );
                                    })()}
                                </h3>

                                <div className="space-y-4">
                                    {/* AVAL 1 */}
                                    <div className="space-y-3 bg-white p-5 rounded-3xl border border-blue-100">
                                        <div className="flex items-center justify-between px-1">
                                            <p className="text-[9px] font-black text-blue-600 uppercase tracking-widest">Aval Principal</p>
                                            <label className="flex items-center gap-2 cursor-pointer group">
                                                <input
                                                    type="checkbox"
                                                    checked={aval1IsClient}
                                                    onChange={e => {
                                                        setAval1IsClient(e.target.checked);
                                                        if (!e.target.checked) setAval1SelectedClient(null);
                                                    }}
                                                    className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-slate-300"
                                                />
                                                <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest group-hover:text-blue-600 transition-colors">¿Es cliente?</span>
                                            </label>
                                        </div>

                                        <div className="relative">
                                            <input
                                                type="text"
                                                value={avalName}
                                                onChange={e => {
                                                    const val = removeAccents(e.target.value).toUpperCase();
                                                    setAvalName(val);
                                                    if (aval1IsClient) setAval1IsClient(false);
                                                    setIgnoredAvalNames([]);
                                                    setShowAvalSuggestions(true);
                                                }}
                                                onFocus={() => setShowAvalSuggestions(true)}
                                                className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase"
                                                placeholder="Nombre completo"
                                            />

                                            {/* DROPDOWN DE COINCIDENCIAS PARA AVAL EN EDICIÓN */}
                                            {showAvalSuggestions && avalSuggestions.length > 0 && (
                                                <div className="absolute z-[60] left-0 right-0 top-full mt-1 bg-white border border-blue-100 rounded-2xl shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
                                                    <div className="bg-gradient-to-r from-blue-50 to-indigo-50 px-4 py-2 border-b border-blue-100 flex items-center justify-between">
                                                        <span className="text-[10px] font-black text-blue-900 uppercase tracking-wider flex items-center gap-1.5">
                                                            <UserCheck className="w-3 h-3 text-blue-600" /> Coincidencias de Avales ({avalSuggestions.length})
                                                        </span>
                                                        <div className="flex items-center gap-2">
                                                            <button
                                                                type="button"
                                                                onClick={() => setFullScreenCoincidences('aval')}
                                                                className="px-2 py-0.5 bg-blue-100/80 hover:bg-blue-200 text-blue-700 rounded-lg transition-colors flex items-center gap-1 text-[9px] font-black uppercase shadow-2xs"
                                                                title="Pantalla Completa"
                                                            >
                                                                <Maximize2 className="w-3 h-3" />
                                                                <span>Ampliar</span>
                                                            </button>
                                                            <button
                                                                type="button"
                                                                onClick={() => setShowAvalSuggestions(false)}
                                                                className="text-[9px] font-bold text-slate-400 hover:text-slate-600 uppercase"
                                                            >
                                                                Cerrar
                                                            </button>
                                                        </div>
                                                    </div>
                                                    <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 bg-slate-50/50 p-1.5 space-y-1">
                                                        {avalSuggestions.slice(0, 5).map((c) => (
                                                            <div
                                                                key={c.id}
                                                                className="p-3 bg-white rounded-xl shadow-2xs hover:bg-blue-50/40 transition-colors flex flex-col gap-2 border border-slate-100"
                                                            >
                                                                {/* Nombre del Aval */}
                                                                <div className="flex items-start gap-2.5">
                                                                    <div className="w-7 h-7 rounded-full bg-blue-100 text-blue-700 flex items-center justify-center font-black text-xs flex-shrink-0 mt-0.5 shadow-2xs">
                                                                        {c.name.charAt(0)}
                                                                    </div>
                                                                    <div className="min-w-0 flex-1">
                                                                        <p className="font-black text-slate-900 text-xs uppercase leading-snug break-words whitespace-normal tracking-tight">
                                                                            {c.name}
                                                                        </p>
                                                                        <span className="inline-block mt-0.5 text-[8.5px] font-extrabold text-blue-600 bg-blue-50 px-2 py-0.5 rounded-full uppercase border border-blue-100">
                                                                            Aval Registrado
                                                                        </span>
                                                                    </div>
                                                                </div>

                                                                {/* Domicilio del Aval, Celular del Aval, Supervisora */}
                                                                <div className="bg-slate-50 p-2.5 rounded-xl border border-slate-100/80 text-[10px] space-y-1 text-slate-600">
                                                                    <div className="flex items-center gap-1.5">
                                                                        <MapPin className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                        <span className="font-semibold text-slate-500 uppercase">Dom:</span>
                                                                        <span className="font-bold text-slate-800 uppercase break-words flex-1">{c.address || 'Sin domicilio'}</span>
                                                                    </div>
                                                                    <div className="grid grid-cols-2 gap-2 pt-0.5">
                                                                        <div className="flex items-center gap-1.5">
                                                                            <Smartphone className="w-3 h-3 text-slate-400 flex-shrink-0" />
                                                                            <span className="font-semibold text-slate-500 uppercase">Cel:</span>
                                                                            <span className="font-bold text-slate-800 font-mono">{c.cellphone || 'Sin celular'}</span>
                                                                        </div>
                                                                        <div className="flex items-center gap-1.5">
                                                                            <User className="w-3 h-3 text-blue-500 flex-shrink-0" />
                                                                            <span className="font-semibold text-slate-500 uppercase">Sup:</span>
                                                                            <span className="font-black text-blue-700 uppercase truncate">{c.supervisorName}</span>
                                                                        </div>
                                                                    </div>
                                                                </div>

                                                                {/* Botón */}
                                                                <div className="flex items-center justify-end pt-1 border-t border-slate-100/80">
                                                                    <button
                                                                        type="button"
                                                                        onClick={() => handleSelectAvalCandidate(c.sourceClient, c.name, c.address, c.cellphone, c.facadeUrl, c.photoUrl)}
                                                                        className="w-full sm:w-auto px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl font-black text-[10px] uppercase transition-colors shadow-xs text-center"
                                                                    >
                                                                        Usar este Aval
                                                                    </button>
                                                                </div>
                                                            </div>
                                                        ))}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                        <input type="text" value={avalAddress} onChange={e => setAvalAddress(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                        <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={avalCellphone} onChange={e => setAvalCellphone(e.target.value.replace(/\D/g, ''))} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                        {/* Garantías del Aval 1 */}
                                        <div className="space-y-3 pt-2 border-t border-slate-100">
                                            <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval</p>
                                            <div className="flex flex-col gap-3">
                                                <input
                                                    type="text"
                                                    value={newAval1Guarantee}
                                                    onChange={e => setNewAval1Guarantee(e.target.value.toUpperCase())}
                                                    onKeyDown={(e) => e.key === 'Enter' && handleAddAval1Guarantee()}
                                                    className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                                    placeholder="Ej: Moto Italika 125cc"
                                                />
                                                <button
                                                    onClick={handleAddAval1Guarantee}
                                                    className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all"
                                                >
                                                    <Plus className="w-4 h-4" /> Agregar Artículo
                                                </button>
                                            </div>
                                            <div className="space-y-2 mt-2">
                                                {aval1Guarantees.length === 0 ? (
                                                    <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                                ) : (
                                                    aval1Guarantees.map((g, i) => (
                                                        <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                            <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                            <button onClick={() => setAval1Guarantees(aval1Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                        </div>
                                                    ))
                                                )}
                                            </div>
                                        </div>
                                    </div>

                                    {/* AVAL 2 */}
                                    {requiredAvales >= 2 && (
                                        <div className="space-y-3 bg-white p-5 rounded-3xl border border-blue-100 animate-in slide-in-from-top-2">
                                            <div className="flex items-center justify-between px-1">
                                                <p className="text-[9px] font-black text-blue-600 uppercase tracking-widest">Segundo Aval (Requerido)</p>
                                                <label className="flex items-center gap-2 cursor-pointer group">
                                                    <input
                                                        type="checkbox"
                                                        checked={aval2IsClient}
                                                        onChange={e => {
                                                            setAval2IsClient(e.target.checked);
                                                            if (!e.target.checked) setAval2SelectedClient(null);
                                                        }}
                                                        className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500 border-blue-200"
                                                    />
                                                    <span className="text-[9px] font-black text-slate-500 uppercase tracking-widest group-hover:text-blue-600 transition-colors">¿Es cliente?</span>
                                                </label>
                                            </div>

                                            {aval2IsClient && (
                                                <div className="space-y-2 animate-in fade-in zoom-in-95 duration-200">
                                                    <div className="relative">
                                                        <input
                                                            type="text"
                                                            value={aval2Search}
                                                            onChange={e => setAval2Search(e.target.value)}
                                                            className="w-full p-4 pl-10 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-slate-50 placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none"
                                                            placeholder="Buscar cliente o aval..."
                                                        />
                                                        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                                                    </div>
                                                    {aval2Search.length > 0 && (
                                                        <div className="max-h-[150px] overflow-y-auto border border-slate-100 rounded-2xl bg-white shadow-xl divide-y divide-slate-50 scrollbar-hide z-[10]">
                                                            {financieraGuarantorCandidates
                                                                .filter(c => c.name.toUpperCase().includes(aval2Search.toUpperCase()))
                                                                .map((c, idx) => (
                                                                    <button
                                                                        key={idx}
                                                                        type="button"
                                                                        onClick={() => {
                                                                            setAval2SelectedClient({ id: 'AUTO', name: c.name, address: c.address, cellphone: c.cellphone, facadeUrl: c.facadeUrl, clientPhotoUrl: c.photoUrl } as any);
                                                                            setAval2Name(c.name);
                                                                            setAval2Address(c.address || '');
                                                                            setAval2Cellphone(c.cellphone || '');
                                                                            setAval2Search('');
                                                                        }}
                                                                        className="w-full p-3 text-left hover:bg-blue-50 transition-colors flex items-center justify-between group"
                                                                    >
                                                                        <div className="flex flex-col">
                                                                            <span className="font-black text-slate-800 text-[10px] uppercase">{c.name}</span>
                                                                            <span className="text-[8px] text-slate-400 font-mono">{c.cellphone}</span>
                                                                        </div>
                                                                        <UserCheck className="w-4 h-4 text-slate-300 group-hover:text-blue-500 transition-colors" />
                                                                    </button>
                                                                ))}
                                                        </div>
                                                    )}
                                                </div>
                                            )}

                                            <input type="text" value={aval2Name} onChange={e => { setAval2Name(e.target.value.toUpperCase()); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Nombre completo" />
                                            <input type="text" value={aval2Address} onChange={e => { setAval2Address(e.target.value.toUpperCase()); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                            <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={aval2Cellphone} onChange={e => { setAval2Cellphone(e.target.value.replace(/\D/g, '')); if (aval2IsClient) setAval2IsClient(false); }} className="w-full p-4 border border-blue-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                            {/* Garantías del Aval 2 */}
                                            <div className="space-y-3 pt-2 border-t border-slate-100">
                                                <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval 2</p>
                                                <div className="flex flex-col gap-3">
                                                    <input
                                                        type="text"
                                                        value={newAval2Guarantee}
                                                        onChange={e => setNewAval2Guarantee(e.target.value.toUpperCase())}
                                                        onKeyDown={(e) => e.key === 'Enter' && handleAddAval2Guarantee()}
                                                        className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                                        placeholder="Garantía de Aval 2"
                                                    />
                                                    <button onClick={handleAddAval2Guarantee} className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all">
                                                        <Plus className="w-4 h-4" /> Agregar Artículo
                                                    </button>
                                                </div>
                                                <div className="space-y-2 mt-2">
                                                    {aval2Guarantees.length === 0 ? (
                                                        <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                                    ) : (
                                                        aval2Guarantees.map((g, i) => (
                                                            <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                                <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                                <button onClick={() => setAval2Guarantees(aval2Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                            </div>
                                                        ))
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    )}

                                    {/* AVAL 3 */}
                                    {requiredAvales >= 3 && (
                                        <div className="space-y-3 bg-white p-5 rounded-3xl border border-blue-100 animate-in slide-in-from-top-2">
                                            <p className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Tercer Aval (Requerido)</p>
                                            <input type="text" value={aval3Name} onChange={e => setAval3Name(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Nombre completo" />
                                            <input type="text" value={aval3Address} onChange={e => setAval3Address(e.target.value.toUpperCase())} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none uppercase" placeholder="Domicilio completo" />
                                            <input type="tel" inputMode="numeric" pattern="[0-9]*" maxLength={10} value={aval3Cellphone} onChange={e => setAval3Cellphone(e.target.value.replace(/\D/g, ''))} className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none" placeholder="Celular" />

                                            {/* Garantías del Aval 3 */}
                                            <div className="space-y-3 pt-2 border-t border-slate-100">
                                                <p className="text-[10px] font-black text-slate-500 uppercase tracking-widest">Garantías del Aval 3</p>
                                                <div className="flex flex-col gap-3">
                                                    <input
                                                        type="text"
                                                        value={newAval3Guarantee}
                                                        onChange={e => setNewAval3Guarantee(e.target.value.toUpperCase())}
                                                        onKeyDown={(e) => e.key === 'Enter' && handleAddAval3Guarantee()}
                                                        className="w-full p-4 border border-slate-200 rounded-2xl font-bold text-slate-900 bg-white placeholder-slate-400 focus:ring-2 focus:ring-blue-500 outline-none transition-shadow uppercase text-sm"
                                                        placeholder="Garantía de Aval 3"
                                                    />
                                                    <button onClick={handleAddAval3Guarantee} className="w-full py-3 bg-blue-600 text-white rounded-xl font-black uppercase text-[10px] tracking-widest shadow-md flex items-center justify-center gap-2 hover:bg-blue-700 active:scale-95 transition-all">
                                                        <Plus className="w-4 h-4" /> Agregar Artículo
                                                    </button>
                                                </div>
                                                <div className="space-y-2 mt-2">
                                                    {aval3Guarantees.length === 0 ? (
                                                        <p className="text-center text-[10px] text-slate-400 font-bold uppercase py-2 opacity-50 border-2 border-dashed border-slate-200 rounded-xl">Sin garantías registradas</p>
                                                    ) : (
                                                        aval3Guarantees.map((g, i) => (
                                                            <div key={i} className="bg-white p-2 rounded-xl border border-slate-200 shadow-sm flex justify-between items-center">
                                                                <span className="text-xs font-black text-slate-700 uppercase truncate">{g}</span>
                                                                <button onClick={() => setAval3Guarantees(aval3Guarantees.filter((_, idx) => idx !== i))} className="p-2 text-red-500 rounded-lg hover:bg-red-55"><Trash2 className="w-4 h-4" /></button>
                                                            </div>
                                                        ))
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    )}
                                </div>

                                {supervisor.canEditPhotos && (requireGuarantorFacade || requireGuarantorPhoto) && (
                                    <div className="space-y-4 bg-white p-5 rounded-3xl border border-blue-100">
                                        <h4 className="text-[10px] font-black text-slate-400 uppercase tracking-widest border-l-4 border-emerald-500 pl-3">Fotografías del Aval</h4>
                                        <div className="grid grid-cols-2 gap-3">
                                            {/* FACHADA AVAL */}
                                            {requireGuarantorFacade && (
                                                <div className="space-y-2">
                                                    <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest px-1">Fachada</p>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => {
                                                        const el = document.getElementById('edit-aval-facade-input');
                                                        if (el) (el as HTMLInputElement).click();
                                                    }}>
                                                        {avalFacadePreview ? <img src={avalFacadePreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><Home className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        <input id="edit-aval-facade-input" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setAvalFacadeFile(file);
                                                                setAvalFacadePreview(URL.createObjectURL(file));
                                                            }
                                                        }} />
                                                    </div>
                                                </div>
                                            )}

                                            {/* FOTO AVAL */}
                                            {requireGuarantorPhoto && (
                                                <div className="space-y-2">
                                                    <p className="text-[9px] font-black text-slate-500 uppercase tracking-widest px-1">Foto Personal (Opcional)</p>
                                                    <div className="aspect-square border-4 border-dashed border-slate-100 rounded-3xl flex items-center justify-center bg-white overflow-hidden cursor-pointer relative group" onClick={() => {
                                                        const el = document.getElementById('edit-aval-person-input');
                                                        if (el) (el as HTMLInputElement).click();
                                                    }}>
                                                        {avalPhotoPreview ? <img src={avalPhotoPreview} className="w-full h-full object-cover" /> : <div className="text-center p-4"><User className="w-8 h-8 text-blue-400 mx-auto mb-1" /><p className="text-[8px] font-black text-slate-400 uppercase">Tocar</p></div>}
                                                        <input id="edit-aval-person-input" type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => {
                                                            const file = e.target.files?.[0];
                                                            if (file) {
                                                                setAvalPhotoFile(file);
                                                                setAvalPhotoPreview(URL.createObjectURL(file));
                                                            }
                                                        }} />
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    </div>
                                )}
                            </div>

                            <button
                                disabled={isUploading}
                                onClick={handleUpdateClientData}
                                className="w-full py-5 bg-indigo-600 text-white rounded-2xl font-black uppercase text-xs tracking-widest shadow-2xl shadow-indigo-100 flex items-center justify-center gap-3 transition-all active:scale-95 disabled:opacity-50"
                            >
                                {isUploading ? <Loader2 className="animate-spin w-5 h-5" /> : <Check className="w-5 h-5" />}
                                Guardar Cambios
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* MODAL HISTORIAL Y DETALLES DEL CLIENTE (SUPERVISOR) - ULTRA COMPACTO (previo en e841bf8) */}
            <AnimatePresence>
                {selectedClientHistory && (() => {
                    const clientDetailPct = getClientDetailProgress(selectedClientHistory);
                    const clientPctStyles = getProgressStyles(clientDetailPct);
                    const avalDetailPct = getAvalDetailProgress(selectedClientHistory);
                    const avalPctStyles = getProgressStyles(avalDetailPct);
                    const modalAvalList = (selectedClientHistory.avales && selectedClientHistory.avales.length > 0)
                        ? selectedClientHistory.avales
                        : [{
                            name: selectedClientHistory.avalName,
                            address: selectedClientHistory.avalAddress,
                            cellphone: selectedClientHistory.avalCellphone,
                            facadeUrl: selectedClientHistory.avalFacadeUrl,
                            photoUrl: selectedClientHistory.avalPhotoUrl,
                            latitude: selectedClientHistory.avalLatitude,
                            longitude: selectedClientHistory.avalLongitude,
                            visitTimestamp: selectedClientHistory.avalVisitTimestamp,
                            guarantees: []
                        }];
                    const clientVisitsHistory = visits
                        .filter(v => v.clientId === selectedClientHistory.id)
                        .sort((a, b) => b.timestamp - a.timestamp);
                    const formattedCredit = typeof selectedClientHistory.creditAmount === 'number'
                        ? selectedClientHistory.creditAmount.toLocaleString('es-MX')
                        : (selectedClientHistory.creditAmount || '0');

                    return (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        onClick={() => setSelectedClientHistory(null)}
                        className="fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4 backdrop-blur-sm"
                    >
                        <motion.div
                            initial={{ y: "100%" }}
                            animate={{ y: 0 }}
                            exit={{ y: "100%" }}
                            transition={{ type: "spring", damping: 25, stiffness: 220 }}
                            onClick={(e) => e.stopPropagation()}
                            className="bg-white rounded-t-3xl sm:rounded-2xl shadow-2xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden"
                        >
                            {/* Sticky Compact Header */}
                            <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-100 flex items-center justify-between gap-2 flex-shrink-0">
                                <div className="flex items-center gap-2.5 min-w-0">
                                    {selectedClientHistory.clientPhotoUrl ? (
                                        <div
                                            onClick={() => setFullPhotoUrl(selectedClientHistory.clientPhotoUrl || null)}
                                            className="w-9 h-9 rounded-xl overflow-hidden border border-slate-200 flex-shrink-0 cursor-pointer shadow-xs"
                                        >
                                            <CachedImage src={selectedClientHistory.clientPhotoUrl} className="w-full h-full object-cover" />
                                        </div>
                                    ) : (
                                        <div className="w-9 h-9 bg-indigo-600 rounded-xl flex items-center justify-center text-white shadow-xs flex-shrink-0">
                                            <User className="w-4 h-4" />
                                        </div>
                                    )}
                                    <div className="min-w-0">
                                        <h3 className="text-[13px] font-black text-slate-900 uppercase tracking-tight truncate">
                                            {selectedClientHistory.name}
                                        </h3>
                                        <p className="text-[9px] font-bold text-slate-400 font-mono uppercase flex items-center gap-1.5">
                                            <span>{selectedClientHistory.id}</span>
                                            {selectedClientHistory.isArchived && (
                                                <span className="px-1 py-0.5 bg-rose-100 text-rose-700 rounded text-[7px] font-black leading-none border border-rose-200">
                                                    Archivado
                                                </span>
                                            )}
                                        </p>
                                    </div>
                                </div>
                                <div className="flex items-center gap-1 flex-shrink-0">
                                    {selectedClientHistory.isArchived && (supervisor.canArchiveClients || supervisor.canEditClients) && (
                                        <button
                                            onClick={() => handleUnarchiveClient(selectedClientHistory)}
                                            className="px-2 py-1.5 text-white bg-emerald-600 rounded-lg hover:bg-emerald-700 transition-colors flex items-center gap-1 text-[8.5px] font-black uppercase"
                                            title="Desarchivar y mover al ciclo actual"
                                        >
                                            <RefreshCw className="w-3 h-3" /> Desarchivar
                                        </button>
                                    )}
                                    {supervisor.canEditClients && (
                                        <button
                                            onClick={() => openEditModal(selectedClientHistory)}
                                            className="p-1.5 text-indigo-600 bg-indigo-50 border border-indigo-100 rounded-lg hover:bg-indigo-100 transition-colors"
                                            title="Editar cliente"
                                        >
                                            <Pencil className="w-4 h-4" />
                                        </button>
                                    )}
                                    <button
                                        onClick={() => setSelectedClientHistory(null)}
                                        className="p-1.5 text-slate-400 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
                                        title="Cerrar"
                                    >
                                        <X className="w-4 h-4" />
                                    </button>
                                </div>
                            </div>

                            <div className="overflow-y-auto flex-1 p-3 space-y-2.5">
                                {/* SECCIÓN CLIENTE COMPACTA */}
                                <div className="p-3 rounded-2xl bg-indigo-50/50 border border-indigo-100 space-y-2">
                                    <div className="flex items-center justify-between border-b border-indigo-100/80 pb-1.5">
                                        <span className="text-[10px] font-black text-indigo-900 uppercase tracking-wider flex items-center gap-1">
                                            <User className="w-3.5 h-3.5 text-indigo-600" /> Cliente
                                        </span>
                                        <span className={`flex items-center gap-1.5 border px-2 py-0.5 rounded-full text-[8px] font-black ${clientPctStyles.pill}`}>
                                            <span className={`w-14 h-1 rounded-full overflow-hidden block ${clientPctStyles.barBg}`}>
                                                <span className={`h-full block ${clientPctStyles.barFill}`} style={{ width: `${clientDetailPct}%` }} />
                                            </span>
                                            {clientDetailPct}%
                                        </span>
                                    </div>

                                    {/* Crédito & Celular unidos en 1 barra */}
                                    <div className="grid grid-cols-2 divide-x divide-slate-100 bg-white rounded-xl border border-indigo-100/80 overflow-hidden">
                                        <div className="px-2.5 py-1.5 flex items-center justify-between gap-1">
                                            <span className="text-[8px] font-black text-slate-400 uppercase flex items-center gap-0.5">
                                                <DollarSign className="w-2.5 h-2.5 text-indigo-500" /> Crédito
                                            </span>
                                            <span className="text-xs font-black text-slate-900 tabular-nums">${formattedCredit}</span>
                                        </div>
                                        <div className="px-2.5 py-1.5 flex items-center justify-between gap-1 min-w-0">
                                            <span className="text-[8px] font-black text-slate-400 uppercase flex items-center gap-0.5 flex-shrink-0">
                                                <Smartphone className="w-2.5 h-2.5 text-indigo-500" /> Cel
                                            </span>
                                            {selectedClientHistory.cellphone ? (
                                                <a href={`tel:${selectedClientHistory.cellphone}`} className="text-[11px] font-black font-mono text-indigo-600 hover:underline truncate">
                                                    {selectedClientHistory.cellphone}
                                                </a>
                                            ) : (
                                                <span className="text-[10px] font-bold text-slate-400">N/A</span>
                                            )}
                                        </div>
                                    </div>

                                    {/* Domicilio inline + GPS */}
                                    <div className="px-2.5 py-1.5 bg-white rounded-xl border border-indigo-100/80 flex items-center justify-between gap-2">
                                        <div className="flex items-start gap-1.5 min-w-0 flex-1">
                                            <MapPin className="w-3 h-3 text-indigo-500 flex-shrink-0 mt-0.5" />
                                            <p className={`text-[10px] uppercase leading-snug ${selectedClientHistory.address ? 'font-bold text-slate-700' : 'italic text-slate-400'}`}>
                                                {selectedClientHistory.address || 'Sin domicilio'}
                                            </p>
                                        </div>
                                        {selectedClientHistory.latitude && (
                                            <a
                                                href={`https://www.google.com/maps/search/?api=1&query=${selectedClientHistory.latitude},${selectedClientHistory.longitude}`}
                                                target="_blank"
                                                className="flex-shrink-0 inline-flex items-center gap-1 px-2 py-1 bg-indigo-50 text-indigo-700 hover:bg-indigo-100 rounded-lg text-[8px] font-black uppercase border border-indigo-100"
                                            >
                                                <Navigation className="w-2.5 h-2.5" /> GPS
                                            </a>
                                        )}
                                    </div>

                                    {/* Garantías compactas */}
                                    <div className="flex items-start gap-1.5 flex-wrap px-0.5">
                                        <span className="text-[8px] font-black text-slate-500 uppercase flex items-center gap-1 py-0.5 flex-shrink-0">
                                            <Package className="w-2.5 h-2.5 text-emerald-600" />
                                            Gar. ({countEffectiveGuarantees(selectedClientHistory.guarantees)}):
                                        </span>
                                        {!selectedClientHistory.guarantees || selectedClientHistory.guarantees.length === 0 ? (
                                            <span className="text-[9px] text-slate-400 italic py-0.5">Sin garantías</span>
                                        ) : (
                                            selectedClientHistory.guarantees.map((g, gi) => (
                                                <span key={gi} className="px-1.5 py-0.5 bg-emerald-50 border border-emerald-200/70 text-[8.5px] font-bold text-emerald-800 rounded uppercase leading-none">
                                                    {typeof g === 'string' ? g : (g?.description || '')}
                                                </span>
                                            ))
                                        )}
                                    </div>

                                    {/* Fotos compactas respetando proporción original */}
                                    {(requireFacade || requireClientPhoto) && (
                                        <div className="flex flex-wrap items-start gap-2">
                                            {requireFacade && (
                                                <div className="relative inline-flex flex-col rounded-xl overflow-hidden border border-indigo-100 bg-white shadow-2xs min-w-[80px] max-w-full">
                                                    <div className="flex items-center justify-between gap-2 px-2 py-1 bg-slate-50/90 border-b border-indigo-50 whitespace-nowrap">
                                                        <span className="text-[7px] font-black text-slate-500 uppercase leading-none">Fachada</span>
                                                        {supervisor.canEditPhotos && (
                                                            <label
                                                                onClick={(e) => e.stopPropagation()}
                                                                className="text-[7px] font-black text-indigo-600 hover:underline uppercase leading-none cursor-pointer"
                                                            >
                                                                Editar
                                                                <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => e.target.files?.[0] && handleUpdatePhoto(selectedClientHistory.id, 'facadeUrl', e.target.files[0])} />
                                                            </label>
                                                        )}
                                                    </div>
                                                    <div
                                                        className={`relative flex items-center justify-center bg-slate-50/60 ${selectedClientHistory.facadeUrl ? 'cursor-pointer' : 'w-[96px] h-[72px]'}`}
                                                        onClick={() => selectedClientHistory.facadeUrl && setFullPhotoUrl(selectedClientHistory.facadeUrl || null)}
                                                    >
                                                        {isUploading && <div className="absolute inset-0 bg-white/60 z-20 flex items-center justify-center"><Loader2 className="w-4 h-4 animate-spin text-indigo-600" /></div>}
                                                        {selectedClientHistory.facadeUrl ? (
                                                            <CachedImage
                                                                src={selectedClientHistory.facadeUrl}
                                                                preserveAspect
                                                                imgClassName="max-h-28 max-w-[148px] w-auto h-auto object-contain"
                                                            />
                                                        ) : (
                                                            <div className="flex flex-col items-center justify-center text-slate-300 gap-0.5">
                                                                <Home className="w-5 h-5" />
                                                                <span className="text-[7px] font-black uppercase">Sin fachada</span>
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                            {requireClientPhoto && (
                                                <div className="relative inline-flex flex-col rounded-xl overflow-hidden border border-indigo-100 bg-white shadow-2xs min-w-[80px] max-w-full">
                                                    <div className="flex items-center justify-between gap-2 px-2 py-1 bg-slate-50/90 border-b border-indigo-50 whitespace-nowrap">
                                                        <span className="text-[7px] font-black text-slate-500 uppercase leading-none">Cliente</span>
                                                        {supervisor.canEditPhotos && (
                                                            <label
                                                                onClick={(e) => e.stopPropagation()}
                                                                className="text-[7px] font-black text-indigo-600 hover:underline uppercase leading-none cursor-pointer"
                                                            >
                                                                Editar
                                                                <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => e.target.files?.[0] && handleUpdatePhoto(selectedClientHistory.id, 'clientPhotoUrl', e.target.files[0])} />
                                                            </label>
                                                        )}
                                                    </div>
                                                    <div
                                                        className={`relative flex items-center justify-center bg-slate-50/60 ${selectedClientHistory.clientPhotoUrl ? 'cursor-pointer' : 'w-[96px] h-[72px]'}`}
                                                        onClick={() => selectedClientHistory.clientPhotoUrl && setFullPhotoUrl(selectedClientHistory.clientPhotoUrl || null)}
                                                    >
                                                        {isUploading && <div className="absolute inset-0 bg-white/60 z-20 flex items-center justify-center"><Loader2 className="w-4 h-4 animate-spin text-indigo-600" /></div>}
                                                        {selectedClientHistory.clientPhotoUrl ? (
                                                            <CachedImage
                                                                src={selectedClientHistory.clientPhotoUrl}
                                                                preserveAspect
                                                                imgClassName="max-h-28 max-w-[148px] w-auto h-auto object-contain"
                                                            />
                                                        ) : (
                                                            <div className="flex flex-col items-center justify-center text-slate-300 gap-0.5">
                                                                <User className="w-5 h-5" />
                                                                <span className="text-[7px] font-black uppercase">Sin foto</span>
                                                            </div>
                                                        )}
                                                    </div>
                                                </div>
                                            )}
                                        </div>
                                    )}

                                    {/* Comentarios compactos */}
                                    <div className={`px-2.5 py-1.5 rounded-xl border flex items-start justify-between gap-2 ${selectedClientHistory.comments ? 'bg-amber-50/80 border-amber-200/80' : 'bg-white/70 border-dashed border-indigo-100'}`}>
                                        <div className="flex items-start gap-1.5 min-w-0 flex-1">
                                            <MessageSquare className="w-3 h-3 text-amber-500 flex-shrink-0 mt-0.5" />
                                            <p className={`text-[9.5px] leading-snug ${selectedClientHistory.comments ? 'font-bold text-amber-900 uppercase' : 'italic text-slate-400'}`}>
                                                {selectedClientHistory.comments ? `"${selectedClientHistory.comments}"` : 'Sin comentarios'}
                                            </p>
                                        </div>
                                        {supervisor.canEditClients && (
                                            <button
                                                onClick={() => { setClientComments(selectedClientHistory.comments || ''); setShowCommentsModal(selectedClientHistory); }}
                                                className="flex-shrink-0 text-[8px] font-black text-indigo-600 uppercase hover:underline"
                                            >
                                                Editar
                                            </button>
                                        )}
                                    </div>
                                </div>

                                {/* SECCIÓN AVALES COMPACTA */}
                                <div className="p-3 rounded-2xl bg-blue-50/40 border border-blue-100 space-y-2">
                                    <div className="flex items-center justify-between border-b border-blue-100/80 pb-1.5">
                                        <span className="text-[10px] font-black text-blue-900 uppercase tracking-wider flex items-center gap-1">
                                            <Users className="w-3.5 h-3.5 text-blue-600" /> Avales ({modalAvalList.length})
                                        </span>
                                        <span className={`flex items-center gap-1.5 border px-2 py-0.5 rounded-full text-[8px] font-black ${avalPctStyles.pill}`}>
                                            <span className={`w-14 h-1 rounded-full overflow-hidden block ${avalPctStyles.barBg}`}>
                                                <span className={`h-full block ${avalPctStyles.barFill}`} style={{ width: `${avalDetailPct}%` }} />
                                            </span>
                                            {avalDetailPct}%
                                        </span>
                                    </div>

                                    <div className="space-y-2">
                                        {modalAvalList.map((aval, idx) => {
                                            const resolved = resolveAvalPhotos(aval.name, aval.facadeUrl, aval.photoUrl);
                                            const displayFacade = resolved.facadeUrl;
                                            const displayPhoto = resolved.photoUrl;
                                            return (
                                                <div key={idx} className="p-2.5 bg-white border border-blue-100/80 rounded-xl space-y-1.5 shadow-2xs">
                                                    {/* Header aval */}
                                                    <div className="flex items-center justify-between gap-2">
                                                        <div className="min-w-0 flex-1">
                                                            <div className="flex items-center gap-1.5">
                                                                <p className="text-[11px] font-black text-slate-900 uppercase truncate">{aval.name || 'NO REGISTRADO'}</p>
                                                                {aval.visitTimestamp && (
                                                                    <span className="flex-shrink-0 text-[7.5px] font-black text-emerald-700 bg-emerald-50 border border-emerald-200 px-1 py-0.5 rounded leading-none flex items-center gap-0.5">
                                                                        <CheckCircle className="w-2.5 h-2.5" /> OK
                                                                    </span>
                                                                )}
                                                            </div>
                                                        </div>
                                                        <div className="flex items-center gap-1 flex-shrink-0">
                                                            <button
                                                                type="button"
                                                                onClick={() => {
                                                                    setTargetAvalClient(selectedClientHistory);
                                                                    setSelectedAvalIndex(idx);
                                                                    setSelectedClientHistory(null);
                                                                    setView('aval_visit');
                                                                }}
                                                                className="px-2 py-1 text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg border border-indigo-100 flex items-center gap-1 text-[8px] font-black uppercase active:scale-95"
                                                                title="Supervisar / Visitar Aval y Garantías"
                                                            >
                                                                <UserCheck className="w-3 h-3" /> Visitar
                                                            </button>
                                                            {aval.latitude && (
                                                                <a
                                                                    href={`https://www.google.com/maps/search/?api=1&query=${aval.latitude},${aval.longitude}`}
                                                                    target="_blank"
                                                                    className="p-1 text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-lg border border-blue-100"
                                                                    title="Ver ubicación del aval"
                                                                >
                                                                    <Navigation className="w-3 h-3" />
                                                                </a>
                                                            )}
                                                        </div>
                                                    </div>

                                                    {/* Domicilio + Teléfono en línea */}
                                                    <div className="flex items-center justify-between gap-2 text-[9.5px]">
                                                        <div className="flex items-start gap-1 min-w-0 flex-1 text-slate-600">
                                                            <MapPin className="w-3 h-3 text-blue-400 flex-shrink-0 mt-0.5" />
                                                            <span className={`uppercase leading-snug ${aval.address ? 'font-semibold' : 'italic text-slate-400'}`}>
                                                                {aval.address || 'Sin domicilio'}
                                                            </span>
                                                        </div>
                                                        {aval.cellphone ? (
                                                            <a href={`tel:${aval.cellphone}`} className="flex-shrink-0 text-[9px] font-mono font-black text-blue-700 bg-blue-50 hover:bg-blue-100 px-1.5 py-0.5 rounded border border-blue-100">
                                                                {aval.cellphone}
                                                            </a>
                                                        ) : (
                                                            <span className="flex-shrink-0 text-[8px] font-bold text-slate-400 bg-slate-50 px-1.5 py-0.5 rounded uppercase">S/N</span>
                                                        )}
                                                    </div>

                                                    {/* Garantías aval compactas */}
                                                    <div className="flex items-start gap-1 flex-wrap">
                                                        <span className="text-[8px] font-black text-slate-500 uppercase flex items-center gap-0.5 py-0.5 flex-shrink-0">
                                                            <Package className="w-2.5 h-2.5 text-emerald-600" />
                                                            Gar. ({countEffectiveGuarantees(aval.guarantees)}):
                                                        </span>
                                                        {!aval.guarantees || aval.guarantees.length === 0 ? (
                                                            <span className="text-[8.5px] text-slate-400 italic py-0.5">Sin garantías</span>
                                                        ) : (
                                                            aval.guarantees.map((g, gi) => (
                                                                <span key={gi} className="px-1.5 py-0.5 bg-emerald-50 border border-emerald-200/70 text-[8.5px] font-bold text-emerald-800 rounded uppercase leading-none">
                                                                    {typeof g === 'string' ? g : (g?.description || '')}
                                                                </span>
                                                            ))
                                                        )}
                                                    </div>

                                                    {/* Fotos compactas respetando proporción original */}
                                                    {(displayFacade || displayPhoto) ? (
                                                        <div className="flex flex-wrap items-start gap-2 pt-0.5">
                                                            <div className={`relative inline-flex flex-col rounded-lg overflow-hidden border bg-white min-w-[78px] max-w-full ${displayFacade ? 'border-blue-100 shadow-2xs' : 'border-dashed border-slate-200'}`}>
                                                                <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 bg-slate-50/90 border-b border-blue-50 whitespace-nowrap">
                                                                    <span className="text-[6.5px] font-black text-slate-500 uppercase leading-none">Fachada</span>
                                                                    {supervisor.canEditPhotos && (
                                                                        <label onClick={(e) => e.stopPropagation()} className="text-[6.5px] font-black text-blue-600 hover:underline uppercase leading-none cursor-pointer">
                                                                            Editar
                                                                            <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => e.target.files?.[0] && handleUpdatePhoto(selectedClientHistory.id, 'avalFacadeUrl', e.target.files[0], idx)} />
                                                                        </label>
                                                                    )}
                                                                </div>
                                                                <div
                                                                    className={`flex items-center justify-center bg-slate-50/60 ${displayFacade ? 'cursor-pointer' : 'w-[84px] h-[64px]'}`}
                                                                    onClick={() => displayFacade && setFullPhotoUrl(displayFacade)}
                                                                >
                                                                    {displayFacade ? (
                                                                        <CachedImage
                                                                            src={displayFacade}
                                                                            preserveAspect
                                                                            imgClassName="max-h-24 max-w-[144px] w-auto h-auto object-contain"
                                                                        />
                                                                    ) : (
                                                                        <span className="text-[7px] font-black text-slate-300 uppercase">Sin fachada</span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                            <div className={`relative inline-flex flex-col rounded-lg overflow-hidden border bg-white min-w-[78px] max-w-full ${displayPhoto ? 'border-blue-100 shadow-2xs' : 'border-dashed border-slate-200'}`}>
                                                                <div className="flex items-center justify-between gap-2 px-1.5 py-0.5 bg-slate-50/90 border-b border-blue-50 whitespace-nowrap">
                                                                    <span className="text-[6.5px] font-black text-slate-500 uppercase leading-none">Persona</span>
                                                                    {supervisor.canEditPhotos && (
                                                                        <label onClick={(e) => e.stopPropagation()} className="text-[6.5px] font-black text-blue-600 hover:underline uppercase leading-none cursor-pointer">
                                                                            Editar
                                                                            <input type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => e.target.files?.[0] && handleUpdatePhoto(selectedClientHistory.id, 'avalPhotoUrl', e.target.files[0], idx)} />
                                                                        </label>
                                                                    )}
                                                                </div>
                                                                <div
                                                                    className={`flex items-center justify-center bg-slate-50/60 ${displayPhoto ? 'cursor-pointer' : 'w-[84px] h-[64px]'}`}
                                                                    onClick={() => displayPhoto && setFullPhotoUrl(displayPhoto)}
                                                                >
                                                                    {displayPhoto ? (
                                                                        <CachedImage
                                                                            src={displayPhoto}
                                                                            preserveAspect
                                                                            imgClassName="max-h-24 max-w-[144px] w-auto h-auto object-contain"
                                                                        />
                                                                    ) : (
                                                                        <span className="text-[7px] font-black text-slate-300 uppercase">Sin foto</span>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>
                                                    ) : (
                                                        <p className="text-[8.5px] font-bold text-slate-400 italic text-center py-0.5">Sin fotos registradas para este aval</p>
                                                    )}
                                                </div>
                                            );
                                        })}
                                    </div>
                                </div>

                                {/* HISTORIAL DE VISITAS COMPACTO */}
                                <div className="space-y-1.5 pt-1 border-t border-slate-100">
                                    <h4 className="text-[9px] font-black text-slate-400 uppercase tracking-widest flex items-center gap-1 px-0.5">
                                        <History className="w-3 h-3 text-indigo-500" /> Visitas ({clientVisitsHistory.length})
                                    </h4>
                                    {clientVisitsHistory.length > 0 ? (
                                        <div className="space-y-1">
                                            {clientVisitsHistory.slice(0, 5).map((v) => (
                                                <div key={v.id} className="px-2.5 py-1.5 bg-slate-50 border border-slate-100 rounded-lg flex items-center justify-between gap-2">
                                                    <div className="min-w-0">
                                                        <p className="text-[9px] font-black text-slate-800 uppercase truncate leading-tight">{getWeekName(v.weekId)}</p>
                                                        <p className="text-[8px] font-bold text-slate-400 uppercase">
                                                            {new Date(v.timestamp).toLocaleDateString()} · {new Date(v.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                        </p>
                                                    </div>
                                                    <div className="flex items-center gap-1.5 flex-shrink-0">
                                                        {v.isRenewal && (
                                                            <span className="text-[7px] font-black px-1.5 py-0.5 bg-amber-100 text-amber-700 rounded border border-amber-200 leading-none">
                                                                Renov.
                                                            </span>
                                                        )}
                                                        <a
                                                            href={`https://www.google.com/maps/search/?api=1&query=${v.latitude},${v.longitude}`}
                                                            target="_blank"
                                                            className="p-1 bg-white border border-slate-200/70 rounded-md text-slate-400 hover:text-indigo-600"
                                                            title="Ver ubicación de visita"
                                                        >
                                                            <Navigation className="w-3 h-3" />
                                                        </a>
                                                    </div>
                                                </div>
                                            ))}
                                        </div>
                                    ) : (
                                        <p className="text-[9px] font-bold text-slate-300 italic px-1">Sin visitas registradas aún.</p>
                                    )}
                                </div>
                            </div>
                        </motion.div>
                    </motion.div>
                    );
                })()}
            </AnimatePresence>

            {/* MODAL FOTO COMPLETA */}
            {fullPhotoUrl && (
                <div
                    className="fixed inset-0 z-[200] flex items-center justify-center bg-black/95 p-4 backdrop-blur-md animate-in fade-in duration-200"
                    onClick={() => setFullPhotoUrl(null)}
                >
                    <button
                        className="absolute top-6 right-6 p-3 bg-white/10 hover:bg-white/20 rounded-full text-white transition-colors"
                        onClick={() => setFullPhotoUrl(null)}
                    >
                        <X className="w-6 h-6" />
                    </button>
                    <CachedImage
                        src={fullPhotoUrl}
                        preserveAspect
                        onClick={(e) => e.stopPropagation()}
                        className="rounded-lg shadow-2xl animate-in zoom-in-95 duration-300"
                        imgClassName="max-w-[92vw] max-h-[88vh] w-auto h-auto object-contain rounded-lg"
                    />
                </div>
            )}

            {/* MODAL BIENVENIDA NUEVO CICLO */}
            <AnimatePresence>
                {showCycleModal && currentWeek && (
                    <motion.div
                        initial={{ opacity: 0 }}
                        animate={{ opacity: 1 }}
                        exit={{ opacity: 0 }}
                        className="fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-sm"
                    >
                        <motion.div
                            initial={{ scale: 0.95, y: 10 }}
                            animate={{ scale: 1, y: 0 }}
                            exit={{ scale: 0.95, y: 10 }}
                            className="bg-white rounded-3xl shadow-2xl w-full max-w-sm overflow-hidden border border-slate-100 p-6 space-y-6"
                        >
                            <div className="text-center space-y-2">
                                <div className="w-12 h-12 bg-indigo-50 rounded-2xl flex items-center justify-center mx-auto text-indigo-600 mb-2">
                                    <Calendar className="w-6 h-6" />
                                </div>

                                <span className="text-[10px] font-black text-indigo-600 uppercase tracking-widest block">
                                    Ciclo Activo
                                </span>
                                <h3 className="text-2xl font-black text-slate-900 uppercase tracking-tight">
                                    {currentWeek.name}
                                </h3>

                                <span className="text-[11px] font-bold text-slate-400 block pt-1">
                                    {getFormattedTodayDate()}
                                </span>
                            </div>

                            <button
                                onClick={() => setShowCycleModal(false)}
                                className="w-full py-4 bg-indigo-600 hover:bg-indigo-700 text-white rounded-2xl font-black uppercase text-xs tracking-widest shadow-lg shadow-indigo-100 transition-all active:scale-95 flex items-center justify-center gap-2"
                            >
                                Entendido
                            </button>
                        </motion.div>
                    </motion.div>
                )}
            </AnimatePresence>
        </div>
    );
};