'use client';

import { useEffect, useState } from 'react';

/**
 * A search box whose value lives in the URL: typing is written back after a short pause, and
 * back/forward (or a link) puts the URL's text in the box.
 */
export function useSearchBox(urlValue: string, commit: (value: string) => void) {
  const [text, setText] = useState(urlValue);
  // Adjusted during render, so the pause below never writes the old text over a new URL.
  const [seen, setSeen] = useState(urlValue);
  if (urlValue !== seen) {
    setSeen(urlValue);
    if (urlValue !== text.trim()) setText(urlValue);
  }
  useEffect(() => {
    const timer = setTimeout(() => {
      if (text.trim() !== urlValue) commit(text.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [text, urlValue, commit]);
  return [text, setText] as const;
}
