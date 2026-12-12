import { useEffect, useState } from 'react';
import { IconTrash, IconUndo } from './icons';

interface Props {
  /** Pixels in the draft. */
  count: number;
  /** How many of them are inside your square now. */
  here: number;
  /** Paint charges you have now (null: not known yet). */
  paint: number | null;
  sending: boolean;
  canUndo: boolean;
  onUndo: () => void;
  onDelete: () => void;
  onPaint: () => void;
}

/** Free draw: your draft, with Undo, Delete (tap twice) and Paint. */
export function DraftBar({ count, here, paint, sending, canUndo, onUndo, onDelete, onPaint }: Props) {
  // Deleting a whole draft by accident would hurt: the first tap asks, the second deletes.
  const [armed, setArmed] = useState(false);
  useEffect(() => {
    if (!armed) return;
    const t = setTimeout(() => setArmed(false), 3000);
    return () => clearTimeout(t);
  }, [armed]);
  useEffect(() => setArmed(false), [count]);

  const now = paint === null ? here : Math.min(here, paint);
  const away = count - here;
  const notes: string[] = [];
  if (away > 0) notes.push(`${away} outside your square`);
  if (paint !== null && paint < here) notes.push(`${here - paint} wait for paint`);
  const label = sending ? 'Painting…' : count === 0 ? 'Paint' : here === 0 ? 'Not here' : now === 0 ? 'No paint' : `Paint ${now}`;

  return (
    <div className="draft-bar" role="toolbar" aria-label="Draft">
      <button className="icon-btn ghost" onClick={onUndo} disabled={!canUndo || sending} aria-label="Undo" title="Undo (Ctrl+Z)">
        <IconUndo />
      </button>
      <button
        className={`icon-btn ghost draft-delete${armed ? ' armed' : ''}`}
        onClick={() => {
          if (!armed) return setArmed(true);
          setArmed(false);
          onDelete();
        }}
        disabled={count === 0 || sending}
        aria-label={armed ? 'Tap again to delete the draft' : 'Delete the draft'}
        title="Delete the draft"
      >
        <IconTrash />
        {armed && <span className="draft-delete-ask">Delete?</span>}
      </button>
      <div className="draft-info" aria-live="polite">
        <span>
          <b>{count.toLocaleString()}</b> in draft
        </span>
        {notes.length > 0 && <span className="draft-note">{notes.join(' · ')}</span>}
      </div>
      <button className="draft-paint" onClick={onPaint} disabled={sending || now === 0} title="Put your draft on the map">
        {label}
      </button>
    </div>
  );
}
