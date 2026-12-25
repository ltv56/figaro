import { useCallback, useEffect, useRef, useState } from 'react';

export function useArmedAction(timeoutMs = 4000) {
  const [armedKey, setArmedKey] = useState('');
  const timerRef = useRef<number | null>(null);

  const clear = useCallback(() => {
    setArmedKey('');
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => clear, [clear]);

  const armOrRun = useCallback(
    (key: string, run: () => void) => {
      if (armedKey !== key) {
        clear();
        setArmedKey(key);
        timerRef.current = window.setTimeout(() => {
          setArmedKey('');
          timerRef.current = null;
        }, timeoutMs);
        return;
      }
      clear();
      run();
    },
    [armedKey, clear, timeoutMs],
  );

  return { armedKey, armOrRun };
}
