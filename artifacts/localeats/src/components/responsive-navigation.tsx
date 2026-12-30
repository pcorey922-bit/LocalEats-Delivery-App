import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Menu, X } from 'lucide-react';
import { useLocation } from 'wouter';

export function ResponsiveNavigation({ children, label, className }: { children: ReactNode; label: string; className: string }) {
  const [open, setOpen] = useState(false);
  const [location] = useLocation();
  const id = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  useEffect(() => setOpen(false), [location]);
  return <div className="roco-navigation">
    <button ref={toggle} type="button" className="roco-button roco-menu-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      {open ? <X size={18} aria-hidden="true" /> : <Menu size={18} aria-hidden="true" />}Menu
    </button>
    <nav id={id} className={`${className} roco-responsive-nav${open ? ' is-open' : ''}`} aria-label={label}
      onClick={event => { if (event.target instanceof Element && event.target.closest('a')) setOpen(false); }}
      onKeyDown={event => { if (event.key === 'Escape' && open) { setOpen(false); toggle.current?.focus(); } }}>
      {children}
    </nav>
  </div>;
}
