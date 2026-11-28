import { useEffect, useRef, useState } from 'react';

/** A number that counts to its new value instead of jumping. `start` is where the first count begins. */
export default function Rolling({ value, format, start, ms = 520, ...rest }) {
  const [shown, setShown] = useState(start ?? value);
  const at = useRef(start ?? value);

  useEffect(() => {
    const from = at.current;
    if (from === value) return;
    if (typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches) {
      at.current = value; setShown(value);
      return;
    }
    let frame;
    const began = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - began) / ms);
      const v = Math.round(from + (value - from) * (1 - (1 - k) ** 3));
      at.current = v; setShown(v);
      if (k < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [value, ms]);

  return <span {...rest}>{format(shown)}</span>;
}
