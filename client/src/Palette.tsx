import { useRef } from 'react';
import { IconPlus } from './icons';

export const PALETTE = [
  '#ffffff', '#d4d7d9', '#898d90', '#1a1a1a',
  '#6d482f', '#ffb470', '#ff99aa', '#e53935',
  '#ff8f00', '#ffd635', '#7eed56', '#00a368',
  '#00ccc0', '#51e9f4', '#3690ea', '#2450a4',
  '#b44ac0', '#811e9f',
];

const isLight = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255) > 200;
};

export function Palette({
  color,
  custom,
  onPick,
  onCustom,
}: {
  color: string;
  custom: string | null;
  onPick: (c: string) => void;
  onCustom: (c: string) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const customSelected = custom !== null && color === custom && !PALETTE.includes(custom);
  return (
    <div className="palette" role="radiogroup" aria-label="Color">
      <div className="palette-current">
        <span className="palette-chip" style={{ background: color }} />
        <span className="palette-hex">{color.toUpperCase()}</span>
      </div>
      <div className="palette-swatches">
        {PALETTE.map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={color === c}
            aria-label={c}
            className={`swatch${color === c ? ' selected' : ''}${isLight(c) ? ' light' : ''}`}
            style={{ background: c }}
            onClick={() => onPick(c)}
          />
        ))}
        <button
          role="radio"
          aria-checked={customSelected}
          aria-label="Custom color"
          title="Custom color"
          className={`swatch custom${customSelected ? ' selected' : ''}${custom && isLight(custom) ? ' light' : ''}`}
          style={custom ? { background: custom } : undefined}
          onClick={() => (custom && !customSelected ? onPick(custom) : input.current?.click())}
          onDoubleClick={() => input.current?.click()}
        >
          {!custom && <IconPlus />}
        </button>
        <input
          ref={input}
          type="color"
          className="sr-only"
          tabIndex={-1}
          value={custom ?? '#ff5500'}
          onChange={(e) => onCustom(e.target.value)}
        />
        {custom && (
          <button className="swatch edit" aria-label="Choose another custom color" title="Choose another custom color" onClick={() => input.current?.click()}>
            <IconPlus />
          </button>
        )}
      </div>
    </div>
  );
}
