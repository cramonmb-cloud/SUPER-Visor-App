export const ADMIN_PIN = '0120'; 
export const SUPER_ADMIN_NAME = 'Cristobal';
export const STORAGE_KEY = 'prestacheck_db_v1';

export const PLACEHOLDER_QR = "https://api.qrserver.com/v1/create-qr-code/?size=150x150&data=";

export const removeAccents = (str?: string | null): string => {
  if (!str) return '';
  return String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "");
};

export const normalizePersonName = (str?: string | null): string => {
  if (!str) return '';
  return removeAccents(str).trim().replace(/\s+/g, ' ').toUpperCase();
};

export const buildSearchTokens = (input: {
  id?: string;
  name?: string;
  cellphone?: string;
  address?: string;
  avalName?: string;
  avales?: Array<{ name?: string; cellphone?: string }>;
}): string[] => {
  const tokens = new Set<string>();
  const addTextTokens = (text?: string, addPrefixes = true) => {
    const norm = normalizePersonName(text);
    if (!norm) return;
    if (norm.length >= 2) tokens.add(norm);
    const words = norm.split(/\s+/).filter(w => w.length >= 2);
    for (const word of words) {
      tokens.add(word);
      if (addPrefixes) {
        const maxPrefix = Math.min(word.length, 10);
        for (let len = 3; len < maxPrefix; len++) {
          tokens.add(word.slice(0, len));
        }
      }
      if (tokens.size >= 80) break;
    }
  };

  if (input.id) {
    const idNorm = input.id.trim().toUpperCase();
    if (idNorm) tokens.add(idNorm);
  }
  addTextTokens(input.name, true);
  if (input.cellphone) {
    const digits = input.cellphone.replace(/\D/g, '');
    if (digits.length >= 4) tokens.add(digits);
  }
  if (input.avalName) addTextTokens(input.avalName, false);
  if (Array.isArray(input.avales)) {
    for (const a of input.avales) {
      if (a?.name) addTextTokens(a.name, false);
      if (tokens.size >= 80) break;
    }
  }
  return Array.from(tokens).slice(0, 80);
};

export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface MinimalWorkWeek {
  id: string;
  name: string;
  startDate: number;
  endDate?: number;
  isActive?: boolean;
  financieraId?: string;
}

export const getWeekEnd = (week: Pick<MinimalWorkWeek, 'startDate' | 'endDate'>): number => {
  return week.endDate || (week.startDate + WEEK_MS - 1);
};

export interface WeeksIndex {
  byId: Map<string, MinimalWorkWeek>;
  allSortedAsc: MinimalWorkWeek[];
  indexInAllById: Map<string, number>;
  byFinAsc: Map<string, MinimalWorkWeek[]>;
  indexInFinById: Map<string, Map<string, number>>;
  latestActiveByFin: Map<string, MinimalWorkWeek>;
  latestActiveGlobal?: MinimalWorkWeek;
}

export const buildWeeksIndex = (weeks: MinimalWorkWeek[] = []): WeeksIndex => {
  const byId = new Map<string, MinimalWorkWeek>();
  const byFinAsc = new Map<string, MinimalWorkWeek[]>();
  const latestActiveByFin = new Map<string, MinimalWorkWeek>();
  const allSortedAsc = [...weeks].sort((a, b) => a.startDate - b.startDate);
  const indexInAllById = new Map<string, number>();
  let latestActiveGlobal: MinimalWorkWeek | undefined;

  allSortedAsc.forEach((w, idx) => {
    byId.set(w.id, w);
    indexInAllById.set(w.id, idx);
    if (w.isActive) {
      if (!latestActiveGlobal || w.startDate >= latestActiveGlobal.startDate) {
        latestActiveGlobal = w;
      }
      if (w.financieraId) {
        const prev = latestActiveByFin.get(w.financieraId);
        if (!prev || w.startDate >= prev.startDate) {
          latestActiveByFin.set(w.financieraId, w);
        }
      }
    }
    if (w.financieraId) {
      const list = byFinAsc.get(w.financieraId);
      if (list) list.push(w);
      else byFinAsc.set(w.financieraId, [w]);
    }
  });

  const indexInFinById = new Map<string, Map<string, number>>();
  byFinAsc.forEach((list, finId) => {
    const idMap = new Map<string, number>();
    list.forEach((w, i) => idMap.set(w.id, i));
    indexInFinById.set(finId, idMap);
  });

  return { byId, allSortedAsc, indexInAllById, byFinAsc, indexInFinById, latestActiveByFin, latestActiveGlobal };
};

export interface ClientLoanCycle {
  elapsedWeeks: number;
  isActive: boolean;
  totalWeeks: number;
  cycleLabel: string;
  regWeekName?: string;
  currentWeekName?: string;
}

export const getClientLoanCycleIndexed = (
  client: { weekId?: string; registeredAt?: number; financieraId?: string; isArchived?: boolean },
  index: WeeksIndex,
  now: number = Date.now()
): ClientLoanCycle => {
  const TOTAL_CYCLE_WEEKS = 13;

  const hasFinList = !!(client.financieraId && index.byFinAsc.has(client.financieraId));
  const finWeeks = hasFinList
    ? index.byFinAsc.get(client.financieraId!)!
    : index.allSortedAsc;
  const idxMap = hasFinList
    ? index.indexInFinById.get(client.financieraId!)!
    : index.indexInAllById;

  const currentActiveWeek = (client.financieraId ? index.latestActiveByFin.get(client.financieraId) : index.latestActiveGlobal)
    || finWeeks[finWeeks.length - 1];

  let elapsedWeeks = 1;
  let regWeekName: string | undefined;

  if (finWeeks.length > 0 && currentActiveWeek) {
    const currentIndex = idxMap.get(currentActiveWeek.id) ?? (finWeeks.length - 1);

    let regIndex = -1;
    if (client.weekId) {
      const mapped = idxMap.get(client.weekId);
      if (mapped !== undefined) {
        regIndex = mapped;
        regWeekName = finWeeks[mapped]?.name;
      }
    }
    if (regIndex === -1 && client.registeredAt) {
      const regTs = client.registeredAt;
      // Binary/reverse scan for week containing registeredAt or closest prior week
      for (let i = finWeeks.length - 1; i >= 0; i--) {
        const w = finWeeks[i];
        const end = getWeekEnd(w);
        if (regTs >= w.startDate && regTs <= end) {
          regIndex = i;
          break;
        }
        if (regIndex === -1 && w.startDate <= regTs) {
          regIndex = i;
          break;
        }
      }
    }

    if (regIndex !== -1 && currentIndex >= regIndex) {
      elapsedWeeks = (currentIndex - regIndex) + 1;
    } else {
      const diffMs = Math.max(0, now - (client.registeredAt || now));
      elapsedWeeks = Math.floor(diffMs / WEEK_MS) + 1;
    }
  } else if (client.registeredAt) {
    const diffMs = Math.max(0, now - client.registeredAt);
    elapsedWeeks = Math.floor(diffMs / WEEK_MS) + 1;
  }

  const isActive = elapsedWeeks <= TOTAL_CYCLE_WEEKS;
  const cycleLabel = isActive ? `Semana ${elapsedWeeks} de ${TOTAL_CYCLE_WEEKS}` : `Inactivo (+${TOTAL_CYCLE_WEEKS} sem)`;

  return {
    elapsedWeeks,
    isActive,
    totalWeeks: TOTAL_CYCLE_WEEKS,
    cycleLabel,
    regWeekName,
    currentWeekName: currentActiveWeek?.name
  };
};

export const getClientLoanCycle = (
  client: { weekId?: string; registeredAt?: number; financieraId?: string; isArchived?: boolean },
  weeks: MinimalWorkWeek[] = []
): ClientLoanCycle => {
  return getClientLoanCycleIndexed(client, buildWeeksIndex(weeks));
};

export const WEEKDAY_NAMES = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];

export const CYCLE_DAY_OPTIONS = [
  { value: 6, label: 'Sábado (Estándar / Fin de semana)' },
  { value: 5, label: 'Viernes' },
  { value: 4, label: 'Jueves (Recomendado para supervisión previa)' },
  { value: 3, label: 'Miércoles' },
  { value: 2, label: 'Martes' },
  { value: 1, label: 'Lunes' },
  { value: 0, label: 'Domingo' }
];