'use client';

import type { FollowupLabel, FollowupLabelColor } from '@ssrs/shared';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The name is always readable on its colour (at least 4.5:1), and the colour never stands alone. */
export const LABEL_COLORS: Record<FollowupLabelColor, { label: string; className: string }> = {
  red: { label: 'Red', className: 'bg-red-700 text-white' },
  orange: { label: 'Orange', className: 'bg-orange-700 text-white' },
  yellow: { label: 'Yellow', className: 'bg-yellow-300 text-yellow-950' },
  green: { label: 'Green', className: 'bg-green-700 text-white' },
  teal: { label: 'Teal', className: 'bg-teal-700 text-white' },
  blue: { label: 'Blue', className: 'bg-blue-700 text-white' },
  purple: { label: 'Purple', className: 'bg-purple-700 text-white' },
  pink: { label: 'Pink', className: 'bg-pink-700 text-white' },
  brown: { label: 'Brown', className: 'bg-[#7c4a21] text-white' },
  gray: { label: 'Gray', className: 'bg-gray-600 text-white' },
};

export function LabelChip({
  label,
  className,
  children,
}: {
  label: FollowupLabel;
  className?: string;
  /** A button at the end of the chip. */
  children?: ReactNode;
}) {
  return (
    <span
      className={cn(
        'inline-flex min-h-6 max-w-full items-center rounded-md px-2 py-0.5 text-xs font-medium',
        LABEL_COLORS[label.color]?.className ?? LABEL_COLORS.gray.className,
        className,
      )}
    >
      <span className="min-w-0 wrap-anywhere">{label.name}</span>
      {children}
    </span>
  );
}

/**
 * The labels of a card on the board: always one line, so the card keeps its size. More labels than
 * fit slide: by swipe, by the arrows, or by the arrow keys once the list has the focus.
 */
export function BoardLabels({ labels }: { labels: FollowupLabel[] }) {
  const scroller = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const measure = () => {
    const el = scroller.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setMore((was) => (was.left === left && was.right === right ? was : { left, right }));
  };
  useEffect(() => {
    const el = scroller.current;
    if (!el) return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, []);
  const slide = (direction: 1 | -1) => {
    const el = scroller.current;
    el?.scrollBy({ left: direction * el.clientWidth * 0.7 });
  };
  return (
    <div className="relative h-6">
      <div
        ref={scroller}
        onScroll={measure}
        tabIndex={more.left || more.right ? 0 : -1}
        role="group"
        aria-label="Labels, slide for more"
        className="h-full overflow-x-auto overflow-y-hidden rounded-md outline-none [scrollbar-width:none] focus-visible:ring-3 focus-visible:ring-ring/50 motion-safe:scroll-smooth [&::-webkit-scrollbar]:hidden"
      >
        <ul className="flex w-max gap-1" aria-label="Labels">
          {labels.map((l) => (
            <li key={l.id}>
              <LabelChip label={l} className="max-w-none whitespace-nowrap" />
            </li>
          ))}
        </ul>
      </div>
      {more.left ? <SlideButton side="left" onClick={() => slide(-1)} /> : null}
      {more.right ? <SlideButton side="right" onClick={() => slide(1)} /> : null}
    </div>
  );
}

/** For the mouse only: the keyboard and screen readers have the list itself. */
function SlideButton({ side, onClick }: { side: 'left' | 'right'; onClick: () => void }) {
  const Icon = side === 'left' ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      tabIndex={-1}
      aria-hidden
      onClick={onClick}
      className={cn(
        'absolute inset-y-0 flex w-8 items-center from-card from-60% to-transparent text-muted-foreground hover:text-foreground',
        side === 'left'
          ? 'left-0 justify-start bg-linear-to-r'
          : 'right-0 justify-end bg-linear-to-l',
      )}
    >
      <Icon className="size-4" />
    </button>
  );
}
