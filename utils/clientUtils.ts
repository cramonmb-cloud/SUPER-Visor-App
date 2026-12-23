import { Client, Financiera, Guarantee, SystemSettings } from '../types';

export interface CheckClientCompletionResult {
  isComplete: boolean;
  missing: string[];
}

export const shortDateFormatter = new Intl.DateTimeFormat('es-MX', {
  day: '2-digit',
  month: 'short',
  year: 'numeric',
});

export const shortTimeFormatter = new Intl.DateTimeFormat('es-MX', {
  hour: '2-digit',
  minute: '2-digit',
});

export const hasValidPhoneDigits = (phone?: string | null): boolean => {
  if (!phone || typeof phone !== 'string') return false;
  return phone.replace(/\D/g, '').length >= 10;
};

export const normalizeGuarantees = (
  guarantees?: (Guarantee | { description: string; photoUrl?: string } | string | null | undefined)[]
): Guarantee[] => {
  if (!guarantees || !Array.isArray(guarantees) || guarantees.length === 0) return [];
  const result: Guarantee[] = [];
  const seen = new Set<string>();
  guarantees.forEach((item) => {
    if (!item) return;
    const desc =
      typeof item === 'string'
        ? item
        : typeof item === 'object' && 'description' in item
          ? item.description
          : '';
    const photoUrl =
      typeof item === 'object' && 'photoUrl' in item && typeof item.photoUrl === 'string'
        ? item.photoUrl
        : undefined;
    if (!desc || typeof desc !== 'string' || !desc.trim()) return;
    const parts = desc
      .split(/[,;\n]+/)
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length >= 2);
    if (parts.length === 0) return;
    parts.forEach((clean) => {
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        result.push(photoUrl && parts.length === 1 ? { description: clean, photoUrl } : { description: clean });
      }
    });
  });
  return result;
};

export const countEffectiveGuarantees = (
  guarantees?: (Guarantee | { description: string } | string | null | undefined)[]
): number => {
  return normalizeGuarantees(guarantees).length;
};

export const checkClientCompleteness = (
  client: Client,
  financiera?: Financiera,
  settings?: SystemSettings
): CheckClientCompletionResult => {
  if (client.isManuallyApproved) {
    return {
      isComplete: true,
      missing: [],
    };
  }
  const missing: string[] = [];
  if (!client.name || client.name.trim() === '') missing.push('Nombre');
  if (!client.address || client.address.trim() === '') missing.push('Domicilio');
  if (!hasValidPhoneDigits(client.cellphone)) missing.push('Teléfono (10 dígitos)');
  if (!client.creditAmount || client.creditAmount <= 0) missing.push('Monto Crédito');

  const globalRules = settings?.registrationRules;
  const requireFacade = financiera?.requireFacade ?? globalRules?.requireFacade ?? true;
  if (financiera?.requireClientPhoto && !client.clientPhotoUrl) missing.push('Foto Cliente');
  if (requireFacade && !client.facadeUrl) missing.push('Foto Fachada (P.D)');

  // Check Client Guarantees
  const minGuarantees = financiera?.minGuarantees ?? globalRules?.minGuarantees ?? 0;
  if (minGuarantees > 0 && countEffectiveGuarantees(client.guarantees) < minGuarantees) {
    missing.push(`Garantías Cliente (Mínimo: ${minGuarantees})`);
  }

  // Guarantors logic
  const creditAmount = client.creditAmount || 0;
  let requiredGuarantors = 1;
  if (financiera?.guarantorRules && financiera.guarantorRules.length > 0) {
    const match = financiera.guarantorRules.find(
      (r) => creditAmount >= r.minAmount && creditAmount <= r.maxAmount
    );
    if (match) requiredGuarantors = match.requiredGuarantors;
    else {
      const sortedRules = [...financiera.guarantorRules].sort((a, b) => b.maxAmount - a.maxAmount);
      if (creditAmount > sortedRules[0].maxAmount) {
        requiredGuarantors = sortedRules[0].requiredGuarantors;
      }
    }
  }

  const hasGuarantorsArray = Boolean(client.avales && client.avales.length > 0);
  const hasSingleAval = Boolean(client.avalName && client.avalName.trim() !== '');

  if (!hasGuarantorsArray && !hasSingleAval && requiredGuarantors > 0) {
    missing.push(`Avales Registrados (Req: ${requiredGuarantors})`);
  } else {
    let providedGuarantors = 0;
    const minGuaranteesForAval = financiera?.minGuaranteesForAval ?? 0;
    const reqAvalGuarantees = !!financiera?.requireGuaranteesForAval || minGuaranteesForAval > 0;
    const effectiveMinAvalG =
      minGuaranteesForAval > 0 ? minGuaranteesForAval : reqAvalGuarantees ? 1 : 0;
    const requireGuarantorFacade = financiera?.requireGuarantorFacade !== false;
    const requireGuarantorPhoto = Boolean(financiera?.requireGuarantorPhoto);

    if (hasGuarantorsArray && client.avales) {
      providedGuarantors = client.avales.length;
      client.avales.forEach((g, i) => {
        if (!g.name || !g.name.trim() || !g.address || !g.address.trim() || !hasValidPhoneDigits(g.cellphone)) {
          missing.push(`Datos incompletos Aval ${i + 1}`);
        }
        const hasFacade =
          Boolean(g.facadeUrl) ||
          (i === 0 && Boolean(client.avalFacadeUrl));
        if (requireGuarantorFacade && !hasFacade) {
          missing.push(`Fachada Aval ${i + 1}`);
        }
        const hasPhoto =
          Boolean(g.photoUrl) ||
          (i === 0 && Boolean(client.avalPhotoUrl));
        if (requireGuarantorPhoto && !hasPhoto) {
          missing.push(`Foto Aval ${i + 1}`);
        }
        if (effectiveMinAvalG > 0 && countEffectiveGuarantees(g.guarantees) < effectiveMinAvalG) {
          missing.push(`Garantías Aval ${i + 1} (Mínimo: ${effectiveMinAvalG})`);
        }
      });
    } else if (hasSingleAval) {
      providedGuarantors = 1;
      if (!client.avalAddress || !client.avalAddress.trim() || !hasValidPhoneDigits(client.avalCellphone)) {
        missing.push('Datos Aval Principal');
      }
      if (requireGuarantorFacade && !client.avalFacadeUrl) {
        missing.push('Fachada Aval Principal');
      }
      if (requireGuarantorPhoto && !client.avalPhotoUrl) {
        missing.push('Foto Aval Principal');
      }
      if (effectiveMinAvalG > 0) {
        missing.push(`Garantías Aval Principal (Mínimo: ${effectiveMinAvalG})`);
      }
    }

    if (providedGuarantors < requiredGuarantors) {
      missing.push(`Faltan Avales (Req: ${requiredGuarantors}, Hay: ${providedGuarantors})`);
    }
  }

  return {
    isComplete: missing.length === 0,
    missing,
  };
};

export const hasAnyVerifiedAval = (client: Client): boolean => {
  if (client.avalFacadeUrl || client.avalVisitTimestamp) return true;
  if (Array.isArray(client.avales)) {
    return client.avales.some((a) => Boolean(a?.facadeUrl || a?.visitTimestamp));
  }
  return false;
};
