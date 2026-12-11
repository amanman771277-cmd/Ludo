import { useEffect, useRef } from 'react';
import type { PlayerSeatColor } from '../shared/types';

interface VictoryConfettiProps {
  triggerKey: string | null;
  winnerColor?: PlayerSeatColor | null;
}

interface ConfettiParticle {
  x: number;
  y: number;
  vx: number;
  vy: number;
  w: number;
  h: number;
  color: string;
  rotation: number;
  rotationSpeed: number;
  tiltAngle: number;
  tiltSpeed: number;
  gravity: number;
  drag: number;
  alpha: number;
  shape: 'rect' | 'diamond' | 'circle';
}

const BASE_COLORS = ['#D4AF37', '#F3D778', '#10B981', '#F8FAFC', '#FACC15', '#EF4444'];

function buildPalette(winnerColor?: PlayerSeatColor | null): string[] {
  if (winnerColor === 'red') {
    return ['#D4AF37', '#F3D778', '#EF4444', '#FCA5A5', '#10B981', '#F8FAFC'];
  }
  if (winnerColor === 'green') {
    return ['#D4AF37', '#F3D778', '#00A651', '#4ADE80', '#10B981', '#F8FAFC'];
  }
  if (winnerColor === 'yellow') {
    return ['#D4AF37', '#F3D778', '#FACC15', '#FDE047', '#10B981', '#F8FAFC'];
  }
  if (winnerColor === 'blue') {
    return ['#D4AF37', '#F3D778', '#0077E6', '#60A5FA', '#10B981', '#F8FAFC'];
  }
  return BASE_COLORS;
}

export function VictoryConfetti({ triggerKey, winnerColor }: VictoryConfettiProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (!triggerKey || typeof window === 'undefined') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const palette = buildPalette(winnerColor);
    const particles: ConfettiParticle[] = [];
    let rafId = 0;
    let waveTwoTimer: ReturnType<typeof setTimeout> | null = null;
    let isDisposed = false;

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const width = window.innerWidth;
      const height = window.innerHeight;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    window.addEventListener('resize', resize);

    const spawnBurst = (
      originXRatio: number,
      originYRatio: number,
      count: number,
      angleCenterRad: number,
      spreadRad: number,
      minSpeed: number,
      maxSpeed: number
    ) => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      const ox = width * originXRatio;
      const oy = height * originYRatio;

      for (let i = 0; i < count; i++) {
        const angle = angleCenterRad + (Math.random() - 0.5) * spreadRad;
        const speed = minSpeed + Math.random() * (maxSpeed - minSpeed);
        const shapeRoll = Math.random();
        const shape: ConfettiParticle['shape'] =
          shapeRoll < 0.65 ? 'rect' : shapeRoll < 0.85 ? 'diamond' : 'circle';

        particles.push({
          x: ox + (Math.random() - 0.5) * 28,
          y: oy + (Math.random() - 0.5) * 18,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          w: 6 + Math.random() * 6,
          h: 4 + Math.random() * 5,
          color: palette[Math.floor(Math.random() * palette.length)],
          rotation: Math.random() * Math.PI * 2,
          rotationSpeed: (Math.random() - 0.5) * 0.18,
          tiltAngle: Math.random() * Math.PI * 2,
          tiltSpeed: 0.08 + Math.random() * 0.1,
          gravity: 0.24 + Math.random() * 0.1,
          drag: 0.985,
          alpha: 1,
          shape,
        });
      }
    };

    // Initial dual side cannons + center celebration fountain
    spawnBurst(0.14, 0.72, 38, -Math.PI / 3, 0.72, 9, 17);
    spawnBurst(0.86, 0.72, 38, (-2 * Math.PI) / 3, 0.72, 9, 17);
    spawnBurst(0.5, 0.24, 34, Math.PI / 2, Math.PI * 1.4, 3, 9);

    // Secondary celebratory shimmer wave
    waveTwoTimer = setTimeout(() => {
      if (isDisposed) return;
      spawnBurst(0.28, 0.16, 26, Math.PI / 2, 1.3, 2.5, 8);
      spawnBurst(0.72, 0.16, 26, Math.PI / 2, 1.3, 2.5, 8);
    }, 360);

    let lastTime = performance.now();
    const startTime = lastTime;

    const tick = (now: number) => {
      if (isDisposed) return;
      const dt = Math.min(2, Math.max(0.5, (now - lastTime) / 16.6667));
      lastTime = now;

      const width = window.innerWidth;
      const height = window.innerHeight;
      const elapsed = now - startTime;
      ctx.clearRect(0, 0, width, height);

      for (let i = particles.length - 1; i >= 0; i--) {
        const p = particles[i];
        p.vx *= Math.pow(p.drag, dt);
        p.vy = p.vy * Math.pow(p.drag, dt) + p.gravity * dt;
        p.x += p.vx * dt + Math.sin(p.tiltAngle) * 0.45 * dt;
        p.y += p.vy * dt;
        p.rotation += p.rotationSpeed * dt;
        p.tiltAngle += p.tiltSpeed * dt;

        if (elapsed > 2600 || p.y > height * 0.85) {
          p.alpha = Math.max(0, p.alpha - 0.018 * dt);
        }

        if (p.alpha <= 0.01 || p.y > height + 40) {
          particles.splice(i, 1);
          continue;
        }

        const scaleY = Math.max(0.22, Math.abs(Math.cos(p.tiltAngle)));
        ctx.save();
        ctx.globalAlpha = p.alpha;
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rotation);
        ctx.scale(1, scaleY);
        ctx.fillStyle = p.color;

        if (p.shape === 'circle') {
          ctx.beginPath();
          ctx.arc(0, 0, p.w * 0.45, 0, Math.PI * 2);
          ctx.fill();
        } else if (p.shape === 'diamond') {
          ctx.beginPath();
          ctx.moveTo(0, -p.w * 0.55);
          ctx.lineTo(p.w * 0.55, 0);
          ctx.lineTo(0, p.w * 0.55);
          ctx.lineTo(-p.w * 0.55, 0);
          ctx.closePath();
          ctx.fill();
        } else {
          ctx.fillRect(-p.w / 2, -p.h / 2, p.w, p.h);
        }

        ctx.restore();
      }

      if (particles.length > 0 || elapsed < 500) {
        rafId = requestAnimationFrame(tick);
      } else {
        ctx.clearRect(0, 0, width, height);
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      isDisposed = true;
      window.removeEventListener('resize', resize);
      if (waveTwoTimer) clearTimeout(waveTwoTimer);
      if (rafId) cancelAnimationFrame(rafId);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    };
  }, [triggerKey, winnerColor]);

  if (!triggerKey) return null;

  return (
    <canvas
      ref={canvasRef}
      data-testid="victory-confetti"
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-50"
    />
  );
}
