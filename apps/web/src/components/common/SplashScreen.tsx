import { useEffect } from 'react';
import { AppBackground } from './AppBackground';
import { ProxyBrandMark } from './ProxyBrandMark';
import './SplashScreen.scss';

interface SplashScreenProps {
  onFinish?: () => void;
  fadeOut?: boolean;
  variant?: 'fullscreen' | 'content';
}

const FADE_OUT_DURATION = 400;

export function SplashScreen({
  onFinish,
  fadeOut = false,
  variant = 'fullscreen',
}: SplashScreenProps = {}) {
  useEffect(() => {
    if (!fadeOut || !onFinish) return;
    const finishTimer = setTimeout(() => {
      onFinish();
    }, FADE_OUT_DURATION);

    return () => {
      clearTimeout(finishTimer);
    };
  }, [fadeOut, onFinish]);

  return (
    <div
      className={[
        'splash-screen',
        variant === 'content' ? 'splash-screen-content' : '',
        fadeOut ? 'fade-out' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="proxy"
    >
      {variant === 'fullscreen' ? <AppBackground /> : null}
      <div className="splash-content">
        <ProxyBrandMark size={52} showWordmark layout="vertical" className="splash-brand" />
        <div className="splash-loader">
          <div className="splash-loader-bar" />
        </div>
      </div>
    </div>
  );
}
