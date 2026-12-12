import type { Tool } from './canvasMap';
import { IconEraser, IconPicker, IconPlus } from './icons';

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

/**
 * The phone's or browser's own colour picker, laid invisibly over a swatch so the player's tap
 * lands on it directly: phones ignore a picker opened from script (input.click()).
 */
function PickerInput({ value, label, onChange }: { value: string; label: string; onChange: (c: string) => void }) {
  return <input type="color" className="swatch-input" aria-label={label} title={label} value={value} onChange={(e) => onChange(e.target.value)} />;
}

export function Palette({
  color,
  custom,
  tool,
  onPick,
  onCustom,
  onTool,
}: {
  color: string;
  custom: string | null;
  /** Painting, erasing, or picking a colour off the map. */
  tool: Tool;
  onPick: (c: string) => void;
  onCustom: (c: string) => void;
  onTool: (t: Tool) => void;
}) {
  const painting = tool === 'paint';
  const customSelected = painting && custom !== null && color === custom && !PALETTE.includes(custom);
  const light = custom && isLight(custom) ? ' light' : '';
  return (
    <div className="palette" role="radiogroup" aria-label="Color">
      <div className="palette-current">
        {painting ? (
          <>
            <span className="palette-chip" style={{ background: color }} />
            <span className="palette-hex">{color.toUpperCase()}</span>
          </>
        ) : (
          <span className="palette-tool-name">{tool === 'erase' ? 'Eraser' : 'Tap a pixel'}</span>
        )}
      </div>
      <div className="palette-swatches">
        {PALETTE.map((c) => (
          <button
            key={c}
            role="radio"
            aria-checked={painting && color === c}
            aria-label={c}
            className={`swatch${painting && color === c ? ' selected' : ''}${isLight(c) ? ' light' : ''}`}
            style={{ background: c }}
            onClick={() => onPick(c)}
          />
        ))}
        {/*
          One element in every state, so the picker stays attached to the same input while it is
          open (the first pick turns the + into the colour). Once chosen, tapping the colour
          selects it; tapping it again while selected changes it.
        */}
        <span className={`swatch custom${customSelected ? ' selected' : ''}${light}`} style={custom ? { background: custom } : undefined}>
          {custom === null && <IconPlus />}
          <PickerInput value={custom ?? '#ff5500'} label={custom === null ? 'Custom color' : 'Change custom color'} onChange={onCustom} />
          {custom !== null && !customSelected && (
            <button className="swatch-select" role="radio" aria-checked={false} aria-label="Custom color" title="Custom color" onClick={() => onPick(custom)} />
          )}
        </span>
        {custom !== null && (
          <span className="swatch edit">
            <IconPlus />
            <PickerInput value={custom} label="Choose another custom color" onChange={onCustom} />
          </span>
        )}
        <button
          role="radio"
          aria-checked={tool === 'pick'}
          aria-label="Eyedropper: pick a colour from the map"
          title="Eyedropper: tap a pixel to paint in its colour (I)"
          className={`swatch tool${tool === 'pick' ? ' selected' : ''}`}
          onClick={() => onTool(tool === 'pick' ? 'paint' : 'pick')}
        >
          <IconPicker />
        </button>
        <button
          role="radio"
          aria-checked={tool === 'erase'}
          aria-label="Eraser: make pixels unpainted again"
          title="Eraser: make pixels unpainted again (E)"
          className={`swatch tool${tool === 'erase' ? ' selected' : ''}`}
          onClick={() => onTool(tool === 'erase' ? 'paint' : 'erase')}
        >
          <IconEraser />
        </button>
      </div>
    </div>
  );
}
