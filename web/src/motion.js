// Completion feedback respects the user's reduced-motion preference.
const CONFETTI = ["#9e1b32", "#f43f5e", "#f59e0b", "#10b981", "#3b82f6", "#8b5cf6"];

const motionQuery = typeof window !== "undefined" && typeof window.matchMedia === "function"
  ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
export const reducedMotion = () => Boolean(motionQuery?.matches);
// A hidden tab paints no frames, so effects there would stall; show the final state instead.
const animated = () => typeof requestAnimationFrame === "function" && typeof document !== "undefined" &&
  typeof document.createElement === "function" && document.visibilityState !== "hidden" && !reducedMotion();

let lastPointer = null;

function burstOrigin() {
  if (lastPointer && performance.now() - lastPointer.at < 1500) return lastPointer;
  const rect = document.activeElement?.getBoundingClientRect?.();
  if (rect?.width) return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  return { x: innerWidth / 2, y: innerHeight / 3 };
}

/** Confetti from the last click (or the focused control) when a task is finished. */
export function celebrate(point) {
  if (!animated() || !document.body) return;
  try {
    const { x, y } = point || burstOrigin();
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext?.("2d");
    if (!ctx) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.className = "celebrate-canvas";
    canvas.setAttribute("aria-hidden", "true");
    canvas.width = innerWidth * dpr;
    canvas.height = innerHeight * dpr;
    ctx.scale(dpr, dpr);
    document.body.append(canvas);
    const pieces = Array.from({ length: 54 }, (_, i) => {
      const angle = -Math.PI / 2 + (Math.random() - 0.5) * Math.PI * 1.3;
      const speed = 240 + Math.random() * 380;
      return {
        x, y, vx: Math.cos(angle) * speed, vy: Math.sin(angle) * speed,
        size: 5 + Math.random() * 5, turn: Math.random() * Math.PI, spin: (Math.random() - 0.5) * 16,
        wobble: Math.random() * Math.PI * 2, color: CONFETTI[i % CONFETTI.length], shape: i % 3
      };
    });
    const start = performance.now();
    let last = start;
    const life = 1.35;
    const frame = now => {
      const dt = Math.min(0.034, (now - last) / 1000);
      const age = (now - start) / 1000;
      last = now;
      ctx.clearRect(0, 0, innerWidth, innerHeight);
      ctx.globalAlpha = Math.max(0, 1 - Math.max(0, age - 0.55) / (life - 0.55));
      for (const p of pieces) {
        p.vy += 980 * dt;
        p.vx *= 0.986;
        p.vy *= 0.986;
        p.x += p.vx * dt + Math.sin(p.wobble + age * 9) * 0.6;
        p.y += p.vy * dt;
        p.turn += p.spin * dt;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.turn);
        ctx.fillStyle = p.color;
        if (p.shape === 0) ctx.fillRect(-p.size / 2, -p.size * 0.7, p.size, p.size * 1.4);
        else if (p.shape === 1) {
          ctx.beginPath();
          ctx.arc(0, 0, p.size * 0.45, 0, Math.PI * 2);
          ctx.fill();
        } else ctx.fillRect(-p.size, -p.size * 0.22, p.size * 2, p.size * 0.44);
        ctx.restore();
      }
      if (age < life) requestAnimationFrame(frame);
      else canvas.remove();
    };
    requestAnimationFrame(frame);
  } catch {
    // Decoration only: never let an animation failure interrupt the action.
  }
}

export function installMotion() {
  document.addEventListener("pointerdown", event => {
    lastPointer = { x: event.clientX, y: event.clientY, at: performance.now() };
  }, { capture: true, passive: true });
}
