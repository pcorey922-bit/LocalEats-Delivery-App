import { useDriverAvailability } from "../hooks/use-driver-availability";
import { OwnerWorkspaceLinks } from '../components/owner-workspace-links';
import { NativeDutyDiagnostics } from './native-duty-diagnostics';
import { useNativeStartup } from '../components/native-startup-boundary';
import { PushPreferences } from './push-preferences';
import { RestaurantAccessState } from '../components/restaurant-access-state';
import { InformationLinks } from '../components/information-links';
import { MenuCategoryEditor } from './menu-category-editor';
import { MenuItemEditor } from './menu-item-editor';
import { ConnectionNotice } from '../components/connection-notice';
import { ResponsiveNavigation } from '../components/responsive-navigation';
import { useAccountProfile } from '../hooks/use-account-profile';
import { accountReadOptions, sessionRead, accountReadMessage } from '../lib/account-read';
import { CheckoutAddresses } from './checkout-addresses';
import { useGuestToken } from '../lib/guest-session';
import { accountStatus } from "../lib/account-entry";
import { RestaurantStatus } from './restaurant-status';
import { GuestDeliveryContact } from "./guest-delivery-contact";
import { RestaurantConfirmation } from "./restaurant-confirmation";
import { readGuestToken } from "../lib/guest-session";
import { RestaurantInventory } from "./inventory";
import { AdministratorAccessManager } from "./administrator-access";
import { DeclinedOffers } from "./declined-offers";
import { dutyIntent } from "../lib/duty-intent";
import { NavigationActions } from "./navigation-actions";
import { useCartForOwner, useCustomerCart } from "../hooks/use-customer-cart";
import { cartLineKey } from "../lib/cart-line";
import { SupportDesk } from "./support-desk";
import { CustomerHandoff, DriverHandoff } from "./delivery-handoff";
import { DriverApplication } from "./driver-onboarding";
import { CustomizedAdd, ModifierEditor } from "./menu-modifiers";
import { DriverAvailability, DriverLocationControl, OrderTracking } from './delivery-tracking';
import { useEffect, useId, useState, type FormEvent, type KeyboardEvent } from 'react';
import { unregisterPush } from '../lib/mobile';
import { useCommerce, CommerceBanner, OrderActions, CheckoutPanel, RestaurantAvailability } from './commerce-pages';
import { Link, Redirect, useLocation, useParams, useSearch } from 'wouter';
import { useAuth, useClerk } from '../lib/auth';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, ClipboardList, MapPin, Plus, RefreshCw, ShieldCheck, ShoppingBag, Utensils } from 'lucide-react';
import {
  getGetAdminFinanceQueryKey, getGetAdminOverviewQueryKey, getGetMyOrderQueryKey, getGetMyRestaurantQueryKey, getGetRestaurantQueryKey,
  getListAdminProfilesQueryKey, getListAdminRestaurantsQueryKey, getListMyAddressesQueryKey,
  listMyAddresses, getListMyOrdersQueryKey, getListRestaurantsQueryKey, useCreateMyOrder,
  useCreateMyRestaurant, useCreateMyRestaurantCategory, useCreateMyRestaurantMenuItem, useDeleteMyRestaurantCategory,
  useDeleteMyAddress, useDeleteMyRestaurantMenuItem, useGetAdminFinance, useGetAdminOverview, useGetMyOrder, useGetMyRestaurant,
  useGetRestaurant, useListAdminProfiles, useListAdminRestaurants, useListMyAddresses, useListMyOrders,
  useUpdateMyAddress,
  useListRestaurants, useUpdateAdminProfile, useUpdateAdminRestaurantStatus, useUpdateMyRestaurant,
  useUpdateMyRestaurantCategory, useUpdateMyRestaurantMenuItem, useUpdateOrderStatus,
  type RestaurantInput, type Order, type OrderStatus,
} from '@workspace/api-client-react';

import { customFetch } from '../../../../lib/api-client-react/src/custom-fetch';

const money = (cents: number) => new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(cents / 100);
const invalidate = (client: ReturnType<typeof useQueryClient>, ...keys: ReadonlyArray<readonly unknown[]>) => keys.forEach(queryKey => { void client.invalidateQueries({ queryKey }); });
const statusText = (s: string) => s.replaceAll('_', ' ');

function Logo() { return <Link className="roco-logo" href="/"><img src={`${import.meta.env.BASE_URL}logo.svg`} width="42" height="42" alt=""/><span>{import.meta.env.VITE_APP_AUDIENCE === 'driver' ? 'RoCoEats Driver' : 'RoCoEats'}</span></Link>; }
function Shell({ children }: { children: React.ReactNode }) {
  const { isSignedIn, userId } = useAuth(); const { signOut } = useClerk();
  const [location] = useLocation();
  const profile = useMyProfile();
  const role = profile.data?.role;
  const driverApp = import.meta.env.VITE_APP_AUDIENCE === 'driver';
  const navLink = (href: string, label: string) => (
    <Link href={href} aria-current={location === href ? 'page' : undefined}>{label}</Link>
  );
  async function leaveWorkspace() {
    if (userId) dutyIntent.set(userId, false);
    await customFetch('/api/driver/availability', { method: 'PUT', body: JSON.stringify({ available: false }) }).catch(() => {});
    await unregisterPush().catch(() => {});
    await signOut({ redirectUrl: '/' });
  }
  return <div className="roco-page"><header className="roco-header roco-wrap"><Logo/><ResponsiveNavigation className="roco-nav" label="Main navigation">
    {isSignedIn ? <>
      {!driverApp && navLink('/dashboard', 'Dashboard')}
      {role === 'admin' && <>{navLink('/admin', 'Administrator')}{navLink('/operations', 'Dispatch & orders')}</>}
      {role === 'restaurant' && navLink('/restaurant', 'Restaurant')}
      {['admin', 'driver'].includes(role ?? '') && navLink('/driver', 'Driver')}
      {driverApp ? navLink('/earnings', 'Earnings') : <>{navLink('/restaurants', 'Find food')}{navLink('/orders', 'Orders')}</>}
      {navLink('/notifications', 'Notifications')}
      {navLink('/account', 'Account')}
      <button type="button" onClick={() => void leaveWorkspace()}>Sign out</button>
    </> : <>
      {!driverApp && navLink('/restaurants', 'Find food')}
      {navLink('/sign-in', 'Sign in')}
      {navLink('/sign-up', 'Create account')}
      {navLink('/cart', 'Continue as Guest')}
      {navLink('/guest/order', 'Guest order')}
      {navLink('/sign-up?join=restaurant', 'Partner With RoCoEats')}
      {navLink('/sign-up?join=driver', 'Drive With RoCoEats')}
    </>}
  </ResponsiveNavigation></header><CommerceBanner/>{children}<footer className="roco-wrap"><InformationLinks/></footer></div>;
}
function PageIntro({ eyebrow, title, children }: { eyebrow: string; title: string; children?: React.ReactNode }) {
  return <><div className="roco-kicker">{eyebrow}</div><h1 className="roco-title">{title}</h1>{children && <p className="roco-subtitle">{children}</p>}</>;
}
function Loading({ label = 'Loading records' }: { label?: string }) {
  return <div className="roco-loading" role="status" aria-label={label}><RefreshCw size={19} aria-hidden="true" />{label}…</div>;
}
function LoadError({ retry, message = 'We could not load this information.' }: { retry: () => void; message?: string }) {
  return <div className="roco-alert roco-feedback">
    <span role="alert">{message}</span>
    <button type="button" className="roco-button" onClick={retry}><RefreshCw size={16} aria-hidden="true" /> Retry</button>
  </div>;
}
const useMyProfile = useAccountProfile;

function RoleGate({ allowed }: { allowed: string[] }) {
  const profile = useMyProfile();
  if (profile.isLoading) return <Loading label="Checking account permissions"/>;
  if (profile.isError) return <Shell><main className="roco-main"><LoadError retry={() => void profile.refetch()} message="Sign in and complete your profile to continue."/><p><Link href="/account/setup">Complete profile setup</Link> · <Link href="/account/access">Check account access</Link></p></main></Shell>;
  if (!profile.data || !allowed.includes(profile.data.role)) return <Shell><main className="roco-main"><PageIntro eyebrow="Permission required" title="This area is not part of your role."/><div className="roco-alert">Your account does not have an allowed role. Contact an administrator if you need different access.</div></main></Shell>;
  return null;
}

export function DiscoveryPage() {
  const [search, setSearch] = useState('');
  const directory = useListRestaurants({ search: search || undefined }, { query: { queryKey: getListRestaurantsQueryKey({ search: search || undefined }), retry: false } });
  const restaurants = directory.data || [];
  return <Shell><main className="roco-main"><div className="roco-kicker">Roane County · Tennessee</div><h1 className="roco-title">Local food,<br/>right around here.</h1><p className="roco-subtitle">Find approved restaurants serving our community. Only listings currently approved by RoCoEats appear here.</p>
    <div className="roco-toolbar"><label className="roco-field" style={{ maxWidth: 430 }}>Search approved restaurants<input className="roco-input" value={search} onChange={e => setSearch(e.target.value)} placeholder="Restaurant name"/></label><div className="roco-meta"><MapPin size={13} style={{ verticalAlign: 'middle' }}/> Roane County, TN </div></div>
    {directory.isLoading ? <div className="roco-grid">{[1,2,3].map(i => <div className="roco-card" key={i}><div className="portal-skeleton portal-loading-block"/><div className="portal-skeleton portal-loading-block" style={{ height: 80 }}/></div>)}</div> : directory.isError ? <RestaurantAccessState error={directory.error} retry={() => void directory.refetch()}/> : restaurants.length ? <div className="roco-grid">{restaurants.map(r => <article className="roco-card roco-restaurant-card" key={r.id}><div><div className="roco-meta">Approved local restaurant</div><h2 style={{ marginTop: 14 }}>{r.name}</h2><p>{r.description || 'A local restaurant in Roane County.'}</p></div><div className="roco-row"><span className="roco-meta">{r.city}, {r.region}</span><Link className="roco-button primary" href={`/restaurants/${r.id}`}>View menu <ArrowRight size={14}/></Link></div></article>)}</div> : <div className="roco-empty"><div className="roco-kicker">The table is getting ready</div><h2>No approved restaurants yet</h2><p>There are no approved restaurants to show{search ? ` for “${search}”` : ''}. We will list businesses here when they complete review. No listings or activity have been added for demonstration.</p></div>}
    <div className="roco-notice" style={{ marginTop: 30 }}>RoCoEats ordering is in development. Restaurant discovery reflects approved records, but delivery service and payment processing are not represented as active.</div>
  </main></Shell>;
}
export function RestaurantMenuPage() {
  const { restaurantId = '' } = useParams<{ restaurantId: string }>();
  const {isLoaded,userId}=useAuth();
  const menu = useGetRestaurant(restaurantId, { query: { queryKey: getGetRestaurantQueryKey(restaurantId), enabled: !!restaurantId } });
  const [cart, setCart, cartWarning] = useCustomerCart();
  const add = (item: { id: string; name: string; priceCents: number }, modifiers:Record<string,string[]>={},extra=0,customization="",specialInstructions="") => {
    if (!isLoaded) return;
    if (cart.some(i => i.restaurantId !== restaurantId)) { window.alert('Your cart can include items from one restaurant at a time. Clear the cart before switching restaurants.'); return; }
    const lineId=cartLineKey(item.id,modifiers,specialInstructions);
    setCart(old=>old.some(i=>i.lineId===lineId)?old.map(i=>i.lineId===lineId?{...i,quantity:i.quantity+1}:i):[...old,{lineId,modifiers,customization,specialInstructions,menuItemId:item.id,name:item.name,priceCents:item.priceCents+extra,quantity:1,restaurantId,restaurantName:menu.data?.name||''}]);
  };
  if (menu.isLoading) return <Shell><Loading label="Loading restaurant menu"/></Shell>;
  if (menu.isError || !menu.data) return <Shell><main className="roco-main"><RestaurantAccessState error={menu.error} retry={() => void menu.refetch()}/></main></Shell>;
  const { categories, name, city, region, description, street1, postalCode } = menu.data;
  const itemCount = cart.reduce((count, item) => count + item.quantity, 0);
  return <Shell><main className="roco-main roco-customer-menu">
    <Link className="roco-back-link" href="/restaurants">← All restaurants</Link>
    <PageIntro eyebrow={`${city}, ${region}`} title={name}>{description}</PageIntro>
    <p className="roco-location-line"><MapPin size={16} aria-hidden="true" />{street1}, {city}, {region} {postalCode}</p>
    <RestaurantStatus restaurantId={restaurantId}/>
    {cartWarning && <p className="roco-alert" role="alert">{cartWarning}</p>}
    <div className="roco-menu-toolbar">
      {categories.length > 1 && <nav className="roco-menu-categories" aria-label="Menu categories">
        {categories.map(category => <a key={category.id} href={`#menu-category-${category.id}`}>{category.name}</a>)}
      </nav>}
      <Link className="roco-button primary" href="/cart"><ShoppingBag size={18} aria-hidden="true" /> Cart ({itemCount})</Link>
    </div>
    {categories.length ? <div className="roco-list roco-menu-sections">
      {categories.map(category => <section className="roco-card" id={`menu-category-${category.id}`} key={category.id} aria-labelledby={`menu-heading-${category.id}`}>
        <h2 id={`menu-heading-${category.id}`}>{category.name}</h2>
        {category.items.length ? category.items.map(item => <div className="roco-menu-item" key={item.id}>
          <div>
            <strong>{item.name}</strong>
            {item.description && <p>{item.description}</p>}
            {!item.isAvailable && <span className="roco-badge">Currently unavailable</span>}
          </div>
          <span className="roco-price">{money(item.priceCents)}</span>
          {item.isAvailable && <CustomizedAdd key={`${item.id}:${userId}`} item={item} disabled={!isLoaded}
            quantityInCart={cart.filter(line => line.menuItemId === item.id).reduce((count, line) => count + line.quantity, 0)}
            onAdd={(selected, extra, label, instructions) => add(item, selected, extra, label, instructions)} />}
        </div>) : <p>No menu items listed in this section.</p>}
      </section>)}
    </div> : <div className="roco-empty"><h2>Menu not published yet</h2><p>This approved restaurant has not added menu categories yet.</p></div>}
  </main></Shell>;
}

export function CartPage() {
  const {isLoaded,isSignedIn,userId,getToken}=useAuth();
  const guestToken = useGuestToken();
  const principal = isSignedIn ? userId : guestToken;
  const restore = new URLSearchParams(useSearch()).get('restore') === '1';
  const [guestCart, clearGuestCart] = useCartForOwner(null);
  const [, navigate] = useLocation();
  const client = useQueryClient();
  const commerce=useCommerce();
  const [cart, setCart, cartWarning] = useCustomerCart();
  useEffect(() => {
    if (!isSignedIn || !restore) return;
    if (!cart.length && guestCart.length) {
      setCart(guestCart);
      // Keep the guest copy if browser storage could not persist the transfer.
      try {
        const saved = window.localStorage.getItem(`rocoeats-cart:v2:${userId}`);
        if (saved === JSON.stringify(guestCart)) clearGuestCart([]);
      } catch {}
    }
    navigate('/cart', { replace: true });
  }, [isSignedIn, restore, guestCart, cart.length, setCart, clearGuestCart, navigate, userId]);
  const [addressId, setAddressId] = useState('');
  const [tipCents, setTipCents] = useState(0); const [placed, setPlaced] = useState<Order | null>(null);
  type Quote = {subtotalCents:number;deliveryFeeCents:number;serviceFeeCents:number;taxCents:number;tipCents:number;totalCents:number};
  const addressKey = [...getListMyAddressesQueryKey(), isSignedIn ? 'customer' : 'guest', principal];
  const addresses = useListMyAddresses({ query: { queryKey: addressKey, enabled: !!isLoaded && !!principal, queryFn: ({ signal }) => isSignedIn ? sessionRead((headers, requestSignal) => listMyAddresses({ signal: requestSignal, headers }), getToken, { signal }) : listMyAddresses({ signal }), ...accountReadOptions } });
  const selectedAddressId = !addresses.isError && addresses.data?.some(address => address.id === addressId) ? addressId : '';
  useEffect(() => {
    if (!addresses.data || addresses.isError) return;
    if (!addresses.data.some(address => address.id === addressId)) {
      setAddressId(addresses.data.find(address => address.isDefault)?.id ?? (addresses.data.length === 1 ? addresses.data[0].id : ''));
    }
  }, [addresses.data, addresses.isError, addressId]);
  const inputFor = (items: typeof cart) => ({
    restaurantId: items[0]?.restaurantId, addressId: selectedAddressId, tipCents,
    items: items.map(i => ({ menuItemId: i.menuItemId, quantity: i.quantity, modifiers: i.modifiers ?? {}, specialInstructions: i.specialInstructions })),
  });
  const input = inputFor(cart);
  type Review = { input: typeof input; quote: Quote; key: string };
  const quote = useMutation({
    mutationFn: async ({ snapshot, previous }: { snapshot: typeof input; previous?: Review }): Promise<Review> => {
      const quote = await customFetch<Quote>('/api/orders/quote', { method: 'POST', body: JSON.stringify(snapshot) });
      return { input: snapshot, quote, key: previous?.quote.totalCents === quote.totalCents ? previous.key : crypto.randomUUID() };
    },
  });
  const review = quote.data && JSON.stringify(quote.data.input) === JSON.stringify(input) ? quote.data : undefined;
  const order = useMutation({
    mutationFn: (reviewed: Review) => customFetch<Order>('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': reviewed.key },
      body: JSON.stringify({ ...reviewed.input, expectedTotalCents: reviewed.quote.totalCents }),
    }),
    onSuccess: (result, reviewed) => {
      setPlaced(result);
      setCart(current => JSON.stringify(inputFor(current).items) === JSON.stringify(reviewed.input.items) &&
        current[0]?.restaurantId === reviewed.input.restaurantId ? [] : current);
      invalidate(client, getListMyOrdersQueryKey());
    },
  });
  const changeQuantity = (lineId: string, change: number) => setCart(current => current.flatMap(line => {
    if (line.lineId !== lineId) return [line];
    const quantity = line.quantity + change;
    return quantity > 0 ? [{ ...line, quantity }] : [];
  }));
  const totals=(q:Quote)=><dl className="roco-cart-totals">{([['Food',q.subtotalCents],['Delivery',q.deliveryFeeCents],['Service',q.serviceFeeCents],['Illustrative test tax',q.taxCents],['Tip',q.tipCents],['Total',q.totalCents]] as const).map(([label,value])=><div className="roco-row" key={label}><dt>{label}</dt><dd>{money(value)}</dd></div>)}</dl>;
  return <Shell><main className="roco-main roco-checkout"><PageIntro eyebrow="Customer · test checkout" title={placed?'Order saved. Complete test payment.':'Review your delivery.'}>All checkout and settlement activity is test mode. Live charges are disabled.</PageIntro>
    {!commerce.data?.orderingEnabled&&<p className="roco-notice">Ordering is not open yet. You can browse menus and review a quote.</p>}{cartWarning&&<p role="alert">{cartWarning}</p>}{placed?<section className="roco-card">{totals(placed)}<RestaurantConfirmation orderId={placed.id}/><CheckoutPanel orderId={placed.id}/><Link href={!isSignedIn&&readGuestToken()?"/guest/order":"/orders"} className="roco-button">Track order</Link></section>:<div className="roco-two-col"><section className="roco-card"><h2>Your items</h2><ConnectionNotice /><p role="status" aria-label="Cart food subtotal">Estimated food subtotal: {money(cart.reduce((sum, item) => sum + item.priceCents * item.quantity, 0))} · before fees and tax</p>{cart.length?cart.map(i=><div className="roco-menu-item roco-cart-item" data-cart-line-id={i.lineId} key={i.lineId}><div><strong>{i.name}</strong><p>{i.customization}</p><p>{i.specialInstructions}</p><p>{i.restaurantName} · {money(i.priceCents*i.quantity)}</p></div><div><button className="roco-button" aria-label={`Remove one ${i.name}`} onClick={()=>changeQuantity(i.lineId!, -1)}>−</button> <span aria-label={`${i.name} quantity`}>{i.quantity}</span> <button className="roco-button" aria-label={`Add one ${i.name}`} disabled={i.quantity >= 50} onClick={()=>changeQuantity(i.lineId!, 1)}>+</button></div></div>):<p>Your cart is empty. <Link href="/restaurants">Find food</Link></p>}</section>
      <section className="roco-card"><h2>Delivery address</h2><CheckoutAddresses key={principal} addresses={addresses.data} pending={addresses.isPending} error={addresses.error} retry={()=>void addresses.refetch()} selectedId={selectedAddressId} onSelect={setAddressId} queryKey={addressKey} guest={!isSignedIn}/>
      <div className="roco-checkout-review">
      <h3>Order total</h3>
      <label className="roco-field">Driver tip (dollars)<input className="roco-input" type="number" min="0" max="1000" step="0.01" value={(tipCents/100).toString()} onChange={e=>setTipCents(Math.round(Number(e.target.value)*100))}/></label>
      <button className={`roco-button${review ? '' : ' primary'}`} disabled={!cart.length||!selectedAddressId||quote.isPending||order.isPending} onClick={()=>quote.mutate({ snapshot: input, previous: review })}>Calculate test total</button>
      {review&&<>{totals(review.quote)}<button className="roco-button primary" disabled={!commerce.data?.orderingEnabled||order.isPending||quote.isPending} onClick={()=>order.mutate(review)}>Create order · {money(review.quote.totalCents)}</button></>}
      {quote.isPending && <p role="status">Calculating the test total…</p>}
      {order.isPending && <p role="status">Saving your order…</p>}
      </div>
      {quote.isError&&<p role="alert" className="roco-alert">{quote.error.message}</p>}{order.isError&&<p role="alert" className="roco-alert">{order.error.message}</p>}</section></div>}
  </main></Shell>;
}

export function OrdersPage() {
  const orders = useListMyOrders({ query: { queryKey: getListMyOrdersQueryKey(), refetchOnMount: 'always', refetchInterval:10000 } });
  return <Shell><main className="roco-main"><PageIntro eyebrow="Customer account" title="Your order history.">Statuses and totals are read from saved test orders.</PageIntro><p><a href="rocoeats://orders">Return to mobile app</a></p>{orders.isLoading ? <Loading/> : orders.isError ? <LoadError retry={() => void orders.refetch()} message="Your order history could not be loaded. Sign in with a customer profile to continue."/> : orders.data?.length ? <div className="roco-list" style={{ marginTop: 25 }}>{orders.data.map(o => <article className="roco-card" key={o.id}><div className="roco-row"><div><div className="roco-meta">{new Date(o.placedAt).toLocaleString()}</div><h2 style={{ marginTop: 9 }}>{o.restaurantName}</h2></div><span className={`roco-badge ${o.status === 'delivered' ? 'delivered' : ''}`}>{statusText(o.status)}</span></div><div className="roco-row"><span>{o.items.map(i => `${i.quantity} × ${i.itemName}${i.modifierSnapshot?.length ? " ("+i.modifierSnapshot.map(m=>m.option).join(", ")+")" : ""}`).join(' · ')}</span><strong>{money(o.totalCents)}</strong></div><div className="roco-rule"/><div className="roco-meta">Payment {statusText(o.paymentStatus)} · {o.paymentCollected ? 'collected' : 'not collected'}</div><OrderActions order={o}/>
      {["ready_for_pickup", "out_for_delivery"].includes(o.status) && <OrderTracking orderId={o.id} />}
      {["out_for_delivery","delivered"].includes(o.status)&&<CustomerHandoff orderId={o.id} delivered={o.status==="delivered"}/>}</article>)}</div> : <div className="roco-empty" style={{ marginTop: 25 }}><ClipboardList size={25} color="#efbd68"/><h2>No orders recorded</h2><p>Your order history will appear here after a development checkout creates a server-side order record.</p></div>}</main></Shell>;
}

function RestaurantOnboarding() {
  const create = useCreateMyRestaurant(); const client = useQueryClient();
  const submit = (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = new FormData(e.currentTarget); const data: RestaurantInput = { name: String(f.get('name')), description: String(f.get('description') || ''), phone: String(f.get('phone') || ''), street1: String(f.get('street1')), street2: String(f.get('street2') || ''), city: String(f.get('city')), region: String(f.get('region') || 'TN'), postalCode: String(f.get('postalCode')) }; create.mutate({ data }, { onSuccess: () => invalidate(client, getGetMyRestaurantQueryKey()) }); };
  return <section className="roco-card"><div className="roco-kicker">Restaurant partner</div><h2 style={{ marginTop: 12 }}>Submit your business for review</h2><p>Submitting a profile does not publish a listing. An administrator must approve it before it appears in discovery.</p><form className="roco-form-grid" onSubmit={submit}><label className="roco-field">Business name<input required minLength={2} name="name" className="roco-input"/></label><label className="roco-field">Phone<input name="phone" className="roco-input"/></label><label className="roco-field full">Description<textarea name="description" className="roco-textarea"/></label><label className="roco-field full">Street address<input required name="street1" className="roco-input"/></label><label className="roco-field">Address line 2<input name="street2" className="roco-input"/></label><label className="roco-field">City<input required name="city" className="roco-input"/></label><label className="roco-field">State<input name="region" defaultValue="TN" className="roco-input"/></label><label className="roco-field">ZIP code<input required name="postalCode" className="roco-input"/></label><button disabled={create.isPending} className="roco-button primary">{create.isPending ? 'Submitting…' : 'Submit for review'}</button></form>{create.isError && <div className="roco-alert" style={{ marginTop: 12 }}>Business profile submission failed. Check required details and account permissions.</div>}</section>;
}
const restaurantTabs = [
  ['profile', 'Business profile'],
  ['menu', 'Menu management'],
  ['incoming', 'Incoming orders'],
] as const;

function moveRestaurantTabFocus(event: KeyboardEvent<HTMLButtonElement>, index: number) {
  const last = restaurantTabs.length - 1;
  let next: number;
  switch (event.key) {
    case 'ArrowLeft': next = index === 0 ? last : index - 1; break;
    case 'ArrowRight': next = index === last ? 0 : index + 1; break;
    case 'Home': next = 0; break;
    case 'End': next = last; break;
    default: return;
  }
  event.preventDefault();
  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
}

export function RestaurantPage() {
  const profile = useMyProfile(); const client = useQueryClient(); const mine = useGetMyRestaurant({ query: { queryKey: getGetMyRestaurantQueryKey(), networkMode: 'always', enabled: profile.data?.role === 'restaurant', retry: false, refetchOnMount: 'always' } });
  const [section, setSection] = useState<'profile'|'menu'|'incoming'>('profile');
  const tabId = useId();
  const [categoryEditor, setCategoryEditor] = useState<{ id?: string; name?: string } | null>(null);
  const [menuEditor, setMenuEditor] = useState<{ categoryId: string; item?: { id: string; name: string; description: string | null; priceCents: number } } | null>(null);
  const update = useUpdateMyRestaurant(); const newCat = useCreateMyRestaurantCategory(); const editCat = useUpdateMyRestaurantCategory(); const removeCat = useDeleteMyRestaurantCategory(); const newItem = useCreateMyRestaurantMenuItem(); const editItem = useUpdateMyRestaurantMenuItem(); const removeItem = useDeleteMyRestaurantMenuItem();
  const orders = useListMyOrders({ query: { queryKey: getListMyOrdersQueryKey(), enabled: profile.data?.role === 'restaurant', retry: false, refetchOnMount: 'always', refetchInterval:10000 } });
  const reload = () => { invalidate(client, getGetMyRestaurantQueryKey(), getListMyOrdersQueryKey()); };
  if (profile.isLoading || (profile.data?.role === 'restaurant' && mine.isLoading)) return <Shell><Loading/></Shell>;
  if (profile.isError && accountStatus(profile.error) === 404) return <Redirect to="/account/setup?join=restaurant" />;
  if (profile.isError) return <Shell><main className="roco-main"><PageIntro eyebrow="Restaurant access" title="We couldn’t open your workspace."/><NativeDutyDiagnostics/><LoadError retry={() => void profile.refetch()} message={accountStatus(profile.error) === 403 ? "This account does not have restaurant workspace access. Private staging requires an invitation." : "Check your connection or sign in again."}/><p><Link href="/account/access?join=restaurant">Check account access</Link> · <Link href="/sign-in?join=restaurant">Sign in again</Link></p></main></Shell>;
  if (profile.data?.role !== 'restaurant') return <Shell><main className="roco-main"><PageIntro eyebrow="Restaurant access" title="Your restaurant workspace.">Sign in with your restaurant partner account.</PageIntro><Link href="/account/access?join=restaurant">Check account access</Link></main></Shell>;
  if (mine.isError && (mine.error as {status?: number})?.status === 404) return <Shell><main className="roco-main"><PageIntro eyebrow="Restaurant onboarding" title="Bring your business to the table."/> <RestaurantOnboarding/></main></Shell>;
  if (mine.isError) return <Shell><main className="roco-main"><LoadError retry={() => void mine.refetch()} message="Your restaurant profile is unavailable or this role is not permitted."/></main></Shell>;
  const restaurant = mine.data;
  if (!restaurant) return <Shell><Loading label="Loading your restaurant profile"/></Shell>;

  return <Shell><main className="roco-main roco-restaurant-workspace"><PageIntro eyebrow="Restaurant workspace" title={restaurant.name}>Manage hours, menus, and incoming orders.</PageIntro><p className="roco-workspace-status"><span className={`roco-badge ${restaurant.status}`}>{restaurant.status} review status</span></p>
    <div className="roco-tabs" role="tablist" aria-label="Restaurant workspace">
      {restaurantTabs.map(([value, label], index) => <button
        type="button" key={value} id={`${tabId}-tab-${value}`} role="tab"
        aria-selected={section === value} aria-controls={`${tabId}-panel-${value}`}
        tabIndex={section === value ? 0 : -1}
        onKeyDown={event => moveRestaurantTabFocus(event, index)}
        onClick={() => setSection(value)}>{label}</button>)}
    </div>
    <div role="tabpanel" id={`${tabId}-panel-profile`} aria-labelledby={`${tabId}-tab-profile`} tabIndex={0} hidden={section !== 'profile'}>
    {section === 'profile' && <RestaurantAvailability/>}
    {section === 'profile' && <section className="roco-card"><h2>Business profile</h2><p>Updates are saved to your owner profile. Address and contact details are managed through the existing profile endpoint.</p><form className="roco-form-grid" onSubmit={e => { e.preventDefault(); const f = new FormData(e.currentTarget); update.mutate({ data: { name: String(f.get('name')), description: String(f.get('description')), phone: String(f.get('phone')), street1: String(f.get('street1')), street2: String(f.get('street2')), city: String(f.get('city')), region: String(f.get('region')), postalCode: String(f.get('postalCode')) } }, { onSuccess: reload }); }}><label className="roco-field">Name<input name="name" defaultValue={restaurant.name} className="roco-input"/></label><label className="roco-field">Phone<input name="phone" defaultValue={restaurant.phone || ''} className="roco-input"/></label><label className="roco-field full">Description<textarea name="description" defaultValue={restaurant.description || ''} className="roco-textarea"/></label><label className="roco-field full">Street<input name="street1" defaultValue={restaurant.street1} className="roco-input"/></label><label className="roco-field">Street 2<input name="street2" defaultValue={restaurant.street2 || ''} className="roco-input"/></label><label className="roco-field">City<input name="city" defaultValue={restaurant.city} className="roco-input"/></label><label className="roco-field">Region<input name="region" defaultValue={restaurant.region} className="roco-input"/></label><label className="roco-field">Postal code<input name="postalCode" defaultValue={restaurant.postalCode} className="roco-input"/></label><button className="roco-button primary" disabled={update.isPending}>Save profile</button></form>{update.isError && <p className="roco-alert">Profile update was not accepted.</p>}</section>}
    </div>
    <div role="tabpanel" id={`${tabId}-panel-menu`} aria-labelledby={`${tabId}-tab-menu`} tabIndex={0} hidden={section !== 'menu'}>
    {section === 'menu' && <RestaurantInventory/>}
    {section === 'menu' && categoryEditor && <MenuCategoryEditor key={categoryEditor.id ?? 'new-category'} name={categoryEditor.name} onCancel={() => setCategoryEditor(null)} onSave={async name => {
      if (categoryEditor.id) await editCat.mutateAsync({ categoryId: categoryEditor.id, data: { name } });
      else await newCat.mutateAsync({ data: { name, sortOrder: restaurant.categories.length } });
      await client.invalidateQueries({ queryKey: getGetMyRestaurantQueryKey() });
      setCategoryEditor(null);
    }}/>}
    {section === 'menu' && !menuEditor && !categoryEditor && (editItem.error || removeItem.error || removeCat.error) && <p className="roco-alert" role="alert">Menu change could not be confirmed: {(editItem.error || removeItem.error || removeCat.error)?.message} Check the menu before retrying.</p>}
    {section === 'menu' && menuEditor && <MenuItemEditor key={menuEditor.item?.id ?? menuEditor.categoryId} item={menuEditor.item} categoryName={restaurant.categories.find(c => c.id === menuEditor.categoryId)?.name ?? 'Menu'} onCancel={() => setMenuEditor(null)} onSave={async details => {
      if (menuEditor.item) await editItem.mutateAsync({ menuItemId: menuEditor.item.id, data: details });
      else await newItem.mutateAsync({ data: { ...details, categoryId: menuEditor.categoryId, isAvailable: true } });
      await client.invalidateQueries({ queryKey: getGetMyRestaurantQueryKey() });
      setMenuEditor(null);
    }}/>}
    {section === 'menu' && <div className="roco-list"><div className="roco-row"><h2>Menu categories</h2><button className="roco-button primary" disabled={!!menuEditor || !!categoryEditor} onClick={() => setCategoryEditor({})}><Plus size={14}/> Add category</button></div>{restaurant.categories.length ? restaurant.categories.map(cat => <section className="roco-card" key={cat.id}><div className="roco-row"><h2>{cat.name}</h2><div className="roco-row"><button className="roco-button" disabled={!!menuEditor || !!categoryEditor} onClick={() => setCategoryEditor({ id: cat.id, name: cat.name })}>Rename</button><button className="roco-button danger" disabled={!!menuEditor || !!categoryEditor || removeCat.isPending} onClick={() => { if (cat.items.length) { window.alert('Remove its menu items before deleting this category.'); return; } if (window.confirm(`Delete ${cat.name}?`)) removeCat.mutate({ categoryId: cat.id }, { onSuccess: reload }); }}>Delete</button><button className="roco-button primary" disabled={!!menuEditor || !!categoryEditor} onClick={() => setMenuEditor({ categoryId: cat.id })}><Plus size={13}/> Add item</button></div></div>{cat.items.map(it => <div className="roco-menu-item" key={it.id}><div><strong>{it.name}</strong><ModifierEditor itemId={it.id} groups={it.modifierGroups} reload={reload}/><p>{it.description || 'No description'}</p><span className="roco-price">{money(it.priceCents)}</span></div><div className="roco-row"><button className="roco-button" disabled={!!menuEditor || !!categoryEditor || editItem.isPending} onClick={() => editItem.mutate({ menuItemId: it.id, data: { isAvailable: !it.isAvailable } }, { onSuccess: reload })}>{it.isAvailable ? 'Hide' : 'Show'}</button><button className="roco-button" disabled={!!menuEditor || !!categoryEditor} onClick={() => setMenuEditor({ categoryId: cat.id, item: it })}>Edit</button><button className="roco-button danger" disabled={!!menuEditor || !!categoryEditor || removeItem.isPending} onClick={() => { if (window.confirm(`Remove ${it.name} from this menu?`)) removeItem.mutate({ menuItemId: it.id }, { onSuccess: reload }); }}>Remove</button></div></div>)}</section>) : <div className="roco-empty"><h2>No menu categories</h2><p>Add a category before listing menu items.</p></div>}</div>}
    </div>
    <div role="tabpanel" id={`${tabId}-panel-incoming`} aria-labelledby={`${tabId}-tab-incoming`} tabIndex={0} hidden={section !== 'incoming'}>
    {section === 'incoming' && (orders.isLoading ? <Loading/> : orders.isError ? <LoadError retry={() => void orders.refetch()} message="Incoming orders are unavailable for this account."/> : orders.data?.length ? <div className="roco-list">{orders.data.filter(o => o.restaurantId === restaurant.id).map(o => <OrderControls key={o.id} order={o}/>)}</div> : <div className="roco-empty"><h2>No incoming orders</h2><p>There are no server-visible order records for this restaurant.</p></div>)}
    </div>
  </main></Shell>;
}
function OrderControls({ order }: { order: Order }) {
  const client = useQueryClient();
  const change = useUpdateOrderStatus({ mutation: {
    onSettled: () => Promise.all([
      client.invalidateQueries({ queryKey: getListMyOrdersQueryKey() }),
      client.invalidateQueries({ queryKey: getGetMyRestaurantQueryKey() }),
    ]),
  } });
  const next: Partial<Record<OrderStatus, OrderStatus>> = { placed: 'accepted', restaurant_received: 'accepted', pending: 'accepted', accepted: 'preparing', preparing: 'ready_for_pickup' };
  const nextStatus = next[order.status];
  function submit(status: OrderStatus) {
    change.mutate({ orderId: order.id, data: { status } });
  }
  return <article className="roco-card"><SupportDesk orderId={order.id}/><div className="roco-row"><div><div className="roco-meta">{new Date(order.placedAt).toLocaleString()} · {order.customerName}</div><h2 style={{ marginTop: 7 }}>Order {order.id.slice(0, 8)}</h2></div><span className="roco-badge">{statusText(order.status)}</span></div>{order.items.map(i => <p key={i.id}>{i.quantity} × {i.itemName}{i.specialInstructions&&<em> · {i.specialInstructions}</em>}{i.modifierSnapshot?.map((m,index)=><span key={index}> · {m.group}: {m.option}</span>)}</p>)}
    <div className="roco-action-row">
      <span>{money(order.totalCents)} · test payment {statusText(order.paymentStatus)}</span>
      {order.paymentCollected && nextStatus && <button className="roco-button primary" disabled={change.isPending} onClick={() => submit(nextStatus)}>Mark {statusText(nextStatus)}</button>}
      {!['cancelled','out_for_delivery','delivered'].includes(order.status) && <button className="roco-button danger" disabled={change.isPending} onClick={() => { if(window.confirm('Cancel this test order and refund its payment?')) submit('cancelled'); }}>Cancel / refund</button>}
    </div>
    {change.isPending && <p role="status">Updating this order…</p>}
    {change.isError && <p className="roco-alert" role="alert">Order update could not be confirmed. Check the current status before retrying. {change.error.message}</p>}
  </article>;
}

export function AdminPage() {
  const profile = useMyProfile(); const client = useQueryClient();
  const search = useSearch();
  const selectedTab = new URLSearchParams(search).get('tab');
  const tab = ['restaurants', 'accounts', 'finance'].includes(selectedTab ?? '') ? selectedTab : 'overview';
  const overview = useGetAdminOverview({ query: { queryKey: getGetAdminOverviewQueryKey(), enabled: profile.data?.role === 'admin', retry: false } });
  const restaurants = useListAdminRestaurants({ query: { queryKey: getListAdminRestaurantsQueryKey(), enabled: profile.data?.role === 'admin', retry: false } });
  const profiles = useListAdminProfiles({ query: { queryKey: getListAdminProfilesQueryKey(), enabled: profile.data?.role === 'admin', retry: false } });
  const finance = useGetAdminFinance({ query: { queryKey: getGetAdminFinanceQueryKey(), enabled: profile.data?.role === 'admin', retry: false } });
  const changeRestaurant = useUpdateAdminRestaurantStatus(); const changeProfile = useUpdateAdminProfile();
  if (profile.isLoading) return <Shell><Loading label="Checking operations access"/></Shell>;
  if (profile.isError || profile.data?.role !== 'admin') return <Shell><main className="roco-main"><PageIntro eyebrow="Restricted operations" title="Administrator access only."/><div className="roco-alert">This view requires an active admin profile. <Link href="/account/access">Check owner access and configuration</Link> or <Link href="/account/setup">complete profile setup</Link>.</div></main></Shell>;
  const refresh = () => invalidate(client, getGetAdminOverviewQueryKey(), getListAdminRestaurantsQueryKey(), getListAdminProfilesQueryKey(), getGetAdminFinanceQueryKey());
  const changeStatus = (id: string, status: 'approved'|'rejected'|'suspended') => changeRestaurant.mutate({ restaurantId: id, data: { status } }, { onSuccess: refresh });
  const stat = (label: string, value: number | string) => <div className="roco-stat" key={label}><span>{label}</span><strong>{value}</strong></div>;
  return <Shell><main className="roco-main roco-owner"><PageIntro eyebrow="RoCoEats · Administrator" title="Your business dashboard.">Manage restaurants, deliveries and accounts from one place. Protected actions still require your administrator permissions.</PageIntro><OwnerWorkspaceLinks/>
    <nav className="roco-owner-tabs" aria-label="Administrator records">{(['overview','restaurants','accounts','finance'] as const).map(t => <Link className="roco-button secondary" aria-current={tab===t ? "page" : undefined} key={t} href={`/admin?tab=${t}`}>{({overview:"Overview",restaurants:"Restaurants",accounts:"Accounts",finance:"Financial summary"})[t]}</Link>)}</nav>
    {tab === 'overview' && (overview.isLoading ? <Loading/> : overview.isError ? <LoadError retry={() => void overview.refetch()} message="Admin overview is restricted or unavailable."/> : overview.data && <><div className="roco-stats">{stat('Profiles',overview.data.totalProfiles)}{stat('Customers',overview.data.totalCustomers)}{stat('Restaurants',overview.data.totalRestaurants)}{stat('Pending review',overview.data.pendingRestaurants)}{stat('Approved',overview.data.approvedRestaurants)}{stat('Suspended',overview.data.suspendedRestaurants)}{stat('Orders',overview.data.totalOrders)}{stat('Active orders',overview.data.activeOrders)}{stat('Completed',overview.data.completedOrders)}{stat('Pending payments',overview.data.pendingPayments)}</div><div className="roco-notice">Overview counts are server-provided. Open Order operations to manage orders, refunds, settlements, driver approvals, and test pricing.</div></>)}
    {tab === 'restaurants' && (restaurants.isLoading ? <Loading/> : restaurants.isError ? <LoadError retry={() => void restaurants.refetch()} message="Restaurant review records could not be loaded."/> : restaurants.data?.length ? <div className="roco-table-wrap"><table className="roco-table"><thead><tr><th>Restaurant</th><th>Owner</th><th>Location</th><th>Review</th><th>Decision</th></tr></thead><tbody>{restaurants.data.map(r => <tr key={r.id}><td><strong>{r.name}</strong><div className="roco-meta">{r.id}</div></td><td>{r.ownerName}</td><td>{r.city}, {r.region}</td><td><span className={`roco-badge ${r.status}`}>{r.status}</span></td><td><div className="roco-row">{(['approved','rejected','suspended'] as const).map(s => <button key={s} className="roco-button" onClick={() => changeStatus(r.id,s)}>{s}</button>)}</div></td></tr>)}</tbody></table></div> : <div className="roco-empty"><h2>No restaurant profiles to review</h2><p>Submissions will appear here when businesses create a profile.</p></div>)}
    {tab === 'accounts' && (profiles.isLoading ? <Loading/> : profiles.isError ? <LoadError retry={() => void profiles.refetch()} message="Account records could not be loaded."/> : profiles.data?.length ? <div className="roco-table-wrap"><table className="roco-table"><thead><tr><th>Member</th><th>Role</th><th>Activation</th><th>Actions</th></tr></thead><tbody>{profiles.data.map(p => <tr key={p.id}><td>{p.displayName}<div className="roco-meta">{p.id}</div></td><td><select className="roco-select" value={p.role} onChange={e => changeProfile.mutate({ profileId:p.id,data:{ role:e.target.value as 'customer'|'restaurant'|'driver' } },{onSuccess:refresh})}><option value="customer">Customer</option><option value="restaurant">Restaurant</option><option value="driver">Driver</option><option value="admin" disabled>Administrator</option></select></td><td><span className={`roco-badge ${p.isActive?'approved':'pending'}`}>{p.isActive?'active':'inactive'}</span></td><td><button className="roco-button" onClick={() => changeProfile.mutate({ profileId:p.id,data:{isActive:!p.isActive} },{onSuccess:refresh})}>{p.isActive?'Deactivate':'Activate'}</button></td></tr>)}</tbody></table></div> : <div className="roco-empty"><h2>No profiles found</h2><p>There are no member profiles in the operations record.</p></div>)}
    {tab === 'finance' && (finance.isLoading ? <Loading/> : finance.isError ? <LoadError retry={() => void finance.refetch()} message="Finance summaries are unavailable or restricted."/> : finance.data && <><div className="roco-row" style={{ marginBottom: 14 }}><h2>Payment provider</h2><span className="roco-badge">{finance.data.paymentProviderConnected?'connected':'not connected'}</span></div><div className="roco-stats">{stat('Succeeded payments',finance.data.succeededPaymentCount)}{stat('Succeeded volume',money(finance.data.succeededPaymentCents))}{stat('Pending payments',finance.data.pendingPaymentCount)}{stat('Pending volume',money(finance.data.pendingPaymentCents))}{stat('Refunded count',finance.data.refundedPaymentCount)}{stat('Refunded volume',money(finance.data.refundedPaymentCents))}{stat('Paid out',money(finance.data.paidOutCents))}{stat('Pending payout',money(finance.data.pendingPayoutCents))}{stat('Failed payouts',finance.data.failedPayoutCount)}</div><div className="roco-notice">Finance values are read-only summaries from the API. All amounts are test funds. Use Order operations for refunds and transfers to test connected balances.</div></>)}
    {tab==='accounts'&&<AdministratorAccessManager/>}
    <div className="roco-notice" style={{ marginTop: 24 }}><ShieldCheck size={14} style={{ verticalAlign:'middle',marginRight:8 }}/>Administrator operations are protected by server role checks. A failed request may indicate insufficient permission; no client-side role change grants admin access.</div>
  </main></Shell>;
}

type DriverDelivery = {
  arrivedAt?:string|null;
  orderId: string; status: string; orderStatus?: string; restaurantName: string;
  pickupStreet: string; pickupCity: string; pickupRegion?:string; pickupPostalCode?:string;
  deliveryAddress?: { street1: string; street2?: string | null; city: string; region: string; postalCode: string; deliveryInstructions?: string | null } | null;
};
export function DriverPage({ principal }: { principal: string }) {
  const { getToken, userId, isLoaded } = useAuth();
  const { signOut } = useClerk();
  const [signOutFailed, setSignOutFailed] = useState(false);
  const profile = useMyProfile(principal);
  const client = useQueryClient();
  const enabled = ['driver','admin'].includes(profile.data?.role??'');
  const access = useDriverAvailability(enabled && isLoaded);
  const approved = enabled && !!isLoaded && !profile.isError && !!access.data?.approved &&
    ![401, 403, 404].includes(accountStatus(access.error) ?? 0);
  const offers = useQuery({ queryKey: ['driver-offers', userId], queryFn: ({ signal }) => sessionRead((headers, requestSignal) => customFetch<DriverDelivery[]>('/api/driver/offers', { headers, signal: requestSignal }), getToken, { signal }), ...accountReadOptions, enabled: approved, refetchInterval: 15000 });
  const deliveries = useQuery({ queryKey: ['driver-deliveries', userId], queryFn: ({ signal }) => sessionRead((headers, requestSignal) => customFetch<DriverDelivery[]>('/api/driver/deliveries', { headers, signal: requestSignal }), getToken, { signal }), ...accountReadOptions, enabled: approved, refetchInterval: 15000 });
  const refreshDelivery = () => Promise.all([
    client.invalidateQueries({ queryKey: ['driver-availability'] }),
    client.invalidateQueries({ queryKey: ['driver-offers'] }),
    client.invalidateQueries({ queryKey: ['driver-deliveries'] }),
  ]);
  const update = useMutation({
    mutationFn: ({ orderId, action }: { orderId: string; action: string }) => customFetch(`/api/driver/orders/${orderId}/${action}`, { method: 'POST' }),
    onSettled: () => Promise.all([
      refreshDelivery(),
      client.invalidateQueries({ queryKey: ['driver-declined-offers'] }),
    ]),
  });
  useNativeStartup(profile.data ? 'DRIVER_DATA' : 'PROFILE', profile.isError || (!!profile.data && (!enabled || access.isError || access.isSuccess && (!approved || !offers.isPending && !deliveries.isPending))));
  if (profile.isLoading) return <Shell><Loading label="Checking driver access"/></Shell>;
  if (!profile.data && profile.isError && accountStatus(profile.error) === 404) return <Redirect to="/account/setup?join=driver" />;
  if (!profile.data && profile.isError) return <Shell><main className="roco-main"><PageIntro eyebrow="Driver access" title="We couldn’t open your workspace."/><LoadError retry={() => void profile.refetch()} message={accountReadMessage(profile.error)}/><p><Link href="/account/access?join=driver">Check account access</Link> · <button className="roco-button" onClick={() => { setSignOutFailed(false); if (userId) dutyIntent.set(userId, false); void unregisterPush().catch(() => {}).then(() => signOut({ redirectUrl: "/sign-in?join=driver" })).catch(() => setSignOutFailed(true)); }}>Sign out and sign in again</button></p>{signOutFailed && <p role="alert">Sign-out could not finish. Retry or reopen the app. No account permissions changed.</p>}</main></Shell>;
  if (!enabled) return <Shell><main className="roco-main"><PageIntro eyebrow="Driver access" title="Your delivery workspace.">Sign in with an active, administrator-approved driver profile to view deliveries.</PageIntro><p><Link href="/account/access?join=driver">Check driver access</Link></p></main></Shell>;
  const card = (d: DriverDelivery, offer: boolean) => {
    const active = (d.status === 'assigned' && d.orderStatus === 'ready_for_pickup') ||
      (d.status === 'picked_up' && d.orderStatus === 'out_for_delivery');
    const destination = !offer && active ? d.deliveryAddress : null;
    return <article className="roco-card roco-delivery-card" key={d.orderId}>
    <header><h3>{d.restaurantName}</h3><p className="roco-order-reference">Order {d.orderId} · {statusText(d.status)}</p></header>
    <p><strong>Pickup:</strong> {d.pickupStreet}, {d.pickupCity}</p>
    {destination && <><p><strong>Deliver to:</strong> {destination.street1} {destination.street2}, {destination.city}, {destination.region} {destination.postalCode}</p>{destination.deliveryInstructions && <p>{destination.deliveryInstructions}</p>}</>}
    {d.status==='picked_up'&&d.orderStatus==='out_for_delivery'&&<DriverHandoff orderId={d.orderId} refreshDelivery={refreshDelivery}/>}
    <NavigationActions label="Navigate to Restaurant" address={{street1:d.pickupStreet,city:d.pickupCity,region:d.pickupRegion,postalCode:d.pickupPostalCode}}/>
    {destination && <NavigationActions label="Navigate to Customer" address={destination} />}
    {!offer&&!["delivered","cancelled"].includes(d.status)&&<GuestDeliveryContact orderId={d.orderId}/>}

    <div className="roco-action-row">
    {d.status==='assigned'&&(d.arrivedAt?<p role="status">Arrival reported at {new Date(d.arrivedAt).toLocaleTimeString()}</p>:<button className="roco-button" disabled={update.isPending} onClick={()=>update.mutate({orderId:d.orderId,action:'arrive'})}>I’m at the restaurant</button>)}
    {(offer || (d.status === 'assigned' && d.orderStatus === 'ready_for_pickup')) && <button className="roco-button primary" disabled={update.isPending} onClick={() => update.mutate({ orderId: d.orderId, action: offer ? 'claim' : d.status === 'assigned' ? 'pickup' : 'deliver' })}>{offer ? 'Claim delivery' : d.status === 'assigned' ? 'Confirm pickup' : 'Confirm delivered'}</button>}
    {d.status==='assigned'&&<button className="roco-button" disabled={update.isPending} onClick={()=>{if(window.confirm('Release this delivery before pickup?'))update.mutate({orderId:d.orderId,action:'release'});}}>Release delivery</button>}
    {offer&&<button className="roco-button" disabled={update.isPending} onClick={()=>update.mutate({orderId:d.orderId,action:'decline-offer'})}>Decline for 15 min</button>}
    </div>
    {!offer&&['assigned','picked_up'].includes(d.status)&&<DriverLocationControl orderId={d.orderId} available={access.data?.available === true}/>}
    {!offer&&<SupportDesk orderId={d.orderId}/>}
    </article>;
  };
  return <Shell><main className="roco-main roco-driver-workspace"><PageIntro eyebrow="Driver" title="Local deliveries.">Manage your availability and active deliveries.</PageIntro>
    {update.isError && <p className="roco-alert" role="alert">{update.error.message}</p>}
    {profile.data?.role === 'admin' && !profile.isError && <p className="roco-notice">Administrator delivery workspace · Your administrator access stays active. Delivery eligibility is verified by the server. <Link href="/admin">Return to owner dashboard</Link></p>}
    {!profile.isError && <DriverAvailability/>}
    <DriverApplication principal={principal} ownerDriverAccess={access.data?.ownerDriverAccess === true}/>
    {profile.isError ? <LoadError retry={() => void profile.refetch()} message={accountReadMessage(profile.error)}/> : <>
      {access.isPending ? <Loading label="Checking delivery eligibility"/> : (access.isSuccess || approved) && (approved ? <>
        <h2>My deliveries</h2>
        {deliveries.isPending ? <Loading/> : deliveries.isError ? <LoadError retry={() => void deliveries.refetch()} message={accountReadMessage(deliveries.error)}/> : <div className="roco-list">{deliveries.data?.length ? deliveries.data.map(d => card(d, false)) : <p>No assigned deliveries.</p>}</div>}
        <h2>Available offers</h2>
        {access.data?.readyForOffers !== true || accountStatus(offers.error) === 409
          ? <p className="roco-notice" role="status">{access.data?.activeOrderId
            ? "Finish or release your active delivery before taking another."
            : "New offers require an active connection and a fresh GPS position accepted by dispatch."}</p>
          : offers.isPending ? <Loading/> : offers.isError
            ? <LoadError retry={() => void offers.refetch()} message={accountReadMessage(offers.error)}/>
            : <div className="roco-list">{offers.data?.length ? offers.data.map(d => card(d, true)) : <p>No paid deliveries available right now.</p>}</div>}
        {access.data?.readyForOffers === true && <DeclinedOffers/>}
      </> : <p className="roco-notice" role="status">Deliveries and offers become available after your driver application is approved and your license is current.</p>)}
      <SupportDesk/>
      {import.meta.env.VITE_APP_AUDIENCE === 'driver' && <PushPreferences/>}
    </>}
  </main></Shell>;
}
