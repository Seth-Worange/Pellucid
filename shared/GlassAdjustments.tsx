interface GlassAdjustmentsProps {
  opacity: number;
  blur: number;
  maxOpacity?: number;
  opacityLabel: string;
  blurLabel: string;
  onOpacity: (value: number) => void;
  onBlur: (value: number) => void;
}

export function GlassAdjustments({
  opacity, blur, maxOpacity = 1, opacityLabel, blurLabel, onOpacity, onBlur,
}: GlassAdjustmentsProps) {
  return (
    <div className="glass-adjustments">
      {[
        { label: opacityLabel, value: opacity, max: maxOpacity, step: .01, display: `${Math.round(opacity * 100)}%`, change: onOpacity },
        { label: blurLabel, value: blur, max: 20, step: .5, display: `${blur}px`, change: onBlur },
      ].map(({ label, value, max, step, display, change }) => (
        <label key={label}>
          <span>{label}</span><span className="tabular" aria-hidden="true">{display}</span>
          <input type="range" min={0} max={max} step={step} value={value} aria-valuetext={display}
            style={{ backgroundSize: `${value / max * 100}% 4px, 100% 4px` }}
            onChange={e => change(Number(e.target.value))} />
        </label>
      ))}
    </div>
  );
}
