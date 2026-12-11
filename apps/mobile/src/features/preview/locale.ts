import { isAppLocale } from "@agenteschat/i18n/locale";
import { useLocalSearchParams } from "expo-router";
import { useEffect } from "react";
import { i18n, setLocale } from "@/providers/i18n";

/**
 * A walk's language while its first screen is up (each walk is a launch): the link's `?lang=`, else Portuguese, the
 * stand-in words' (as the kit's previews), so the pictures read as the app does for most people; the phone's own
 * language comes back as it leaves.
 */
export function usePreviewLocale() {
  const lang = useLocalSearchParams<{ lang?: string }>().lang ?? "pt-BR";
  useEffect(() => {
    const before = i18n.language;
    if (!isAppLocale(lang) || lang === before) return;
    setLocale(lang);
    return () => {
      if (isAppLocale(before)) setLocale(before);
    };
  }, [lang]);
}
