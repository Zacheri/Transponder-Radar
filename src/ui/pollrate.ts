const WARN_CREDITS_PER_DAY = 2000;
const DANGER_CREDITS_PER_DAY = 4000;

export interface FeedRateOpts {
  label: string;
  ariaLabel: string;
  minMs: number;
  maxMs: number;
  stepMs: number;
  defaultMs: number;
  creditsPerPoll?: number;
  title?: string;
  send: (ms: number) => void;
}

export function createFeedRate(
  root: HTMLElement,
  opts: FeedRateOpts,
): { setMs: (ms: number) => void; setEnabled: (on: boolean) => void } {
  const { minMs, maxMs, stepMs, defaultMs, creditsPerPoll } = opts;
  const el = document.createElement("div");
  el.className = "settings-row";
  const label = document.createElement("label");
  label.textContent = opts.label;
  if (opts.title) label.title = opts.title;
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = String(minMs);
  slider.max = String(maxMs);
  slider.step = String(stepMs);
  slider.value = String(defaultMs);
  slider.setAttribute("aria-label", opts.ariaLabel);
  const value = document.createElement("span");
  value.className = "settings-value";
  let credits: HTMLElement | null = null;
  if (creditsPerPoll != null) {
    credits = document.createElement("div");
    credits.className = "settings-line";
  }
  el.append(label, slider, value);
  if (credits != null) el.appendChild(credits);
  root.appendChild(el);

  function render(ms: number): void {
    const s = ms / 1000;
    value.textContent = `${s % 1 ? s.toFixed(1) : s} s`;
    if (credits == null || creditsPerPoll == null) return;
    const c = Math.ceil(86400000 / ms) * creditsPerPoll;
    credits.textContent = `≈${c.toLocaleString()} credits/day`;
    credits.dataset.level = c >= DANGER_CREDITS_PER_DAY ? "danger" : c >= WARN_CREDITS_PER_DAY ? "warn" : "ok";
  }

  let debounce: number | null = null;

  slider.addEventListener("input", () => {
    const ms = Number(slider.value);
    render(ms);
    if (debounce != null) clearTimeout(debounce);
    debounce = window.setTimeout(() => {
      debounce = null;
      opts.send(ms);
    }, 150);
  });

  function setMs(ms: number): void {
    const clamped = Math.min(maxMs, Math.max(minMs, ms));
    slider.value = String(clamped);
    render(clamped);
  }

  // Unconfigured feeds hide their row entirely (a slider that can only
  // no-op is noise; the settings surfaces own the "why" elsewhere).
  function setEnabled(on: boolean): void {
    el.hidden = !on;
    slider.disabled = !on;
  }

  setMs(defaultMs);
  return { setMs, setEnabled };
}
