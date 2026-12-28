import { nativeStartup } from './lib/native-startup';
import { useNativeStartup } from './components/native-startup-boundary';
import { readNativeRequest } from './lib/native-auth-request';
import "./lib/zod-csp";
import { ConnectionNotice } from './components/connection-notice';
import { ResponsiveNavigation } from './components/responsive-navigation';
import { useAccountProfile } from './hooks/use-account-profile';
import { accountReadOptions, sessionRead, accountReadMessage } from './lib/account-read';
import { useGuestToken } from './lib/guest-session';
import { HomePage } from './pages/home';
import { InformationPage } from './pages/information';
import { accountDestination, accountEntryLinks, accountStatus } from "./lib/account-entry";
import { NativeSignIn } from "./pages/native-sign-in";
import { MobileAuthorize } from "./pages/mobile-authorize";
import { Capacitor } from "@capacitor/core";
import { GuestCheckoutAccess, GuestOrderPage } from "./pages/guest-order";
import { DriverDutySession } from "./pages/driver-duty-session";
import { BackgroundDutyRecovery } from './pages/background-duty-location';
import { AccountAccess, AccountSetupChoices } from "./pages/account-access";
import { AccountSettings } from "./pages/account-settings";
import { workspaceLinks } from "./lib/workspace-links";
import { NotificationsPage, EarningsPage, OperationsCommerce, DeletionRequest } from './pages/commerce-pages';
import { MobileLifecycle, unregisterPush } from './lib/mobile';
import { useState } from 'react';
import { ArrowRight, UserRound, MapPin, ShieldCheck, LogOut, CircleAlert, UtensilsCrossed, RefreshCw } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { QueryClient, QueryClientProvider, useMutation, useQueryClient } from '@tanstack/react-query';
import { ClerkProvider, SignIn, SignUp } from '@clerk/react';
import {useClerk,useAuth,useUser,usesNativeClerk,NativeClerkProvider} from './lib/auth';
import { publishableKeyFromHost } from '@clerk/react/internal';
import { shadcn } from '@clerk/themes';
import { setAuthTokenGetter, getGetMyProfileQueryKey, getGetMyDashboardQueryKey, createMyProfile, getMyProfile, useGetMyDashboard, getMyDashboard } from '@workspace/api-client-react';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { DriverPage, AdminPage, CartPage, DiscoveryPage, OrdersPage, RestaurantMenuPage, RestaurantPage } from '@/pages/roco-pages';
import {
  Route,
  Redirect,
  Switch,
  useLocation,
  useSearch,
  Router as WouterRouter,
} from 'wouter';

const queryClient = new QueryClient();

const basePath = import.meta.env.BASE_URL.replace(/\/$/, '');
const clerkPubKey = publishableKeyFromHost(window.location.hostname, import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
const clerkProxyUrl = import.meta.env.VITE_CLERK_PROXY_URL;

function stripBase(path: string) {
  return basePath && path.startsWith(basePath) ? path.slice(basePath.length) || '/' : path;
}

const clerkAppearance = {
  theme: shadcn,
  cssLayerName: 'clerk',
  options: {
    logoPlacement: 'inside' as const,
    logoLinkUrl: basePath || '/',
    logoImageUrl: `${window.location.origin}${basePath}/logo.svg`,
  },
  variables: {
    colorPrimary: '#efbd68',
    colorForeground: '#f3f0e7',
    colorMutedForeground: '#aab8c9',
    colorDanger: '#d98367',
    colorBackground: '#172438',
    colorInput: '#111e30',
    colorInputForeground: '#f3f0e7',
    colorNeutral: '#31435b',
    fontFamily: 'DM Sans, sans-serif',
    borderRadius: '0.75rem',
  },
  elements: {
    rootBox: 'w-full flex justify-center',
    cardBox: 'bg-[#172438] rounded-2xl w-[440px] max-w-full overflow-hidden border border-[#31435b]',
    card: '!shadow-none !border-0 !bg-transparent !rounded-none',
    footer: '!shadow-none !border-0 !bg-transparent !rounded-none',
    headerTitle: 'text-[#f3f0e7] font-semibold',
    headerSubtitle: 'text-[#aab8c9]',
    socialButtonsBlockButtonText: 'text-[#f3f0e7] font-semibold',
    formFieldLabel: 'text-[#d4dfeb] font-semibold',
    footerActionLink: 'text-[#efbd68] font-semibold',
    footerActionText: 'text-[#aab8c9]',
    dividerText: 'text-[#aab8c9]',
    identityPreviewEditButton: 'text-[#efbd68]',
    formFieldSuccessText: 'text-[#b5d9bd]',
    alertText: 'text-[#ffd1c4]',
    logoBox: 'rounded-xl',
    logoImage: 'rounded-lg',
    socialButtonsBlockButton: 'border-[#31435b] bg-[#1d2d43] hover:bg-[#263951]',
    formButtonPrimary: 'bg-[#efbd68] hover:bg-[#f4ca82] text-[#172235]',
    formFieldInput: 'bg-[#111e30] border-[#31435b] text-[#f3f0e7]',
    footerAction: 'text-[#718074]',
    dividerLine: 'bg-[#31435b]',
    alert: 'bg-[#382c27] border-[#784b45]',
    otpCodeFieldInput: 'border-[#31435b] bg-[#111e30]',
    formFieldRow: 'text-[#d4dfeb]',
    main: 'text-[#f3f0e7]',
  },
};

function BrandLink() {
  return <a className="portal-brand" href={basePath || '/'} data-testid="link-portal-brand"><img src={`${basePath}/logo.svg`} alt="" />{import.meta.env.VITE_APP_AUDIENCE === 'driver' ? 'RoCoEats Driver' : 'RoCoEats'}</a>;
}

function PortalHeader({ active }: { active: 'dashboard' | 'account' }) {
  const entry = useJoinLinks();
  const { signOut } = useClerk();
  const profile = useProfileQuery();
  return <header className="portal-topbar">
    <BrandLink />
    <ResponsiveNavigation className="portal-nav" label="Account navigation">
      <a className={active === 'dashboard' ? 'portal-nav-current' : ''} href={`${basePath}${import.meta.env.VITE_APP_AUDIENCE === 'driver' ? '/driver' : '/dashboard'}${entry.query}`} data-testid="link-dashboard">{import.meta.env.VITE_APP_AUDIENCE === 'driver' ? 'Driver workspace' : 'Dashboard'}</a>
      <a className={active === 'account' ? 'portal-nav-current' : ''} href={`${basePath}/account${entry.query}`} data-testid="link-account">Account</a>
      <a href={`${basePath}${entry.access}`}>Access check</a>
      {profile.data?.role === 'admin' && <a href={`${basePath}/admin`}>Administrator</a>}
      {['admin','driver'].includes(profile.data?.role??'') && <a href={`${basePath}/driver`}>Driver</a>}
      <button type="button" onClick={async () => { await unregisterPush().catch(()=>{}); await signOut({ redirectUrl: basePath || '/' }); }} data-testid="button-logout"><LogOut size={14} /> Log out</button>
    </ResponsiveNavigation>
  </header>;
}

function LoadingView({ label = 'Loading your RoCoEats account' }: { label?: string }) {
  return <main className="portal"><div className="portal-shell"><div className="portal-topbar"><BrandLink /></div><section className="portal-main" aria-label={label} data-testid="status-loading"><div className="portal-skeleton portal-loading-block" style={{ width: 130 }} /><div className="portal-skeleton portal-loading-block" style={{ width: 'min(480px, 90%)', height: 48 }} /><div className="portal-skeleton portal-loading-block" style={{ width: 'min(610px, 95%)' }} /><div className="portal-grid"><div className="portal-panel"><div className="portal-skeleton portal-loading-block" /><div className="portal-skeleton portal-loading-block" /><div className="portal-skeleton portal-loading-block" style={{ height: 140 }} /></div><div className="portal-aside"><div className="portal-skeleton portal-loading-block" /><div className="portal-skeleton portal-loading-block" /></div></div></section></div></main>;
}

function QueryError({ retry, message = 'We couldn’t load this part of your account. Check your connection or account access.' }: { retry: () => void; message?: string }) {
  const entry = useJoinLinks();
  return <div className="portal-empty-error" role="alert" data-testid="status-load-error"><CircleAlert size={17} style={{ verticalAlign: 'middle', marginRight: 8 }} />{message}<div style={{ marginTop: 14 }}><button className="portal-primary" type="button" onClick={retry} data-testid="button-retry"><RefreshCw size={14} /> Try again</button> <a href={`${basePath}${entry.access}`}>Check account access</a></div></div>;
}

const useProfileQuery = useAccountProfile;

function isNotFound(error: unknown) {
  const candidate = error as { status?: number; response?: { status?: number } } | null;
  return candidate?.status === 404 || candidate?.response?.status === 404;
}

function SessionLoading() {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    const timeout = window.setTimeout(() => setTimedOut(true), 15000);
    return () => window.clearTimeout(timeout);
  }, []);
  if (!timedOut) return <LoadingView label="Connecting to sign-in" />;
  return <main className="roco-main"><h1>Sign-in is taking longer than expected</h1>
    <p role="alert">Check your connection, then reload this page to try again.</p>
    <button className="roco-button" onClick={() => window.location.reload()}>Reload page</button>
  </main>;
}

function Protected({ children, signInPath = "/sign-in" }: { children: ReactNode; signInPath?: string }) {
  const { isLoaded, isSignedIn } = useAuth();
  if (!isLoaded) return <SessionLoading />;
  if (!isSignedIn) return <Redirect to={signInPath} />;
  return <>{children}</>;
}

function useJoinLinks() {
  const search = useSearch();
  const params = new URLSearchParams(search);
  if (import.meta.env.VITE_APP_AUDIENCE === 'driver' && !params.has('join')) params.set('join', 'driver');
  return accountEntryLinks(params.toString());
}

function SignInPage() {
  const { role, checkout, query, setup } = useJoinLinks();
  const { isLoaded, isSignedIn } = useAuth();
  const native = Capacitor.isNativePlatform(), pending = native && !!readNativeRequest();
  useNativeStartup('RESTORING', !!isLoaded && !isSignedIn && !pending, !pending);
  if (!isLoaded) return <SessionLoading />;
  if (native && pending) return <NativeSignIn role={role} checkout={checkout}/>;
  if (isSignedIn) return <Redirect to={setup} />;
  if (native) return <NativeSignIn role={role} checkout={checkout}/>;
  return <div className="portal-auth-backdrop" data-testid="page-sign-in">
    <header className="portal-auth-story"><BrandLink /><h1>Sign in to RoCoEats</h1></header>
    <section className="portal-auth-form"><SignIn routing="path" path={`${basePath}/sign-in`} signUpUrl={`${basePath}/sign-up${query}`} forceRedirectUrl={`${basePath}${setup}`} signUpForceRedirectUrl={`${basePath}${setup}`} /><a className="roco-button" href="/cart">Continue as Guest</a></section>
  </div>;
}

function SignUpPage() {
  const { role, checkout, query, setup } = useJoinLinks();
  const { isLoaded, isSignedIn } = useAuth();
  const native = Capacitor.isNativePlatform(), pending = native && !!readNativeRequest();
  useNativeStartup('RESTORING', !!isLoaded && !isSignedIn && !pending, !pending);
  if (!isLoaded) return <SessionLoading />;
  if (native && pending) return <NativeSignIn role={role} checkout={checkout}/>;
  if (isSignedIn) return <Redirect to={setup} />;
  if (native) return <NativeSignIn role={role} checkout={checkout}/>;
  return <div className="portal-auth-backdrop" data-testid="page-sign-up">
    <header className="portal-auth-story"><BrandLink /><h1>Create your RoCoEats account</h1></header>
    <section className="portal-auth-form"><SignUp routing="path" path={`${basePath}/sign-up`} signInUrl={`${basePath}/sign-in${query}`} forceRedirectUrl={`${basePath}${setup}`} signInForceRedirectUrl={`${basePath}${setup}`} /><a className="roco-button" href="/cart">Continue as Guest</a></section>
  </div>;
}


function AccountSetup() {
  const { role, checkout, query, access, hasIntent } = useJoinLinks();
  const customerApp = Capacitor.isNativePlatform() && import.meta.env.VITE_APP_AUDIENCE !== 'driver' && (!hasIntent || role === 'customer');
  const { user, isLoaded } = useUser();
  const { signOut } = useClerk();
  const { userId } = useAuth();
  const [, setLocation] = useLocation();
  const client = useQueryClient();
  const profile = useProfileQuery();
  const provision = useMutation({
    networkMode: 'always',
    mutationFn: async (displayName: string) => {
      try { return await createMyProfile({ role, displayName }); }
      catch (error) {
        if (accountStatus(error) !== 409) throw error;
        return getMyProfile();
      }
    },
    onSuccess: (saved) => {
      client.setQueryData([...getGetMyProfileQueryKey(), userId], saved);
    },
  });
  const attempted = useRef(false);
  const missing = profile.isError && isNotFound(profile.error);
  useNativeStartup('PROFILE', !!(profile.isError && !missing) || provision.isError);
  const start = () => provision.mutate((user?.fullName?.trim() || (role === 'restaurant' ? 'Restaurant partner' : role === 'driver' ? 'RoCoEats driver' : 'RoCoEats customer')).slice(0, 120));
  useEffect(() => {
    if (profile.data) setLocation(import.meta.env.VITE_APP_AUDIENCE === 'driver' ? '/driver' : accountDestination(profile.data.role, checkout, customerApp), { replace: true });
    else if (missing && hasIntent && isLoaded && userId && !attempted.current) {
      attempted.current = true;
      start();
    }
  }, [profile.data, checkout, customerApp, missing, hasIntent, isLoaded, userId, setLocation]);
  if (!isLoaded) return <SessionLoading />;
  if (!userId) return <Redirect to={`/sign-in${query}`} />;
  if (provision.isError || profile.isError && !missing) {
    const error = provision.error ?? profile.error;
    const status = accountStatus(error);
    return <main className="portal"><div className="portal-shell"><PortalHeader active="account"/><section className="portal-main">
      <h1>Let’s finish your setup</h1>
      {status === 403 ? <><p role="alert">This account does not have access to the workspace. Private staging requires an invitation.</p><a href={`${basePath}${access}`}>Check account access</a></> :
        status === 401 ? <button className="roco-button" onClick={() => void signOut({ redirectUrl: `${basePath}/sign-in${query}` }).catch(() => window.location.reload())}>Sign in again to continue</button> :
        <QueryError retry={() => provision.isError ? start() : void profile.refetch()} message={accountReadMessage(profile.error)} />}
    </section></div></main>;
  }
  if (missing && !hasIntent) return <main className="roco-main"><h1>Choose your account type</h1><AccountSetupChoices/></main>;
  return <LoadingView label="Preparing your workspace" />;
}

function AccountPage() {
  const entry = useJoinLinks();
  const { user } = useUser();
  const [, setLocation] = useLocation();
  const profile = useProfileQuery();
  useEffect(() => {
    if (profile.data) return;
    if (profile.isError && isNotFound(profile.error)) setLocation(entry.setup, { replace: true });
  }, [profile.data, profile.isError, profile.error, entry.setup, setLocation]);
  if (profile.isLoading || !profile.data && profile.isError && isNotFound(profile.error)) return <LoadingView label="Loading profile" />;
  return <Protected><main className="portal" data-testid="page-account"><div className="portal-shell"><PortalHeader active="account" /><section className="portal-main">
    <div className="portal-eyebrow">Your RoCoEats profile</div><h1 className="portal-title">Account, <em>at a glance.</em></h1><p className="portal-lede">Your account details and how you’re connected to the RoCoEats community.</p>
    {profile.isError ? <div style={{ marginTop: 30 }}><QueryError retry={() => profile.refetch()} /></div> : profile.data && <div className="portal-grid"><section className="portal-panel" data-testid="panel-profile-details"><h2>Profile details</h2><p className="portal-panel-intro">This is the information attached to your RoCoEats profile.</p>
      <div className="portal-profile-row"><span className="portal-profile-label">Display name</span><span className="portal-profile-value" data-testid="text-profile-name">{profile.data.displayName}</span></div>
      <AccountSettings displayName={profile.data.displayName}/><a href={`${basePath}/account/delete`}>Request account deletion</a>
      <div className="portal-profile-row"><span className="portal-profile-label">Role</span><span className="portal-profile-value"><span className="portal-role-badge" data-testid="text-profile-role">{profile.data.role}</span></span></div>
      <div className="portal-profile-row"><span className="portal-profile-label">Account ID</span><span className="portal-profile-value" data-testid="text-profile-id">{profile.data.id}</span></div>
      <div className="portal-profile-row"><span className="portal-profile-label">Clerk user ID</span><span className="portal-profile-value" data-testid="text-clerk-user-id">{user?.id || 'Not available'}</span></div>
      <div className="portal-profile-row"><span className="portal-profile-label">Member since</span><span className="portal-profile-value" data-testid="text-profile-created">{new Date(profile.data.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}</span></div>
    </section><aside className="portal-aside"><div className="portal-aside-mark"><UserRound size={18} /></div><h3>Sign-in identity</h3><p>Your authentication is managed securely through RoCoEats. Your email address is not shown as a public listing.</p><div className="portal-aside-rule" /><div className="portal-aside-foot" data-testid="text-account-email">{user?.primaryEmailAddress?.emailAddress || 'Email address unavailable'}</div></aside></div>}
  </section></div></main></Protected>;
}

function DashboardPage() {
  const entry = useJoinLinks();
  const [, setLocation] = useLocation();
  const profile = useProfileQuery();
  const { getToken } = useAuth();
  const dashboard = useGetMyDashboard({ query: { queryKey: [...getGetMyDashboardQueryKey(), profile.data?.id], enabled: !!profile.data, queryFn: ({ signal }) => sessionRead((headers, requestSignal) => getMyDashboard({ signal: requestSignal, headers }), getToken, { signal }), ...accountReadOptions } });
  useEffect(() => {
    if (!profile.data && profile.isError && isNotFound(profile.error)) setLocation(entry.setup, { replace: true });
  }, [profile.data, profile.isError, profile.error, entry.setup, setLocation]);
  if (profile.isLoading || !profile.data && profile.isError && isNotFound(profile.error)) return <LoadingView label="Loading your dashboard" />;
  return <Protected><main className="portal" data-testid="page-dashboard"><div className="portal-shell"><PortalHeader active="dashboard" /><section className="portal-main">
    {profile.isError && !isNotFound(profile.error) ? <><div className="portal-eyebrow">Your RoCoEats home</div><h1 className="portal-title">A place in the <em>community.</em></h1><div style={{ marginTop: 28 }}><QueryError retry={() => profile.refetch()} /></div></> : dashboard.isLoading ? <LoadingView label="Loading dashboard sections" /> : dashboard.isError ? <><div className="portal-eyebrow">Your RoCoEats home</div><h1 className="portal-title">A place in the <em>community.</em></h1><div style={{ marginTop: 28 }}><QueryError retry={() => dashboard.refetch()} /></div></> : dashboard.data && <>
      <div className="portal-eyebrow">{dashboard.data.role} dashboard · Roane County</div><h1 className="portal-title">Welcome, <em>{dashboard.data.displayName}.</em></h1><p className="portal-lede">Your RoCoEats space is ready. Here’s what’s part of your {dashboard.data.role} experience.</p>
      <div className="portal-grid"><section className="portal-panel" data-testid="panel-dashboard-sections"><h2>Your dashboard</h2><p className="portal-panel-intro">Open your workspace to manage actual records. Ordering remains controlled by the server’s staging settings.</p>
        <div className="portal-section-list" data-testid="list-dashboard-sections">{workspaceLinks(dashboard.data.role).map((section, index) => <a href={`${basePath}${section.href}`} className="portal-section-item" key={section.href} data-testid={`item-dashboard-section-${index}`}><span className="portal-section-number">{String(index + 1).padStart(2, '0')}</span><div><strong>{section.title}</strong><p>{section.detail}</p></div><ArrowRight size={18}/></a>)}</div>
        {!dashboard.data.sections.length && <div className="portal-empty-error" data-testid="status-no-sections">No dashboard sections are available for this profile yet.</div>}
        <div className="portal-status-note"><ShieldCheck size={16} /><span>Private staging · Stripe TEST only. Restaurant and driver approvals still apply. Check Account access if your owner controls are missing.</span></div>
      </section><aside className="portal-aside"><div className="portal-aside-mark"><UtensilsCrossed size={18} /></div><h3>Built around here.</h3><p>Local food and local people come first. We’re building the pieces carefully before service begins.</p><div className="portal-aside-rule" /><div className="portal-aside-foot"><MapPin size={15} />Roane County, Tennessee</div></aside></div>
    </>}
  </section></div></main></Protected>;
}

function SignedInCheckout() {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const guestToken = useGuestToken();
  const profile = useProfileQuery();
  if (!isLoaded) return <SessionLoading />;
  if (isSignedIn && profile.isPending) return <><ConnectionNotice /><LoadingView label="Preparing checkout" /></>;
  if (isSignedIn && profile.isError) {
    if (isNotFound(profile.error)) return <Redirect to="/account/setup?join=customer&checkout=1" />;
    return <main className="roco-main"><h1>Checkout</h1><QueryError retry={() => void profile.refetch()} /></main>;
  }
  if (isSignedIn && profile.data && profile.data.role !== 'customer') return <main className="roco-main">
    <h1>Customer account required</h1><p>You are signed in as {profile.data.role === 'admin' ? 'an administrator' : `a ${profile.data.role}`}.</p>
    <p>Saved delivery addresses and customer checkout require a customer account. Keep this workspace signed in and use your invited customer account in a separate browser session.</p>
    <a className="roco-button" href={`${basePath}/dashboard`}>Return to your workspace</a>{' '}<a className="roco-button" href={`${basePath}/account/access`}>Check account access</a>
  </main>;
  return <GuestCheckoutAccess><CartPage key={isSignedIn ? userId : guestToken ?? 'guest'} /></GuestCheckoutAccess>;
}

function AccountAccessPage() {
  const entry = useJoinLinks();
  return <Protected signInPath={entry.signIn}><AccountAccess /></Protected>;
}

function DriverRoute() {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const [principal, setPrincipal] = useState(userId);
  // Keep the same account's draft mounted while the auth SDK restores its state.
  if (isLoaded && principal !== userId) setPrincipal(userId);
  if (isLoaded && !isSignedIn) return <Redirect to="/sign-in?join=driver" />;
  return <>
    {!isLoaded && <SessionLoading />}
    {principal && <div hidden={!isLoaded}><DriverPage key={principal} principal={principal} /></div>}
  </>;
}

function OperationsRoute() {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const [principal, setPrincipal] = useState(userId);
  if (isLoaded && principal !== userId) setPrincipal(userId);
  if (isLoaded && !isSignedIn) return <Redirect to="/sign-in" />;
  return <>
    {!isLoaded && <SessionLoading />}
    {principal && <div hidden={!isLoaded}>
      <OperationsCommerce key={principal} principal={principal} />
    </div>}
  </>;
}

function Router() {
  const [path] = useLocation();
  const { isLoaded, userId } = useAuth();
  // Public customer pages have no profile request to report completion. Resolve
  // their SDK-restoration phase explicitly; private/driver and pending handoff
  // phases keep their existing account-specific guards and deadline.
  const publicCustomerPage = import.meta.env.VITE_APP_AUDIENCE !== 'driver' && (
    ['/', '/about', '/how-it-works', '/support', '/faq', '/privacy', '/terms', '/restaurants', '/guest/order'].includes(path) || /^\/restaurants\/[^/]+$/.test(path)
  );
  const pendingRequest = Capacitor.isNativePlatform() ? readNativeRequest() : null;
  useNativeStartup(isLoaded ? 'READY' : 'RESTORING', !!isLoaded, publicCustomerPage && !pendingRequest);
  if (path === '/' && publicCustomerPage && pendingRequest) {
    // A killed app restarts at Home even if no OS callback is delivered. Resume
    // the saved one-use handoff through the existing owner, never start another.
    const intent = new URLSearchParams({ join: pendingRequest.role ?? 'customer' });
    if (pendingRequest.checkout === true) intent.set('checkout', '1');
    return <Redirect to={accountEntryLinks(intent.toString()).signIn} />;
  }
  return <RoutedErrorBoundary><Switch>
    <Route path="/" component={import.meta.env.VITE_APP_AUDIENCE === 'driver' ? () => <Redirect to="/driver"/> : HomePage} />
    {['/about', '/how-it-works', '/support', '/faq', '/privacy', '/terms'].map(path => <Route key={path} path={path} component={InformationPage}/>)}
    <Route path="/restaurants" component={DiscoveryPage} />
    <Route path="/restaurants/:restaurantId" component={RestaurantMenuPage} />
    <Route path="/cart" component={SignedInCheckout} />
    <Route path="/mobile/authorize" component={MobileAuthorize} />
    <Route path="/guest/order" component={GuestOrderPage} />
    <Route path="/orders" component={() => <Protected><OrdersPage /></Protected>} />
    <Route path="/restaurant" component={() => <Protected signInPath="/sign-in?join=restaurant"><RestaurantPage /></Protected>} />
    <Route path="/account/delete" component={() => <Protected><DeletionRequest /></Protected>} />
    <Route path="/account/access" component={AccountAccessPage} />
    <Route path="/notifications" component={() => <Protected><NotificationsPage /></Protected>} />
    <Route path="/earnings" component={() => <Protected><EarningsPage /></Protected>} />
    <Route path="/operations" component={OperationsRoute} />
    <Route path="/driver" component={DriverRoute} />
    <Route path="/admin"><Protected key={userId}><AdminPage /></Protected></Route>
    <Route path="/sign-in/*?" component={SignInPage} />
    <Route path="/sign-up/*?" component={SignUpPage} />
    <Route path="/account/setup" component={AccountSetup} />
    <Route path="/account" component={() => <Protected><AccountPage /></Protected>} />
    <Route path="/dashboard" component={() => import.meta.env.VITE_APP_AUDIENCE === 'driver' ? <Redirect to="/driver"/> : <Protected><DashboardPage /></Protected>} />
    <Route component={NotFound} />
  </Switch></RoutedErrorBoundary>;
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function ClerkQueryClientCacheInvalidator() {
  const { addListener } = useClerk();
  const queryClient = useQueryClient();
  const prevUserIdRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const unsubscribe = addListener(({ user }) => {
      const userId = user?.id ?? null;
      if (prevUserIdRef.current !== undefined && prevUserIdRef.current !== userId) queryClient.clear();
      prevUserIdRef.current = userId;
    });
    return unsubscribe;
  }, [addListener, queryClient]);
  return null;
}

function ApiAuthentication() {
  const { getToken } = useAuth();
  useEffect(() => {
    if (!import.meta.env.VITE_API_ORIGIN) return;
    setAuthTokenGetter(() => getToken());
    return () => setAuthTokenGetter(null);
  }, [getToken]);
  return null;
}

function NativeSessionProbe() {
  const { isLoaded } = useAuth();
  useNativeStartup('RESTORING', false, !isLoaded);
  useEffect(() => () => { if (Capacitor.isNativePlatform()) nativeStartup.report('RESTORING'); }, []);
  return null;
}

function ClerkRoutes() {
  const [, setLocation] = useLocation();
  if(usesNativeClerk())return <NativeClerkProvider><NativeSessionProbe/><ApiAuthentication/><MobileLifecycle/><ClerkQueryClientCacheInvalidator/><BackgroundDutyRecovery/><DriverDutySession/><Router/></NativeClerkProvider>;
  if (!clerkPubKey) throw new Error('Missing VITE_CLERK_PUBLISHABLE_KEY');
  return <ClerkProvider publishableKey={clerkPubKey} proxyUrl={clerkProxyUrl} appearance={clerkAppearance} signInUrl={`${basePath}/sign-in`} signUpUrl={`${basePath}/sign-up`}
    localization={{ signIn: { start: { title: 'Welcome back', subtitle: 'Sign in to your RoCoEats account' } }, signUp: { start: { title: 'Find your place here', subtitle: 'Create your RoCoEats account' } } }}
    routerPush={(to) => setLocation(stripBase(to))} routerReplace={(to) => setLocation(stripBase(to), { replace: true })}>
    <NativeSessionProbe /><ApiAuthentication /><MobileLifecycle /><ClerkQueryClientCacheInvalidator /><BackgroundDutyRecovery /><DriverDutySession /><Router />
  </ClerkProvider>;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={basePath}>
          <ClerkRoutes />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
