import React, { useEffect, useMemo, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { Client, Visit, Supervisor, Financiera } from '../types';

interface VisitsMapProps {
  clients: Client[];
  visits: Visit[];
  supervisors: Supervisor[];
  financieras: Financiera[];
  onClientClick: (client: Client) => void;
}

const SUPERVISOR_COLORS = [
  '#4f46e5', // Indigo
  '#ef4444', // Red
  '#10b981', // Emerald
  '#f59e0b', // Amber
  '#8b5cf6', // Violet
  '#ec4899', // Pink
  '#06b6d4', // Cyan
  '#111827', // Black/Slate
];

const dateFmt = new Intl.DateTimeFormat('es-MX');

const escapeHtml = (value?: string | null): string => {
  if (!value) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

const safeImageUrl = (url?: string | null): string => {
  if (!url) return '';
  if (url.startsWith('https://') || url.startsWith('http://') || url.startsWith('/') || url.startsWith('data:image/')) {
    return escapeHtml(url);
  }
  return '';
};

export const VisitsMap: React.FC<VisitsMapProps> = ({ clients, visits, supervisors, financieras, onClientClick }) => {
  const mapContainerRef = useRef<HTMLDivElement>(null);
  const mapInstanceRef = useRef<L.Map | null>(null);
  const markersLayerRef = useRef<L.LayerGroup | null>(null);
  const lastBoundsKeyRef = useRef<string>('');
  const onClientClickRef = useRef(onClientClick);
  onClientClickRef.current = onClientClick;
  const [visibleSupervisorIds, setVisibleSupervisorIds] = useState<string[]>([]);

  const { supervisorsById, supervisorColorById } = useMemo(() => {
    const byId = new Map<string, Supervisor>();
    const colorById = new Map<string, string>();
    supervisors.forEach((s, idx) => {
      byId.set(s.id, s);
      colorById.set(s.id, SUPERVISOR_COLORS[idx % SUPERVISOR_COLORS.length]);
    });
    return { supervisorsById: byId, supervisorColorById: colorById };
  }, [supervisors]);

  const financierasById = useMemo(() => {
    const map = new Map<string, Financiera>();
    financieras.forEach(f => map.set(f.id, f));
    return map;
  }, [financieras]);

  const lastVisitByClientId = useMemo(() => {
    const map = new Map<string, Visit>();
    for (let i = 0; i < visits.length; i++) {
      const v = visits[i];
      const prev = map.get(v.clientId);
      if (!prev || v.timestamp > prev.timestamp) {
        map.set(v.clientId, v);
      }
    }
    return map;
  }, [visits]);

  // Initialize Map (Canvas renderer for fast rendering of thousands of markers)
  useEffect(() => {
    if (!mapContainerRef.current) return;

    const map = L.map(mapContainerRef.current, { preferCanvas: true }).setView([23.6345, -102.5528], 5);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '&copy; OpenStreetMap contributors'
    }).addTo(map);
    const layerGroup = L.layerGroup().addTo(map);

    mapInstanceRef.current = map;
    markersLayerRef.current = layerGroup;

    const timer = setTimeout(() => {
      map.invalidateSize();
    }, 250);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && mapContainerRef.current) {
      resizeObserver = new ResizeObserver(() => {
        map.invalidateSize();
      });
      resizeObserver.observe(mapContainerRef.current);
    }

    return () => {
      clearTimeout(timer);
      resizeObserver?.disconnect();
      layerGroup.clearLayers();
      map.remove();
      mapInstanceRef.current = null;
      markersLayerRef.current = null;
    };
  }, []);

  // Update Markers in O(C)
  useEffect(() => {
    const map = mapInstanceRef.current;
    const layerGroup = markersLayerRef.current;
    if (!map || !layerGroup) return;

    layerGroup.clearLayers();

    const bounds = L.latLngBounds([]);
    const presentSupIds = new Set<string>();
    let markerCount = 0;
    const useFastMarkers = clients.length > 150;
    const iconCache = new Map<string, L.DivIcon>();

    const getPinIcon = (color: string) => {
      let icon = iconCache.get(color);
      if (!icon) {
        icon = L.divIcon({
          className: '',
          html: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="32" height="32" fill="${color}" stroke="white" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path><circle cx="12" cy="10" r="3" fill="white"></circle></svg>`,
          iconSize: [32, 32],
          iconAnchor: [16, 32],
          popupAnchor: [0, -32]
        });
        iconCache.set(color, icon);
      }
      return icon;
    };

    const buildTooltipHtml = (client: Client, lastVisit: Visit | undefined, color: string) => {
      const supervisorName = escapeHtml(supervisorsById.get(client.supervisorId)?.name || 'Desconocido');
      const financierName = escapeHtml(financierasById.get(client.financieraId || '')?.name || 'SIN FINANCIERA');
      const safeName = escapeHtml(client.name);
      const clientPhoto = safeImageUrl(client.clientPhotoUrl);
      const facadePhoto = safeImageUrl(client.facadeUrl);
      const photoHtml = (clientPhoto || facadePhoto) ? `
        <div style="display: flex; gap: 4px; margin-bottom: 8px;">
          ${clientPhoto ? `<div style="position: relative; flex: 1; height: 80px; border-radius: 8px; overflow: hidden; background: #f8fafc; border: 1px solid #e2e8f0;"><img src="${clientPhoto}" style="width: 100%; height: 100%; object-fit: cover;" referrerpolicy="no-referrer" /><div style="position: absolute; bottom: 0; left: 0; right: 0; background: rgba(0,0,0,0.5); color: white; font-size: 7px; padding: 2px; text-align: center;">CLIENTE</div></div>` : ''}
          ${facadePhoto ? `<div style="position: relative; flex: 1; height: 80px; border-radius: 8px; overflow: hidden; background: #f8fafc; border: 1px solid #e2e8f0;"><img src="${facadePhoto}" style="width: 100%; height: 100%; object-fit: cover;" referrerpolicy="no-referrer" /><div style="position: absolute; bottom: 0; left: 0; right: 0; background: rgba(0,0,0,0.5); color: white; font-size: 7px; padding: 2px; text-align: center;">FACHADA</div></div>` : ''}
        </div>
      ` : `<div style="width: 100%; height: 48px; border-radius: 8px; background: #f1f5f9; display: flex; align-items: center; justify-content: center; color: #94a3b8; font-size: 9px; font-weight: bold; margin-bottom: 8px;">SIN FOTOS</div>`;

      return `
        <div style="font-family: sans-serif; text-align: center; min-width: 160px; padding: 4px;">
          ${photoHtml}
          <strong style="text-transform: uppercase; color: ${color}; font-size: 11px; display: block; margin-bottom: 2px;">${safeName}</strong>
          <span style="font-size: 10px; color: #64748b; font-weight: 800; text-transform: uppercase; margin-bottom: 4px; display: block;">${financierName}</span>
          <div style="height: 1px; background: #f1f5f9; margin: 6px 0;"></div>
          <div style="text-align: left; background: #f8fafc; padding: 6px; border-radius: 6px; border: 1px solid #f1f5f9;">
            <p style="font-size: 9px; color: #64748b; margin: 0; font-weight: bold; text-transform: uppercase;">Supervisor</p>
            <p style="font-size: 10px; color: #1e293b; margin: 0; font-weight: 800; text-transform: uppercase;">${supervisorName}</p>
          </div>
          <div style="margin-top: 6px;">
            <span style="font-size: 9px; font-weight: 800; text-transform: uppercase; color: ${lastVisit ? '#4f46e5' : '#94a3b8'}">
              ${lastVisit ? 'Última visita: ' + dateFmt.format(lastVisit.timestamp) : 'Solo Registro'}
            </span>
          </div>
        </div>
      `;
    };

    for (let i = 0; i < clients.length; i++) {
      const client = clients[i];
      const lastVisit = lastVisitByClientId.get(client.id);
      const lat = (lastVisit && typeof lastVisit.latitude === 'number') ? lastVisit.latitude : client.latitude;
      const lng = (lastVisit && typeof lastVisit.longitude === 'number') ? lastVisit.longitude : client.longitude;

      const isValidCoord = (la: unknown, lo: unknown): la is number =>
        typeof la === 'number' && typeof lo === 'number' &&
        Number.isFinite(la) && Number.isFinite(lo) &&
        Math.abs(la) <= 90 && Math.abs(lo) <= 180 &&
        !(la === 0 && lo === 0);

      if (isValidCoord(lat, lng)) {
        presentSupIds.add(client.supervisorId);
        const color = supervisorColorById.get(client.supervisorId) || '#64748b';
        const layer: L.CircleMarker | L.Marker = useFastMarkers
          ? L.circleMarker([lat, lng], {
              radius: 7,
              fillColor: color,
              color: '#ffffff',
              weight: 2,
              opacity: 1,
              fillOpacity: 0.9,
            })
          : L.marker([lat, lng], { icon: getPinIcon(color) });

        // Build tooltip lazily only on hover so images aren't eagerly downloaded for every pin
        layer.bindTooltip(() => buildTooltipHtml(client, lastVisit, color), {
          direction: 'top',
          offset: useFastMarkers ? [0, -8] : [0, -28],
          opacity: 1,
        });

        layer.on('click', () => onClientClickRef.current(client));
        layer.addTo(layerGroup);
        bounds.extend([lat, lng]);
        markerCount++;
      }
    }

    setVisibleSupervisorIds(Array.from(presentSupIds));
    const boundsKey = markerCount > 0 ? `${markerCount}:${bounds.toBBoxString()}` : '';
    if (markerCount > 0 && lastBoundsKeyRef.current !== boundsKey) {
      lastBoundsKeyRef.current = boundsKey;
      map.fitBounds(bounds, { padding: [50, 50], maxZoom: 16 });
    }
  }, [clients, lastVisitByClientId, supervisorsById, supervisorColorById, financierasById]);

  const legendSupervisors = visibleSupervisorIds.length > 0
    ? supervisors.filter(s => visibleSupervisorIds.includes(s.id))
    : supervisors;

  return (
    <div className="relative w-full h-full rounded-xl overflow-hidden border border-slate-200 shadow-sm z-0">
      <div ref={mapContainerRef} className="w-full h-full" />
      <div className="absolute bottom-4 left-4 bg-white/95 backdrop-blur-sm p-3 rounded-lg shadow-lg z-[1000] text-sm pointer-events-auto border border-slate-100 max-h-60 overflow-y-auto">
        <p className="font-bold text-slate-800 mb-2">Leyenda de Supervisores</p>
        <div className="space-y-1">
          {legendSupervisors.map((s) => (
            <div key={s.id} className="flex items-center gap-2">
              <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16" fill={supervisorColorById.get(s.id) || '#64748b'} stroke="none">
                <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"></path>
                <circle cx="12" cy="10" r="3" fill="white"></circle>
              </svg>
              <span className="text-[10px] font-bold uppercase text-slate-600">{s.name}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
};