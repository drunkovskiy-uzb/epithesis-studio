type Child = Node | string | number | null | undefined | false;
type Props = Record<string, any>;

/** Minimal hyperscript helper. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Props = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && k !== 'list') (el as any)[k] = v;
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

export interface NumberFieldOptions {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit?: string;
  id?: string;
  onInput?: (v: number) => void;
  onChange?: (v: number) => void;
}

/** Slider with a linked numeric box. */
export function numberField(o: NumberFieldOptions): HTMLElement {
  const range = h('input', { type: 'range', min: o.min, max: o.max, step: o.step, value: o.value, 'aria-label': o.label });
  const box = h('input', { type: 'number', min: o.min, max: o.max, step: o.step, value: o.value, id: o.id, 'aria-label': o.label });
  const clamp = (v: number) => Math.min(o.max, Math.max(o.min, v));
  const emit = (src: HTMLInputElement, other: HTMLInputElement, final: boolean) => {
    const v = clamp(parseFloat(src.value));
    if (Number.isNaN(v)) return;
    other.value = String(v);
    if (final) { src.value = String(v); o.onChange?.(v); } else o.onInput?.(v);
  };
  range.addEventListener('input', () => emit(range, box, false));
  range.addEventListener('change', () => emit(range, box, true));
  box.addEventListener('input', () => emit(box, range, false));
  box.addEventListener('change', () => emit(box, range, true));
  return h('label', { class: 'field' },
    h('span', { class: 'field-label' }, o.label),
    range,
    h('span', { class: 'field-num' }, box, o.unit ? h('span', { class: 'unit' }, o.unit) : null),
  );
}

export function download(data: ArrayBuffer | string, filename: string, type = 'application/octet-stream'): void {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = h('a', { href: url, download: filename });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
