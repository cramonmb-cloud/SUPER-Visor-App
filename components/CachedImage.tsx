import React, { useState, useEffect } from 'react';
import { Loader2, ImageIcon } from 'lucide-react';

interface CachedImageProps extends React.ImgHTMLAttributes<HTMLImageElement> {
  src: string;
  className?: string;
  imgClassName?: string;
  fallback?: React.ReactNode;
  preserveAspect?: boolean;
}

const IMAGE_CACHE_NAME = 'visor-image-cache-v1';
const IMAGE_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_CACHED_IMAGES = 250;
const CORS_RETRY_COOLDOWN_MS = 60 * 1000; // 60s temporary backoff (never permanently poisons session on brief offline)

let sharedCachePromise: Promise<Cache | null> | null = null;
const transientBlockedOrigins = new Map<string, number>();
let writesSincePrune = 0;

const getSharedCache = (): Promise<Cache | null> => {
  if (typeof caches === 'undefined') return Promise.resolve(null);
  if (!sharedCachePromise) {
    sharedCachePromise = caches.open(IMAGE_CACHE_NAME).catch(() => null);
  }
  return sharedCachePromise;
};

const pruneImageCache = async (cache: Cache) => {
  try {
    const keys = await cache.keys();
    if (keys.length <= MAX_CACHED_IMAGES) return;
    const toDelete = keys.slice(0, keys.length - MAX_CACHED_IMAGES);
    await Promise.all(toDelete.map(req => cache.delete(req)));
  } catch {
    // Ignore cache pruning errors
  }
};

const getOriginKey = (url: string): string => {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return '';
  }
};

const isOriginBackedOff = (originKey: string): boolean => {
  if (!originKey) return false;
  const until = transientBlockedOrigins.get(originKey);
  if (!until) return false;
  if (Date.now() >= until) {
    transientBlockedOrigins.delete(originKey);
    return false;
  }
  return true;
};

export const CachedImage: React.FC<CachedImageProps> = ({ src, className, imgClassName, fallback, preserveAspect = false, ...props }) => {
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const retriedDirectRef = React.useRef(false);

  useEffect(() => {
    retriedDirectRef.current = false;

    if (!src) {
      setImgSrc(null);
      setLoading(false);
      setError(false);
      return;
    }

    // Inline data URLs or blob URLs need no Cache API lookup
    if (src.startsWith('data:') || src.startsWith('blob:')) {
      setImgSrc(src);
      setLoading(false);
      setError(false);
      return;
    }

    setLoading(true);
    setError(false);
    setImgSrc(null);

    let isMounted = true;
    let createdObjectUrl: string | null = null;
    const controller = new AbortController();

    async function loadImage() {
      const cache = await getSharedCache();
      if (!isMounted) return;

      if (cache) {
        try {
          const cachedResponse = await cache.match(src);
          if (cachedResponse && isMounted) {
            const cachedAt = Number(cachedResponse.headers.get('X-Cached-At') || 0);
            const isExpired = cachedAt > 0 && (Date.now() - cachedAt) > IMAGE_CACHE_TTL_MS;
            if (!isExpired) {
              const blob = await cachedResponse.blob();
              if (!isMounted) return;
              createdObjectUrl = URL.createObjectURL(blob);
              setImgSrc(createdObjectUrl);
              setLoading(false);
              return;
            }
            cache.delete(src).catch(() => {});
          }
        } catch {
          // Ignore Cache API read errors and fall through
        }
      }

      const originKey = getOriginKey(src);
      if (!cache || isOriginBackedOff(originKey)) {
        if (isMounted) setImgSrc(src);
        return;
      }

      // Single network fetch: cache response with minimal clean headers and render from Blob URL
      try {
        const response = await fetch(src, { signal: controller.signal });
        if (!response.ok) {
          if (isMounted) {
            setError(true);
            setLoading(false);
          }
          return;
        }
        const blob = await response.blob();
        if (!isMounted) return;

        const cleanHeaders = new Headers({
          'Content-Type': blob.type || response.headers.get('content-type') || 'image/jpeg',
          'X-Cached-At': String(Date.now())
        });
        cache.put(src, new Response(blob, { headers: cleanHeaders })).then(() => {
          writesSincePrune++;
          if (writesSincePrune >= 25) {
            writesSincePrune = 0;
            pruneImageCache(cache);
          }
        }).catch(() => {});

        createdObjectUrl = URL.createObjectURL(blob);
        setImgSrc(createdObjectUrl);
        setLoading(false);
      } catch (err: any) {
        if (err?.name === 'AbortError' || !isMounted) return;
        // Only apply temporary backoff when device is online (never poison cache on brief offline tunnel)
        if (originKey && (typeof navigator === 'undefined' || navigator.onLine)) {
          transientBlockedOrigins.set(originKey, Date.now() + CORS_RETRY_COOLDOWN_MS);
        }
        setImgSrc(src);
      }
    }

    loadImage();

    return () => {
      isMounted = false;
      controller.abort();
      if (createdObjectUrl) {
        URL.revokeObjectURL(createdObjectUrl);
      }
    };
  }, [src]);

  const handleImgError = () => {
    // If a cached blob URL was corrupted, delete cache entry and retry direct URL once
    if (imgSrc && imgSrc.startsWith('blob:') && src && !src.startsWith('blob:') && !retriedDirectRef.current) {
      retriedDirectRef.current = true;
      getSharedCache().then(c => c?.delete(src).catch(() => {}));
      setImgSrc(src);
      return;
    }
    setError(true);
    setLoading(false);
  };

  if (!src) {
    return (
      <div className={`bg-slate-100 flex items-center justify-center ${className}`}>
        {fallback || <ImageIcon className="w-6 h-6 text-slate-300" />}
      </div>
    );
  }

  if (preserveAspect) {
    const resolvedImgClass = imgClassName
      ? `block transition-opacity duration-300 ${loading ? 'opacity-0' : 'opacity-100'} ${imgClassName}`
      : `block w-auto h-auto max-w-full max-h-full object-contain transition-opacity duration-300 ${loading ? 'opacity-0' : 'opacity-100'}`;

    return (
      <div className={`relative overflow-hidden inline-flex items-center justify-center ${loading && !error ? 'min-w-[68px] min-h-[68px]' : ''} ${className || ''}`}>
        {loading && !error && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-50/80 z-10 animate-pulse">
            <Loader2 className="w-4 h-4 text-indigo-400 animate-spin" />
          </div>
        )}

        {error ? (
          <div className="w-[68px] h-[68px] flex items-center justify-center bg-slate-100">
            {fallback || <ImageIcon className="w-5 h-5 text-slate-300" />}
          </div>
        ) : imgSrc ? (
          <img
            {...props}
            src={imgSrc}
            loading="lazy"
            decoding="async"
            className={resolvedImgClass}
            referrerPolicy="no-referrer"
            onLoad={() => setLoading(false)}
            onError={handleImgError}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className={`relative overflow-hidden ${className}`}>
      {loading && (
        <div className="absolute inset-0 flex items-center justify-center bg-slate-50 z-10 animate-pulse">
          <Loader2 className="w-5 h-5 text-indigo-400 animate-spin" />
        </div>
      )}

      {error ? (
        <div className="absolute inset-0 flex items-center justify-center bg-slate-100">
          {fallback || <ImageIcon className="w-6 h-6 text-slate-300" />}
        </div>
      ) : imgSrc ? (
        <img
          {...props}
          src={imgSrc}
          loading="lazy"
          decoding="async"
          className={`w-full h-full object-cover transition-opacity duration-300 ${loading ? 'opacity-0' : 'opacity-100'} ${imgClassName || ''}`}
          referrerPolicy="no-referrer"
          onLoad={() => setLoading(false)}
          onError={handleImgError}
        />
      ) : null}
    </div>
  );
};
