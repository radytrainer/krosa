import type { FollowupLabel, FollowupLabelColor } from '@ssrs/shared';
import type { ReactNode } from 'react';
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

/** The labels of a card on the board (at most FOLLOWUP_CARD_LABELS_MAX). */
export function BoardLabels({ labels }: { labels: FollowupLabel[] }) {
  if (labels.length === 0) return null;
  return (
    <ul className="flex flex-wrap gap-1" aria-label="Labels">
      {labels.map((l) => (
        <li key={l.id} className="max-w-full">
          <LabelChip label={l} />
        </li>
      ))}
    </ul>
  );
}
