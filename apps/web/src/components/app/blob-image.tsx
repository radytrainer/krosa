'use client';

import { useCallback } from 'react';

/**
 * An image fetched with the session, never from a public URL. The Blob URL is made when the image
 * element attaches and revoked by the ref cleanup: when another blob replaces it (new ref
 * callback), when this unmounts and when the page closes. Strict Mode's detach/attach makes a
 * fresh URL, so a revoked one is never shown.
 */
export function BlobImage({
  blob,
  alt,
  className,
}: {
  blob: Blob;
  alt: string;
  className?: string;
}) {
  const attach = useCallback(
    (img: HTMLImageElement | null) => {
      if (!img) return undefined;
      const url = URL.createObjectURL(blob);
      img.src = url;
      return () => {
        img.removeAttribute('src');
        URL.revokeObjectURL(url);
      };
    },
    [blob],
  );
  // eslint-disable-next-line @next/next/no-img-element -- a local Blob URL, not an optimizable asset
  return <img ref={attach} alt={alt} className={className} />;
}
