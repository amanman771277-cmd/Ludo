import { Component, type ErrorInfo, type ReactNode } from 'react';
import { AlertTriangle, RotateCcw } from 'lucide-react';
import { amCopy } from '../i18n/am';
import { enCopy } from '../i18n/en';
import { LANGUAGE_STORAGE_KEY } from '../i18n/LanguageContext';
import { translateDynamicText, type AppLanguage } from '../i18n/translateDynamic';

interface ErrorBoundaryProps {
  children: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

function readLang(): AppLanguage {
  if (typeof window === 'undefined') return 'am';
  try {
    const stored = window.localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored === 'en' || stored === 'am') return stored;
  } catch {
    // Ignore storage read errors
  }
  return 'am';
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    hasError: false,
    message: '',
  };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    const lang = readLang();
    const copy = lang === 'am' ? amCopy : enCopy;
    let readable = error.message || copy.errorBoundary.fallbackMsg;
    try {
      const parsed = JSON.parse(error.message) as { error?: string; operationType?: string; path?: string };
      if (parsed && parsed.error) {
        readable = `${parsed.operationType ?? ''} (${parsed.path ?? ''}): ${parsed.error}`.trim();
      }
    } catch {
      // Keep plain error message
    }
    return {
      hasError: true,
      message: readable,
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Application ErrorBoundary caught:', error, info);
  }

  render() {
    if (this.state.hasError) {
      const lang = readLang();
      const copy = lang === 'am' ? amCopy : enCopy;
      const localizedMessage = translateDynamicText(
        this.state.message || copy.errorBoundary.fallbackMsg,
        lang
      );

      return (
        <div className="flex min-h-screen items-center justify-center bg-[#0A110E] p-6 text-[#F3F6F4]">
          <div className="w-full max-w-md rounded-2xl border border-[#DC2626]/40 bg-[#13201A] p-6 shadow-2xl">
            <div className="flex items-center gap-2.5 text-[#FCA5A5]">
              <AlertTriangle className="h-5 w-5 shrink-0" />
              <h1 className="font-display text-lg font-bold">{copy.errorBoundary.title}</h1>
            </div>
            <p className="mt-3 break-words text-xs leading-relaxed text-[#CBD5CF]">
              {localizedMessage}
            </p>
            <button
              type="button"
              onClick={() => this.setState({ hasError: false, message: '' })}
              className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#D4AF37] px-4 py-2 text-xs font-semibold text-[#0A110E] hover:bg-[#E5C158] transition-colors cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {copy.errorBoundary.recover}
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
