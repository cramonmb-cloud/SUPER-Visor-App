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
let sharedCachePromise: Promise<Cache | null> | null = null;
const corsBlockedOrigins = new Set<string>();

const getSharedCache = (): Promise<Cache | null> => {
  if (typeof caches === 'undefined') return Promise.resolve(null);
  if (!sharedCachePromise) {
    sharedCachePromise = caches.open(IMAGE_CACHE_NAME).catch(() => null);
  }
  return sharedCachePromise;
};

const getOriginKey = (url: string): string => {
  try {
    return new URL(url, window.location.origin).origin;
  } catch {
    return '';
  }
};

export const CachedImage: React.FC<CachedImageProps> = ({ src, className, imgClassName, fallback, preserveAspect = false, ...props }) => {
  const [imgSrc, setImgSrc] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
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
            const blob = await cachedResponse.blob();
            createdObjectUrl = URL.createObjectURL(blob);
            setImgSrc(createdObjectUrl);
            setLoading(false);
            return;
          }
        } catch {
          // Ignore Cache API read errors and fall through
        }
      }

      const originKey = getOriginKey(src);
      if (!cache || (originKey && corsBlockedOrigins.has(originKey))) {
        if (isMounted) setImgSrc(src);
        return;
      }

      // Single network fetch: cache response and render from Blob URL to avoid double download
      try {
        const response = await fetch(src, { signal: controller.signal });
        if (!response.ok) {
          if (isMounted) setImgSrc(src);
          return;
        }
        const blob = await response.blob();
        // Store asynchronously without blocking display
        cache.put(src, new Response(blob, { headers: response.headers })).catch(() => {});
        if (isMounted) {
          createdObjectUrl = URL.createObjectURL(blob);
          setImgSrc(createdObjectUrl);
          setLoading(false);
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        // Mark origin as CORS-blocked for this session so future images load directly
        if (originKey) corsBlockedOrigins.add(originKey);
        if (isMounted) setImgSrc(src);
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
            onError={() => {
              setError(true);
              setLoading(false);
            }}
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
          onError={() => {
            setError(true);
            setLoading(false);
          }}
        />
      ) : null}
    </div>
  );
};
