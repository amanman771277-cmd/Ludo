import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { amCopy } from './am';
import { enCopy, type AppCopy } from './en';
import {
  translateChannelLabel,
  translateDynamicText,
  translateStatusLabel,
  type AppLanguage,
} from './translateDynamic';

export const LANGUAGE_STORAGE_KEY = 'addis_ludo_language_v2';

interface LanguageContextValue {
  lang: AppLanguage;
  setLang: (lang: AppLanguage) => void;
  toggleLang: () => void;
  copy: AppCopy;
  tStatus: (status: string) => string;
  tChannel: (channel: string) => string;
  tDynamic: (text: string) => string;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

export function readInitialLanguage(): AppLanguage {
  if (typeof window === 'undefined') return 'en';
  try {
    const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored === 'en' || stored === 'am') {
      return stored;
    }
  } catch {
    // Ignore storage access failures
  }
  return 'en';
}

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<AppLanguage>(readInitialLanguage);

  useEffect(() => {
    try {
      window.localStorage.setItem(LANGUAGE_STORAGE_KEY, lang);
    } catch {
      // Ignore storage write errors
    }
    if (typeof document !== 'undefined') {
      document.documentElement.lang = lang;
      document.title = lang === 'am' ? amCopy.documentTitle : enCopy.documentTitle;
    }
  }, [lang]);

  const setLang = useCallback((next: AppLanguage) => {
    setLangState(next);
  }, []);

  const toggleLang = useCallback(() => {
    setLangState((prev) => (prev === 'am' ? 'en' : 'am'));
  }, []);

  const value = useMemo<LanguageContextValue>(() => {
    const copy = lang === 'am' ? amCopy : enCopy;
    return {
      lang,
      setLang,
      toggleLang,
      copy,
      tStatus: (status: string) => translateStatusLabel(status, lang),
      tChannel: (channel: string) => translateChannelLabel(channel, lang),
      tDynamic: (text: string) => translateDynamicText(text, lang),
    };
  }, [lang, setLang, toggleLang]);

  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useI18n(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    return {
      lang: 'en',
      setLang: () => {},
      toggleLang: () => {},
      copy: enCopy,
      tStatus: (status: string) => translateStatusLabel(status, 'en'),
      tChannel: (channel: string) => translateChannelLabel(channel, 'en'),
      tDynamic: (text: string) => translateDynamicText(text, 'en'),
    };
  }
  return ctx;
}
