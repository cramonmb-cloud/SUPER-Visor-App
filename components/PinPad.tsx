import React, { useState, useEffect, useRef } from 'react';
import { Lock, Download, Share, Eye, EyeOff, Loader2, ArrowRight } from 'lucide-react';
import { CachedImage } from './CachedImage';

interface PinPadProps {
  onSuccess: (pin: string) => void | boolean | Promise<void | boolean>;
  title?: string;
  error?: string;
  logoUrl?: string;
  logoGifUrl?: string;
}

export const PinPad: React.FC<PinPadProps> = ({ onSuccess, title = "Ingrese PIN", error, logoUrl, logoGifUrl }) => {
  const [pin, setPin] = useState('');
  const [showPin, setShowPin] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [isIOS, setIsIOS] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const isSubmittingRef = useRef(false);

  useEffect(() => {
    const handler = (e: any) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };
    window.addEventListener('beforeinstallprompt', handler);

    // Detect iOS
    const userAgent = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(userAgent));

    // Focus input quickly on mount
    const focusTimer = setTimeout(() => {
      inputRef.current?.focus();
    }, 150);

    return () => {
      window.removeEventListener('beforeinstallprompt', handler);
      clearTimeout(focusTimer);
    };
  }, []);

  useEffect(() => {
    if (!isSubmitting && localError) {
      inputRef.current?.focus();
    }
  }, [isSubmitting, localError]);

  const handleInstallClick = async () => {
    if (!deferredPrompt) return;
    try {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        setDeferredPrompt(null);
      }
    } catch {
      setDeferredPrompt(null);
    }
  };

  const submitPin = async (code: string) => {
    if (code.length !== 4 || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setLocalError(null);
    try {
      const result = await onSuccess(code);
      if (result === false) {
        setLocalError('PIN inválido. Intenta de nuevo.');
        setPin('');
      }
    } catch {
      setLocalError('Error de conexión. Intenta de nuevo.');
      setPin('');
    } finally {
      isSubmittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const digitsOnly = e.target.value.replace(/\D/g, '').slice(0, 4);
    setPin(digitsOnly);
    if (localError) setLocalError(null);
    if (digitsOnly.length === 4) {
      submitPin(digitsOnly);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (pin.length === 4) {
      submitPin(pin);
    } else {
      inputRef.current?.focus();
    }
  };

  const activeError = error || localError;

  return (
    <div className="flex flex-col items-center justify-center w-full max-w-sm mx-auto p-7 bg-white rounded-3xl shadow-xl border border-slate-100">
      <div className={`mb-5 flex items-center justify-center overflow-hidden transition-all duration-500 ${(logoGifUrl || logoUrl) ? 'w-24 h-24 rounded-full shadow-2xl border-4 border-white' : 'p-4 bg-indigo-50 rounded-full w-20 h-20'}`}>
        {logoGifUrl ? (
          <CachedImage src={logoGifUrl} alt="Logo Animado" className="w-full h-full object-cover" />
        ) : logoUrl ? (
          <CachedImage src={logoUrl} alt="Logo" className="w-full h-full object-cover" />
        ) : (
          <Lock className="w-8 h-8 text-indigo-600" />
        )}
      </div>

      {title && (
        <h1 className="text-lg font-black text-slate-800 uppercase tracking-tight mb-1 text-center">
          {title}
        </h1>
      )}
      <p className="text-xs font-bold text-slate-400 uppercase tracking-widest mb-6">
        Ingresa tu código de 4 dígitos
      </p>

      <form onSubmit={handleSubmit} className="w-full space-y-5">
        <div className="relative w-full">
          <input
            ref={inputRef}
            type={showPin ? 'text' : 'password'}
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={4}
            autoFocus
            autoComplete="off"
            enterKeyHint="go"
            disabled={isSubmitting}
            value={pin}
            onChange={handleChange}
            placeholder="••••"
            aria-label="Código de acceso de 4 dígitos"
            className={`w-full h-24 rounded-2xl border-2 bg-slate-50 text-center text-5xl font-black tracking-[0.45em] pl-[0.45em] pr-12 text-slate-900 placeholder:text-slate-300 outline-none transition-all shadow-inner ${
              activeError
                ? 'border-red-400 focus:border-red-500 focus:ring-4 focus:ring-red-100'
                : 'border-slate-200 focus:border-indigo-500 focus:bg-white focus:ring-4 focus:ring-indigo-100'
            } disabled:opacity-60`}
          />
          <button
            type="button"
            tabIndex={-1}
            onClick={() => {
              setShowPin((prev) => !prev);
              inputRef.current?.focus();
            }}
            className="absolute right-3 top-1/2 -translate-y-1/2 p-2 text-slate-400 hover:text-indigo-600 transition-colors"
            title={showPin ? 'Ocultar código' : 'Mostrar código'}
            aria-label={showPin ? 'Ocultar código' : 'Mostrar código'}
          >
            {showPin ? <EyeOff className="w-5 h-5" /> : <Eye className="w-5 h-5" />}
          </button>
        </div>

        {/* Visual 4-digit progress indicator */}
        <div className="flex justify-center gap-4">
          {[0, 1, 2, 3].map((i) => (
            <div
              key={i}
              className={`h-1.5 w-10 rounded-full transition-all duration-200 ${
                activeError
                  ? 'bg-red-400'
                  : pin.length > i
                    ? 'bg-indigo-600 scale-x-105'
                    : 'bg-slate-200'
              }`}
            />
          ))}
        </div>

        {activeError && (
          <p className="text-red-500 text-xs font-bold text-center uppercase tracking-wide animate-pulse">
            {activeError}
          </p>
        )}

        <button
          type="submit"
          disabled={pin.length < 4 || isSubmitting}
          className="w-full py-4 rounded-2xl bg-indigo-600 hover:bg-indigo-700 disabled:bg-slate-200 disabled:text-slate-400 text-white font-black uppercase text-xs tracking-widest shadow-lg shadow-indigo-200 disabled:shadow-none active:scale-95 transition-all flex items-center justify-center gap-2"
        >
          {isSubmitting ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" />
              Verificando...
            </>
          ) : (
            <>
              Ingresar
              <ArrowRight className="w-4 h-4" />
            </>
          )}
        </button>
      </form>

      {deferredPrompt && (
        <button
          onClick={handleInstallClick}
          className="mt-6 w-full py-4 bg-indigo-600 text-white rounded-xl font-black uppercase text-xs shadow-lg shadow-indigo-200 active:scale-95 transition-all flex items-center justify-center gap-2 animate-in fade-in slide-in-from-bottom-4"
        >
          <Download className="w-4 h-4" /> Instalar App
        </button>
      )}

      {isIOS && !deferredPrompt && (
        <div className="mt-6 p-4 bg-slate-50 rounded-xl text-center animate-in fade-in slide-in-from-bottom-4 border border-slate-100 w-full">
          <p className="text-[10px] font-black text-slate-400 uppercase tracking-widest mb-2">Para instalar en iOS:</p>
          <p className="text-xs font-bold text-slate-600 flex items-center justify-center gap-1">
            Toca <span className="p-1 bg-slate-200 rounded"><Share className="w-3 h-3 inline" /></span> y luego "Agregar a Inicio"
          </p>
        </div>
      )}
    </div>
  );
};