import { appReturnScheme, type AppAudience } from './app-audience';

export function notificationTarget(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}
export function mobileReturnRoute(
  raw: string,
  hasGuest = false,
  audience: AppAudience = 'customer',
): string | null {
  // These callbacks are fixed navigation commands. Match the whole string so
  // custom-scheme parsing in the WebView cannot change the accepted forms.
  if (typeof raw !== 'string') return null;
  const scheme = `${appReturnScheme(audience)}://`;
  const callback = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  switch (callback) {
    case `${scheme}auth`:
      return '/sign-in';
    case `${scheme}orders`:
      return audience === 'driver' ? '/driver' : hasGuest ? '/guest/order' : '/orders';
    case `${scheme}earnings`:
      return '/earnings';
    default:
      return null;
  }
}

// An auth callback is a wake-up, not another authorization request. Preserve an
// in-progress one-use handoff; an already active Clerk session needs no redirect.
export function mobileCallbackRoute(raw: string, hasGuest: boolean, audience: AppAudience, signedIn: boolean, pending: boolean) {
  const route = mobileReturnRoute(raw, hasGuest, audience);
  if (route === '/sign-in' && (signedIn || pending)) return null;
  return route;
}
